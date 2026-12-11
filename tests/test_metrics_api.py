"""Генератор Метрик ОД: создание и правка метрик, пороги, повторная отправка METADATA/THRESHOLDS после правок."""
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import db.metrics_models  # noqa: F401 — регистрирует таблицы метрик в Base
from backend.api import metrics_builder, metrics_systems
from db.metrics_models import TestMetric as MetricRow
from db.postgres import Base, get_db


class _NoScheduler:
    def __init__(self):
        self.stopped: list[int] = []

    async def start_metric(self, metric_id):
        pass

    async def stop_metric(self, metric_id):
        self.stopped.append(metric_id)


@pytest.fixture
def env(monkeypatch):
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine)
    app = FastAPI()
    app.include_router(metrics_systems.router)
    app.include_router(metrics_builder.router)

    def _db():
        db = Session()
        try:
            yield db
        finally:
            db.close()
    app.dependency_overrides[get_db] = _db
    sched = _NoScheduler()
    import agents.metrics_scheduler as ms
    monkeypatch.setattr(ms, "scheduler", sched)
    client = TestClient(app)
    sid = client.post("/api/metrics/systems", json={"itServiceCi": "CI00000001", "name": "Тест", "monSystemCi": "CI00000002"}).json()["id"]
    return client, Session, sid, sched


def _metric(client, sid, **kw):
    body = {"metricName": "CPU", "metricType": "Saturation", "valueMin": 1, "valueMax": 5, "valuePattern": "sine", **kw}
    return client.post(f"/api/metrics/systems/{sid}/metrics", json=body)


def test_создание_с_типом_и_паттерном(env):
    client, Session, sid, _ = env
    r = _metric(client, sid)
    assert r.status_code == 201, r.text
    assert r.json()["metricType"] == "Saturation"
    b = client.get(f"/api/metrics/metrics/{r.json()['id']}/builder").json()
    assert b["valuesConfig"]["pattern"] == "sine"          # раньше неизвестный паттерн молча становился random


@pytest.mark.parametrize("kw, text", [
    ({"metricType": ""}, "metricType"),                      # так приходило из выпадающего списка без value
    ({"valuePattern": ""}, "valuePattern"),
    ({"valueMin": 10, "valueMax": 1}, "valueMin"),
    ({"metricName": "  "}, "metricName"),
])
def test_ошибки_создания_понятные(env, kw, text):
    client, _, sid, _ = env
    r = _metric(client, sid, **kw)
    assert r.status_code == 400 and text in r.json()["detail"]


def test_правка_метаданных_сбрасывает_отметку_metadata(env):
    client, Session, sid, _ = env
    mid = _metric(client, sid).json()["id"]
    from datetime import datetime, timezone
    with Session() as db:
        m = db.get(MetricRow, mid)
        m.last_metadata_sent_at = datetime.now(timezone.utc)
        m.last_thresholds_sent_at = datetime.now(timezone.utc)
        db.commit()
    # Только значения — METADATA не трогается.
    assert client.patch(f"/api/metrics/metrics/{mid}", json={"valueMax": 50}).status_code == 200
    with Session() as db:
        assert db.get(MetricRow, mid).last_metadata_sent_at is not None
    # Тип — METADATA уйдёт с ближайшей отправкой.
    assert client.patch(f"/api/metrics/metrics/{mid}", json={"metricType": "Latency"}).status_code == 200
    with Session() as db:
        assert db.get(MetricRow, mid).last_metadata_sent_at is None
    assert client.patch(f"/api/metrics/metrics/{mid}", json={"valueMin": 100}).status_code == 400   # min > max (50)
    assert client.patch(f"/api/metrics/metrics/{mid}", json={"valuePattern": "bad"}).status_code == 400


def test_пороги_проверяются_до_изменений_и_переотправляются(env):
    client, Session, sid, _ = env
    mid = _metric(client, sid).json()["id"]
    url = f"/api/metrics/metrics/{mid}/thresholds-config"
    good = {"enabled": True, "combination_selector": "worst", "rows": [{"health_type": 5, "min_value": 90, "max_value": 100, "is_percent": False}]}
    assert client.put(url, json=good).status_code == 200
    from datetime import datetime, timezone
    with Session() as db:
        db.get(MetricRow, mid).last_thresholds_sent_at = datetime.now(timezone.utc)
        db.commit()
    bad = {**good, "rows": [{"health_type": 9, "min_value": 1, "max_value": 2, "is_percent": False}]}
    assert client.put(url, json=bad).status_code == 400
    rows = client.get(f"/api/metrics/metrics/{mid}/builder").json()["thresholdsConfig"]["rows"]
    assert len(rows) == 1 and rows[0]["health_type"] == 5      # неверный запрос не стёр прежние пороги
    assert client.put(url, json={**good, "rows": [{"health_type": 4, "min_value": 80, "max_value": 90, "is_percent": False}]}).status_code == 200
    with Session() as db:
        assert db.get(MetricRow, mid).last_thresholds_sent_at is None


