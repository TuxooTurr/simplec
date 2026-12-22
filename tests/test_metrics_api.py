"""Генератор Метрик ОД: создание и правка метрик, пороги, повторная отправка METADATA/THRESHOLDS после правок."""
import asyncio
import json
import time
from datetime import timedelta

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import db.metrics_models  # noqa: F401 — регистрирует таблицы метрик в Base
from agents.metrics_scheduler import MetricsScheduler
from backend.api import metrics_builder, metrics_settings, metrics_systems
from db.metrics_models import MetricsSettings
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


TOPICS = ("SNSDELTA.KSHU_METRIC_EVENT.V1", "SNSDELTA.KSHU_METADATA_EVENT.V1", "SNSDELTA.KSHU_THRESHOLDS_EVENT.V1")
FULL = {
    "metricName": "CERT-REQUEST-FAIL", "metricType": "Errors", "metricDescription": "Ошибка запроса", "metricUnit": "tps",
    "objectName": "certificate-service",
    "values": {"pattern": "constant", "value_min": 7, "value_max": 7},
    "baseline": {"enabled": True, "calc_method": "fixed", "fixed_value": 2},
    "thresholds": {"enabled": True, "rows": [{"health_type": 1, "min_value": 0, "max_value": 5},
                                             {"health_type": 2, "min_value": 5, "max_value": None}]},
    "health": {"enabled": True, "calc_method": "auto"},
}


@pytest.fixture
def kafka(env, monkeypatch):
    """Отправленное в Kafka: [(топик, сообщение, ключ)]; box["fail"] — ошибка брокера."""
    _, Session, *_ = env
    import agents.kafka_client as kc
    import db.postgres as pg
    monkeypatch.setattr(pg, "SessionLocal", Session)
    box = {"sent": [], "fail": ""}

    def send_many(cls, messages, kafka_cfg=None):
        if box["fail"]:
            raise RuntimeError(box["fail"])
        box["sent"] += [(t, json.loads(p), k) for t, p, k in messages]
        return [{"topic": t, "offset": i, "partition": 0} for i, (t, *_) in enumerate(messages)]
    monkeypatch.setattr(kc.KafkaClient, "send_many", classmethod(send_many))
    with Session() as db:
        db.add(MetricsSettings(key="kafka_bootstrap_servers", value="broker:9093"))
        for key, topic in zip(("data", "metadata", "thresholds"), TOPICS):
            db.add(MetricsSettings(key=f"kafka_topic_{key}", value=topic))
        db.commit()
    return box


def _full(client, sid, **kw):
    r = client.post(f"/api/metrics/systems/{sid}/metrics", json={**FULL, **kw})
    assert r.status_code == 201, r.text
    return r.json()


def test_сообщения_по_образцам_топиков(env, kafka):
    """Набор полей и типы — как в реальных сообщениях SNSDELTA.KSHU_*_EVENT.V1."""
    client, _, sid, _ = env
    m = _full(client, sid)
    client.post(f"/api/metrics/systems/{sid}/toggle")
    MetricsScheduler._do_send(m["id"])
    assert [t for t, *_ in kafka["sent"]] == [TOPICS[1], TOPICS[2], TOPICS[0]]      # описание и пороги — до значения
    meta, thr, data = (msg for _, msg, _ in kafka["sent"])
    assert {k for *_, k in kafka["sent"]} == {m["metricHash"]}
    assert meta == {
        "version": "1.0", "metric_hash": m["metricHash"], "mon_system_ci": "CI00000002", "it_service_ci": "CI00000001",
        "object_ci": "CI00000001", "object_id": "certificate-service", "object_name": "certificate-service", "object_type": "service",
        "metric_id": "CERT-REQUEST-FAIL", "metric_name": "CERT-REQUEST-FAIL", "metric_description": "Ошибка запроса",
        "metric_type": "Errors", "metric_group": "App", "metric_unit": "tps", "metric_period_sec": 60}
    assert thr.pop("threshold_ts") == pytest.approx(time.time(), abs=5)
    assert thr == {"version": "1.0", "metric_hash": m["metricHash"], "combination_selector": "worst", "baseline_deviation": None,
                   "threshold": [{"max": 5.0, "min": 0.0, "status": "normal"}, {"max": None, "min": 5.0, "status": "warning"}]}
    (point,) = data["metrics"]["data"]
    assert point.pop("metric_ts") == pytest.approx(time.time(), abs=5)
    assert point == {"metric_hash": m["metricHash"], "metric_value": 7.0, "baseline_value": 2.0, "metric_status": "warning"}


