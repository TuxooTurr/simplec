"""«Просмотр Kafka», режим «Агент»: шаблоны, трассировка по цепочке ключей связи, ИИ-слой, фоновая задача."""

import time

from fastapi import FastAPI
from fastapi.testclient import TestClient

import backend.api.kafka_explorer as ke
import db.kafka_trace_templates_store as store
from agents import kafka_trace as kt
from backend.mock import kafka as mock_kafka


def _client(tmp_path, monkeypatch) -> TestClient:
    monkeypatch.setattr(store, "_FILE", tmp_path / "kafka_trace_templates.json")
    app = FastAPI()
    app.include_router(ke.router)
    return TestClient(app)


def test_template_crud_dedupes_topics_and_clamps_depth(tmp_path, monkeypatch):
    c = _client(tmp_path, monkeypatch)
    r = c.post("/api/kafka/trace-templates", json={
        "name": "  Путь заявки ", "connection_id": "conn1",
        "topics": ["b.topic", "a.topic", "b.topic", " "], "depth": 99999,
    })
    assert r.status_code == 200
    tpl = r.json()
    # порядок топиков сохраняется — от него зависит цвет топика в чате
    assert tpl["name"] == "Путь заявки" and tpl["topics"] == ["b.topic", "a.topic"]
    assert tpl["depth"] == store.DEPTH_MAX

    r = c.put(f"/api/kafka/trace-templates/{tpl['id']}", json={"topics": ["c.topic"], "depth": 1})
    assert r.json()["topics"] == ["c.topic"] and r.json()["depth"] == store.DEPTH_MIN
    assert r.json()["name"] == "Путь заявки"  # не переданное поле не затирается

    assert [t["id"] for t in c.get("/api/kafka/trace-templates").json()] == [tpl["id"]]
    assert c.delete(f"/api/kafka/trace-templates/{tpl['id']}").status_code == 200
    assert c.get("/api/kafka/trace-templates").json() == []
    assert c.delete(f"/api/kafka/trace-templates/{tpl['id']}").status_code == 404


def test_template_requires_name_and_topics(tmp_path, monkeypatch):
    c = _client(tmp_path, monkeypatch)
    assert c.post("/api/kafka/trace-templates", json={"name": "", "topics": ["a"]}).status_code == 400
    assert c.post("/api/kafka/trace-templates", json={"name": "x", "topics": []}).status_code == 400
    tpl = c.post("/api/kafka/trace-templates", json={"name": "x", "topics": ["a"]}).json()
    assert c.put(f"/api/kafka/trace-templates/{tpl['id']}", json={"topics": [""]}).status_code == 400


def test_messages_limit_allows_deep_trace(tmp_path, monkeypatch):
    c = _client(tmp_path, monkeypatch)
    seen = {}
    monkeypatch.setattr(ke.KafkaExplorerStore, "get_connection", staticmethod(lambda _id: {"id": _id}))
    monkeypatch.setattr(ke.KafkaClient, "fetch_recent",
                        classmethod(lambda cls, topic, limit=50, kafka_cfg=None: seen.setdefault("limit", limit) and []))
    c.post("/api/kafka/messages", json={"connection_id": "c", "topic": "t", "limit": 99999})
    assert seen["limit"] == ke.MAX_FETCH == 5000


def _cache(depth=5000):
    return {t: mock_kafka.fetch_recent(t, depth) for t in mock_kafka.topics()}


def test_plain_search_by_mpr_misses_the_contextid_part_of_the_path():
    """Исходная проблема: по номеру МПР видно только mpr-in и первое agent-in."""
    num = mock_kafka.mpr(3)
    hits = {t: sum(kt.matches(m, num) for m in msgs) for t, msgs in _cache().items()}
    assert hits["mpr-in"] == 1 and hits["agent-in"] == 1 and hits["agent-out"] == 0


def test_trace_follows_contextid_and_does_not_break_the_chain():
    num, ctx = mock_kafka.mpr(3), mock_kafka.context_id(3)
    tr = kt.Trace(_cache(), num)
    tr.run()
    items = tr.result_items()
    by_topic = {}
    for it in items:
        by_topic[it["topic"]] = by_topic.get(it["topic"], 0) + 1
    assert by_topic == {"mpr-in": 1, "agent-in": 2, "agent-out": 3, "mpr-audit": 1}
    assert [it["timestamp"] for it in items] == sorted(it["timestamp"] for it in items)
    assert any(t["value"] == ctx and t["field"] == "contextId" for t in tr.terms)
    # прыжок 0 — по номеру, прыжок 1 — по contextId
    assert {it["hop"] for it in items if it["topic"] == "agent-out"} == {1}
    assert "agent-out (3)" in tr.path_summary()


