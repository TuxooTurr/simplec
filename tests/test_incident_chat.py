"""Генератор чата по инциденту: номера чатов, сообщения A2A, порядок «чат → пауза → обработка», корзины, API."""

import json

import jwt
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

import db.incident_chat_store as store
import db.incident_gen_store as gen_store
from backend.api import incident_chat as ic
from backend.api import incident_catalog as cat


class _Meta:
    def __init__(self, offset):
        self.offset, self.partition = offset, 0


class _Fut:
    def __init__(self, offset, fail=False):
        self.offset, self.fail = offset, fail

    def get(self, timeout=None):
        if self.fail:
            raise RuntimeError("broker down")
        return _Meta(self.offset)


class FakeProducer:
    def __init__(self, fail_ci=""):
        self.sent, self.fail_ci, self.closed = [], fail_ci, False

    def send(self, topic, value=None, key=None, partition=None, headers=None):
        h = dict(headers)
        self.sent.append({"topic": topic, "value": json.loads(value), "headers": h, "partition": partition})
        return _Fut(len(self.sent) - 1, fail=h["SystemCi"].decode() == self.fail_ci)

    def flush(self, timeout=None):
        pass

    def close(self, timeout=None):
        self.closed = True


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "FILE", tmp_path / "incident_chat.json")
    monkeypatch.setattr(gen_store, "_FILE", tmp_path / "incident_gen.json")
    producer = FakeProducer()
    from agents.kafka_client import KafkaClient
    from backend.api import incident_gen
    monkeypatch.setattr(KafkaClient, "_build_producer", staticmethod(lambda cfg=None: producer))
    monkeypatch.setattr(incident_gen, "kafka_cfg", lambda settings: {})
    store.update(lambda d: d["settings"].update(wait_sec=0))
    return producer


def ci(i=0):
    return cat.SERVICES[i]["ci"]


def test_chat_numbers_do_not_break_after_99(env):
    store.update(lambda d: d.update(next_chat=98))
    assert store.reserve_chats(3) == ["IM00000098", "IM00000099", "IM00000100"]
    assert store.read()["next_chat"] == 101
    assert store.chat_number(5) == "IM00000005"


def test_check_inc():
    assert ic.check_inc(" im0284587308 ") == "IM0284587308"
    assert ic.check_inc("INC0000905570") == "INC0000905570"
    assert ic.check_inc("", required=False) == ""
    for bad in ("", "12345", "IM-1", "ИМ123456"):
        with pytest.raises(HTTPException):
            ic.check_inc(bad)


def test_unknown_service_rejected(env):
    with pytest.raises(HTTPException, match="нет в списке"):
        ic.services_for(["CI99999999"])
    assert [s["ci"] for s in ic.services_for([ci(), ci(), ci(1)])] == [ci(), ci(1)]


def test_send_chat_then_processing_same_context(env):
    sleeps = []
    settings = store.read()["settings"] | {"wait_sec": 7}
    services = ic.services_for([ci(), ci(1)])
    rows = ic.run_send(settings, services, "IM0284587308", "Ошибки 4хх", True, ["IM00000031", "IM00000032"], sleep=sleeps.append)
    assert sleeps == [7]                                   # одна пауза на всю отправку
    assert len(env.sent) == 4 and env.closed
    chats, procs = env.sent[:2], env.sent[2:]
    for row, chat, proc, svc in zip(rows, chats, procs, services):
        assert chat["topic"] == "agent-in" and chat["partition"] == 0
        assert chat["headers"]["RecipientAgentName"] == b"sber.support_platform.assistant_agent"
        assert proc["headers"]["RecipientAgentName"] == b"sber.support_platform.channel_agent"
        assert chat["headers"]["SenderAgentName"] == b"incident-import-service"
        token = jwt.decode(proc["headers"]["MessageToken"], "SBER911_SECRET_KEY", algorithms=["HS256"])
        assert token["systemCi"] == svc["ci"] and token["recipientAgentName"] == "sber.support_platform.channel_agent"
        ctx = chat["value"]["params"]["message"]["contextId"]
        assert ctx == proc["value"]["params"]["message"]["contextId"] == row["context_id"]
        assert ctx.startswith("incident-import-service#")
        event = json.loads(chat["value"]["params"]["message"]["parts"][0]["text"])
        assert event["messageText"] == "Создай чат по инциденту" and event["configElement"] == svc["ci"]
        assert event["event"]["title"] == f"ТЕСТОВЫЙ ИНЦИДЕНТ {row['chat']}-IM0284587308"
        text, data = proc["value"]["params"]["message"]["parts"]
        assert text["text"].startswith("ИНЦИДЕНТ: IM0284587308\n") and "Ошибки 4хх" in text["text"]
        value = json.loads(data["data"]["value"])
        assert data["data"]["type"] == "incidentit" and value["smId"] == "IM0284587308"
        assert value["configElement"]["smId"] == svc["ci"]
        assert "assigneeName" not in value                  # люди из примера ноутбука не уходят
        assert row["chat_offset"] is not None and row["process_offset"] is not None
    assert rows[0]["context_id"] != rows[1]["context_id"]  # у каждой КЭ свой чат