def test_повторные_отправки_без_ошибки_и_без_лишних_описаний(env, kafka):
    """Раньше вторая отправка падала: дата с зоной минус дата без зоны, а описание и пороги больше не обновлялись."""
    client, Session, sid, _ = env
    mid = _full(client, sid)["id"]
    client.post(f"/api/metrics/systems/{sid}/toggle")
    for _ in range(3):
        MetricsScheduler._do_send(mid)
    assert [t for t, *_ in kafka["sent"]].count(TOPICS[0]) == 3
    assert [t for t, *_ in kafka["sent"]].count(TOPICS[1]) == 1
    assert all(len(msg["metrics"]["data"]) == 1 for t, msg, _ in kafka["sent"] if t == TOPICS[0])
    logs = client.get(f"/api/metrics/metrics/{mid}/logs").json()["logs"]
    assert [x["status"] for x in logs] == ["success"] * 3 and logs[0]["sentAt"].endswith("Z")
    with Session() as db:                                  # сутки прошли — описание и пороги уходят снова
        m = db.get(MetricRow, mid)
        m.last_metadata_sent_at = m.last_thresholds_sent_at = m.last_metadata_sent_at - timedelta(hours=25)
        db.commit()
    MetricsScheduler._do_send(mid)
    assert [t for t, *_ in kafka["sent"]][-3:] == [TOPICS[1], TOPICS[2], TOPICS[0]]


def test_ошибка_kafka_видна_у_метрики(env, kafka):
    client, _, sid, _ = env
    mid = _full(client, sid)["id"]
    kafka["fail"] = "NoBrokersAvailable"
    r = client.post(f"/api/metrics/metrics/{mid}/send-now").json()
    assert r["ok"] is False and "NoBrokers" in r["error"]
    row = client.get(f"/api/metrics/systems/{sid}/metrics").json()["metrics"][0]
    assert row["last"]["ok"] is False and "NoBrokers" in row["last"]["error"] and row["lastSentAt"] is None
    kafka["fail"] = ""
    r = client.post(f"/api/metrics/metrics/{mid}/send-now").json()
    assert r["ok"] and [x["kind"] for x in r["sent"]] == ["METADATA", "THRESHOLDS", "DATA"]
    last = client.get(f"/api/metrics/metrics/{mid}").json()["last"]
    assert (last["value"], last["baseline"], last["health"]) == (7.0, 2.0, 2)


def test_без_адреса_kafka_понятная_ошибка(env, monkeypatch):
    client, _, sid, _ = env
    import agents.metrics_sender as sender
    monkeypatch.setattr(sender, "MOCK", False)
    monkeypatch.setitem(metrics_settings._DEFAULTS, "kafka_bootstrap_servers", {"value": "", "description": ""})
    mid = _full(client, sid)["id"]
    assert "Не указан адрес Kafka" in client.post(f"/api/metrics/metrics/{mid}/send-now").json()["error"]


def test_включение_метрики_включает_услугу(env):
    """Раньше метрика выключенной услуги выглядела включённой, но молча не отправлялась."""
    client, _, sid, _ = env
    a, b = _full(client, sid)["id"], _full(client, sid, metricName="B")["id"]
    assert client.post(f"/api/metrics/metrics/{a}/toggle").json() == {"id": a, "isActive": True, "systemActive": True}
    assert client.get(f"/api/metrics/metrics/{b}").json()["isActive"] is False


def test_первая_отправка_сразу(monkeypatch):
    order = []
    sched = MetricsScheduler()
    monkeypatch.setattr(sched, "_do_send", lambda mid: order.append("send"))
    monkeypatch.setattr(sched, "_get_period", lambda mid: order.append("period"))   # None — метрики нет, цикл завершается
    asyncio.run(sched._run_metric(1))
    assert order == ["send", "period"]