def test_noise_value_is_not_followed():
    """Общее значение в поле связи (одинаковое у всех) не тянет весь топик."""
    msgs = [{"offset": i, "partition": 0, "timestamp": i, "key": None, "headers": [],
             "value": '{"id": "X-%d", "sessionId": "SHARED-SESSION"}' % i} for i in range(30)]
    tr = kt.Trace({"t": msgs}, "X-7")
    tr.run()
    assert len(tr.items) == 1
    assert any(s["kind"] == "warn" and "SHARED-SESSION" in s["text"] for s in tr.steps)


def test_custom_link_key_and_hop_limit():
    msgs = [
        {"offset": 0, "partition": 0, "timestamp": 1, "key": None, "headers": [], "value": '{"q": "START-1", "orderRef": "ORD-9"}'},
        {"offset": 1, "partition": 0, "timestamp": 2, "key": None, "headers": [], "value": '{"orderRef": "ORD-9", "contextId": "CTX-5"}'},
        {"offset": 2, "partition": 0, "timestamp": 3, "key": None, "headers": [], "value": '{"contextId": "CTX-5", "done": true}'},
    ]
    assert len(_run({"t": msgs}, "START-1")) == 1                       # orderRef — не ключ по умолчанию
    assert len(_run({"t": msgs}, "START-1", link_keys=["order_ref"])) == 3
    tr = kt.Trace({"t": msgs}, "START-1", link_keys=["orderRef"], max_hops=1)
    tr.run()
    assert len(tr.items) == 2 and any("предел прыжков" in s["text"] for s in tr.steps)


def _run(cache, q, **kw):
    tr = kt.Trace(cache, q, **kw)
    tr.run()
    return tr.items


def test_llm_suggestions_are_added_only_if_present_in_messages():
    msgs = [
        {"offset": 0, "partition": 0, "timestamp": 1, "key": None, "headers": [], "value": '{"q": "START-1", "ticket": "TCK-77"}'},
        {"offset": 1, "partition": 0, "timestamp": 2, "key": None, "headers": [], "value": '{"ticket": "TCK-77", "ok": true}'},
    ]
    calls = []

    def chooser(ctx):
        calls.append(ctx)
        return {"follow": [{"field": "ticket", "value": "TCK-77"}, {"field": "x", "value": "INVENTED-1"}],
                "comment": "Заявка связана полем ticket"}
    tr = kt.Trace({"t": msgs}, "START-1", chooser=chooser)
    tr.run()
    assert len(tr.items) == 2
    assert not any(t["value"] == "INVENTED-1" for t in tr.terms)
    assert any(s["kind"] == "agent" for s in tr.steps)


def test_llm_failure_does_not_break_rule_chain():
    def broken(_ctx):
        raise RuntimeError("bridge down")
    tr = kt.Trace(_cache(), mock_kafka.mpr(5), chooser=broken)
    tr.run()
    assert sum(1 for it in tr.items.values() if it["topic"] == "agent-out") == 3
    assert any("ИИ-слой не ответил" in s["text"] for s in tr.steps)


def test_parse_json_answer_handles_fenced_reply():
    assert kt.parse_json_answer('Вот:\n```json\n{"follow": [], "comment": "ok"}\n```')["comment"] == "ok"