def test_удаление_останавливает_планировщик(env):
    client, _, sid, sched = env
    mid = _metric(client, sid).json()["id"]
    assert client.delete(f"/api/metrics/metrics/{mid}").status_code == 200
    assert sched.stopped == [mid]


def test_мигание_по_интервалу_времени(monkeypatch):
    from agents import metrics_message_builder as mb
    t = {"now": 0.0}
    monkeypatch.setattr(mb.time, "time", lambda: t["now"])
    health = lambda: mb.calculate_health(1, True, "pattern", 0, health_pattern="flapping", flap_interval_min=5)
    assert health() == 1
    t["now"] = 5 * 60 + 1          # через 5 минут — статус сменился, сколько бы раз ни отправляли
    assert health() == 3
    t["now"] = 10 * 60 + 1
    assert health() == 1


def test_плановая_отправка_несёт_точки_за_сутки(env, monkeypatch):
    client, Session, sid, _ = env
    mid = _metric(client, sid).json()["id"]
    client.post(f"/api/metrics/systems/{sid}/toggle")
    sent = []
    import agents.kafka_client as kc
    monkeypatch.setattr(kc.KafkaClient, "send", classmethod(lambda cls, topic, payload, key=None, kafka_cfg=None, **kw:
                                                            sent.append((topic, payload)) or {"offset": len(sent)}))
    import db.postgres as pg
    monkeypatch.setattr(pg, "SessionLocal", Session)
    from agents.metrics_scheduler import MetricsScheduler
    import json
    with Session() as db:
        db.get(MetricRow, mid).is_active = True
        db.commit()
    MetricsScheduler._do_send(mid)
    MetricsScheduler._do_send(mid)
    from backend.api.metrics_settings import _DEFAULTS
    data_topic = _DEFAULTS["kafka_topic_data"]["value"]
    data = [json.loads(p) for t, p in sent if t == data_topic]
    assert len(data) == 2
    assert len(data[0]["metrics"]["data"]) == 1
    assert len(data[1]["metrics"]["data"]) == 2   # вторая отправка несёт и первую точку (лог теперь пишется)


def test_sqlite_лог_со_старым_bigint_пересоздаётся(tmp_path, monkeypatch):
    from sqlalchemy import create_engine, text
    import db.postgres as pg
    eng = create_engine(f"sqlite:///{tmp_path / 'old.db'}")
    with eng.begin() as c:
        c.execute(text("CREATE TABLE generation_log (id BIGINT NOT NULL, test_metric_id INTEGER NOT NULL, "
                       "sent_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL, value_sent NUMERIC, baseline_sent NUMERIC, "
                       "health_sent INTEGER, thresholds_sent BOOLEAN, kafka_offset BIGINT, status VARCHAR(20), "
                       "error_message TEXT, message_json TEXT, PRIMARY KEY (id))"))
        c.execute(text("INSERT INTO generation_log (id, test_metric_id, status) VALUES (7, 1, 'success')"))
    monkeypatch.setattr(pg, "engine", eng)
    pg._fix_sqlite_generation_log()
    pg._fix_sqlite_generation_log()           # повторно — ничего не делает
    with eng.begin() as c:
        c.execute(text("INSERT INTO generation_log (test_metric_id, status, thresholds_sent) VALUES (1, 'success', 0)"))   # id сам
        assert [r[0] for r in c.execute(text("SELECT id FROM generation_log ORDER BY id"))] == [7, 8]


def test_удаление_услуги_останавливает_её_метрики(env):
    client, _, sid, sched = env
    ids = [_metric(client, sid, metricName=f"M{i}").json()["id"] for i in range(2)]
    assert client.delete(f"/api/metrics/systems/{sid}").status_code == 200
    assert sorted(sched.stopped) == sorted(ids)