def test_форма_одним_запросом_и_неверный_раздел_ничего_не_меняет(env):
    client, _, sid, _ = env
    m = _full(client, sid)
    assert m["config"]["thresholds"]["rows"][1]["health_type"] == 2 and m["config"]["baseline"]["fixed_value"] == 2
    url = f"/api/metrics/metrics/{m['id']}"
    bad = {"metricName": "Новое", "thresholds": {"enabled": True, "rows": []}}
    assert client.patch(url, json=bad).status_code == 400
    assert client.patch(url, json={"thresholds": {"enabled": False}}).status_code == 400     # здоровье «по порогам» без порогов
    assert client.get(url).json()["metricName"] == "CERT-REQUEST-FAIL"
    assert client.get(url).json()["config"]["thresholds"]["enabled"] is True
    assert client.post(f"/api/metrics/systems/{sid}/metrics", json=FULL).status_code == 409  # тот же объект и название
    renamed = client.patch(url, json={"metricName": "Новое"}).json()
    assert (renamed["metricId"], renamed["metricHash"]) == ("CERT-REQUEST-FAIL", m["metricHash"])
    assert client.patch(url, json={"objectName": "другой"}).json()["metricHash"] != m["metricHash"]


def test_предпросмотр_формы_не_сохраняет(env):
    client, Session, sid, _ = env
    r = client.post(f"/api/metrics/systems/{sid}/preview", json=FULL)
    assert r.status_code == 200, r.text
    p = r.json()
    assert len(p["points"]) == 60 and p["points"][1]["ts"] - p["points"][0]["ts"] == 60
    assert p["data"]["metrics"]["data"][0]["metric_status"] == "warning" and p["thresholds"]["threshold"][0]["status"] == "normal"
    with Session() as db:
        assert db.query(MetricRow).count() == 0


def test_всплеск_не_проскакивает_между_отправками():
    from agents.metrics_message_builder import generate_value
    # интервал 15 минут, отправка раз в минуту: 5% = 45 с — раньше всплеск мог не попасть ни в одну отправку
    for start in range(0, 60, 7):
        vals = [generate_value("spike", 1, 9, spike_interval_min=15, period_sec=60, at=start + i * 60) for i in range(15)]
        assert 1 <= vals.count(9.0) <= 2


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


def test_метрика_включается_по_одной_и_показывается_честно(env):
    client, Session, sid, _ = env
    a, b = (_metric(client, sid, metricName=n, start=False).json() for n in ("A", "B"))
    with Session() as db:                     # как в старых данных: отметка у метрики стоит, а услуга выключена
        db.query(MetricRow).update({"is_active": True})
        db.commit()
    rows = client.get(f"/api/metrics/systems/{sid}/metrics").json()["metrics"]
    assert [m["isActive"] for m in rows] == [False, False]
    assert client.post(f"/api/metrics/metrics/{a['id']}/toggle").json() == {"id": a["id"], "isActive": True, "systemActive": True}
    on = {m["id"]: m["isActive"] for m in client.get(f"/api/metrics/systems/{sid}/metrics").json()["metrics"]}
    assert on == {a["id"]: True, b["id"]: False}
    assert _metric(client, sid, metricName="C", start=False).json()["isActive"] is False     # услуга работает, метрику не запускали


def test_создать_и_запустить_включает_услугу(env):
    client, _, sid, _ = env
    assert _metric(client, sid, start=True).json()["isActive"] is True
    assert client.get("/api/metrics/systems").json()["systems"][0]["isActive"] is True


def test_график_формы_показывает_весь_цикл(env):
    client, _, sid, _ = env
    body = {**FULL, "metricPeriodSec": 60, "health": {"enabled": True, "calc_method": "pattern", "health_pattern": "degrading", "degrade_hours": 4}}
    pts = client.post(f"/api/metrics/systems/{sid}/preview", json=body).json()["points"]
    assert pts[0]["health"] == 1 and pts[-1]["health"] == 5 and (pts[1]["ts"] - pts[0]["ts"]) % 60 == 0


def test_предпросмотр_переименования_оставляет_идентификатор(env):
    client, _, sid, _ = env
    m = _full(client, sid)
    p = client.post(f"/api/metrics/systems/{sid}/preview?metric_id={m['id']}", json={**FULL, "metricName": "Новое"}).json()
    assert (p["metadata"]["metric_hash"], p["metadata"]["metric_id"], p["metadata"]["metric_name"]) == (m["metricHash"], m["metricId"], "Новое")