def test_failed_chat_skips_processing(env):
    env.fail_ci = ci(1)
    settings = store.read()["settings"]
    rows = ic.run_send(settings, ic.services_for([ci(), ci(1)]), "IM1234567", "", True, ["IM1", "IM2"], sleep=lambda s: None)
    assert "broker down" in rows[1]["chat_error"] and rows[1]["process_error"] == "Не отправлен: чат не создан"
    assert len(env.sent) == 3                              # 2 чата + обработка только первого


def test_chat_only_without_number(env):
    rows = ic.run_send(store.read()["settings"], ic.services_for([ci()]), "", "", False, ["IM7"],
                       sleep=lambda s: pytest.fail("без обработки паузы нет"))
    assert len(env.sent) == 1 and rows[0]["inc"] == "" and "process_offset" not in rows[0]


@pytest.fixture
def client(env):
    from backend.api.auth import require_superuser
    app = FastAPI()
    app.include_router(ic.router)
    app.dependency_overrides[require_superuser] = lambda: {"login": "qa"}
    with TestClient(app) as c:
        yield c


def test_api_send_history_and_baskets(client, env):
    st = client.get("/api/incident-chat/state").json()
    assert st["next_chat_number"] == "IM00000001" and st["settings"]["topic"] == "agent-in"

    assert client.post("/api/incident-chat/send", json={"cis": [ci()], "inc": ""}).status_code == 422
    run = client.post("/api/incident-chat/send", json={"cis": [ci(), ci(1)], "inc": "IM0284587308"}).json()
    assert [r["chat"] for r in run["results"]] == ["IM00000001", "IM00000002"]
    assert run["inc"] == "IM0284587308"
    assert client.get("/api/incident-chat/history").json()["history"][0]["id"] == run["id"]

    s = client.get("/api/incident-chat/state").json()["settings"]
    s.update(next_chat=500, wait_sec=0)
    assert client.put("/api/incident-chat/settings", json=s).json()["next_chat_number"] == "IM00000500"

    bad = client.post("/api/incident-chat/baskets", json={"name": "x", "cis": ["CI99999999"]})
    assert bad.status_code == 422
    b = client.post("/api/incident-chat/baskets", json={"name": "Две КЭ", "cis": [ci(), ci(1)]}).json()
    bid = b["id"]
    assert client.post(f"/api/incident-chat/baskets/{bid}/send", json={"inc": ""}).status_code == 422
    run = client.post(f"/api/incident-chat/baskets/{bid}/send", json={"inc": "INC0000905570"}).json()
    assert run["name"] == "Две КЭ" and [r["chat"] for r in run["results"]] == ["IM00000500", "IM00000501"]
    assert all(r["inc"] == "INC0000905570" for r in run["results"])

    # Свой номер у корзины важнее номера из формы.
    client.put(f"/api/incident-chat/baskets/{bid}", json={"name": "Две КЭ", "cis": [ci()], "inc": "IM0000000777"})
    run = client.post(f"/api/incident-chat/baskets/{bid}/send", json={"inc": "INC0000905570"}).json()
    assert run["results"][0]["inc"] == "IM0000000777"
    assert client.delete(f"/api/incident-chat/baskets/{bid}").json()["baskets"] == []
    assert client.delete("/api/incident-chat/history").json()["history"] == []