def test_trace_job_end_to_end(tmp_path, monkeypatch):
    c = _client(tmp_path, monkeypatch)
    monkeypatch.setattr(ke.KafkaExplorerStore, "get_connection", staticmethod(lambda _id: {"id": _id}))
    monkeypatch.setattr(ke.KafkaClient, "fetch_recent",
                        classmethod(lambda cls, topic, limit=50, kafka_cfg=None: mock_kafka.fetch_recent(topic, limit)
                                    if topic != "broken" else (_ for _ in ()).throw(RuntimeError("no leader"))))
    assert c.post("/api/kafka/trace", json={"connection_id": "c", "topics": [], "query": "abc"}).status_code == 400
    assert c.post("/api/kafka/trace", json={"connection_id": "c", "topics": ["a"], "query": "ab"}).status_code == 400
    r = c.post("/api/kafka/trace", json={"connection_id": "c", "topics": ["mpr-in", "agent-in", "agent-out", "broken"],
                                         "query": mock_kafka.mpr(1), "depth": 1000})
    job_id = r.json()["job_id"]
    for _ in range(100):
        view = c.get(f"/api/kafka/trace/{job_id}").json()
        if view["status"] != "running":
            break
        time.sleep(0.05)
    assert view["status"] == "done"
    assert len(view["items"]) == 6
    rows = {t["topic"]: t for t in view["topics"]}
    assert rows["broken"]["status"] == "error" and "no leader" in rows["broken"]["error"]
    assert rows["agent-out"]["matched"] == 3
    assert any("Не прочитаны топики: broken" in s["text"] for s in view["steps"])
    assert view["summary"].startswith("Найдено 6")
    assert c.post(f"/api/kafka/trace/{job_id}/cancel").status_code == 200
    assert c.get("/api/kafka/trace/nope").status_code == 404


def _chain_cache(depth=1000):
    return {t: mock_kafka.fetch_recent(t, depth) for t in ("mpr-in", "agent-in", "agent-out")}


def test_result_goes_from_earliest_and_links_request_to_response():
    tr = kt.Trace(_chain_cache(), mock_kafka.mpr(1))
    tr.run()
    items = tr.result_items()
    assert [it["timestamp"] for it in items] == sorted(it["timestamp"] for it in items)   # сверху вниз от раннего
    assert [it["topic"] for it in items] == ["mpr-in", "agent-in", "agent-out", "agent-in", "agent-out", "agent-out"]
    assert items[0]["parent"] == ""                                       # начало пути — без связи
    assert items[1]["parent"] == items[0]["id"] and items[1]["link_value"] == mock_kafka.mpr(1)
    ctx = mock_kafka.context_id(1)
    # ответ в agent-out — на запрос в agent-in, по contextId
    assert items[2]["parent"] == items[1]["id"] and items[2]["link_field"] == "contextId" and items[2]["link_value"] == ctx
    assert all(it["parent"] == items[k]["id"] for k, it in enumerate(items[1:]))


def test_fetch_more_mock_reads_older_portion():
    have = mock_kafka.fetch_recent("agent-out", 10)
    lo = min(m["offset"] for m in have)
    more = mock_kafka.fetch_more("agent-out", {0: (lo, max(m["offset"] for m in have))}, 10)
    assert len(more) == 10 and all(lo - 10 <= m["offset"] < lo for m in more)
    assert mock_kafka.fetch_more("agent-out", {0: (0, 10_000)}, 10) == []   # всё прочитано


def test_trace_more_reads_further_and_extends_the_path(tmp_path, monkeypatch):
    c = _client(tmp_path, monkeypatch)
    monkeypatch.setattr(ke.KafkaExplorerStore, "get_connection", staticmethod(lambda _id: {"id": _id}))
    monkeypatch.setattr(ke.KafkaClient, "fetch_recent",
                        classmethod(lambda cls, topic, limit=50, kafka_cfg=None: mock_kafka.fetch_recent(topic, limit)))
    monkeypatch.setattr(ke.KafkaClient, "fetch_more",
                        classmethod(lambda cls, topic, seen, limit=500, kafka_cfg=None: mock_kafka.fetch_more(topic, seen, limit)))

    def wait(job_id):
        for _ in range(100):
            v = c.get(f"/api/kafka/trace/{job_id}").json()
            if v["status"] != "running":
                return v
            time.sleep(0.05)
        raise AssertionError("не закончилась")

    # МПР из начала цепочки: в последние 10 сообщений топиков он не попадает
    job_id = c.post("/api/kafka/trace", json={"connection_id": "c", "topics": ["mpr-in", "agent-in", "agent-out"],
                                              "query": mock_kafka.mpr(33), "depth": 10}).json()["job_id"]
    first = wait(job_id)
    assert first["status"] == "done" and len(first["items"]) < 6
    for _ in range(5):
        assert c.post(f"/api/kafka/trace/{job_id}/more").status_code == 200
        v = wait(job_id)
        if len(v["items"]) == 6:
            break
    assert v["status"] == "done" and len(v["items"]) == 6 and v["more_rounds"] >= 1
    assert v["scanned"] > first["scanned"] and any(s["text"].startswith("Дочитал") for s in v["steps"])
    assert c.post("/api/kafka/trace/nope/more").status_code == 404
