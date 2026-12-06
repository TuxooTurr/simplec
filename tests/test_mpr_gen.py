"""Генератор МПР: сборка цепочки сообщений ПКАП (КЭ серверов → связи с ИР → МПР → связи МПР–КЭ), отправка, примеры, корзины."""

import asyncio
import json
import random
from datetime import datetime

import pytest
from fastapi import HTTPException

import db.mpr_gen_store as store
from backend.api import mpr_gen as mg


@pytest.fixture(autouse=True)
def data_file(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "_FILE", tmp_path / "mpr_gen.json")


def _params(**kw) -> mg.RunParams:
    base = dict(example_id="builtin-sowa", service_ci="CI00641491", ir_ci="CI06332747",
                related_cis=["CI01100666", "CI01110666", "CI01120666"], server_prefix="tvlds-pprb")
    return mg.RunParams(**{**base, **kw})


def _chain(params=None, **kw):
    data = store.read()
    return mg.build_chain(mg.find_example(data, (params or _params()).example_id), params or _params(), data["settings"],
                          number_start=41, server_ind=7, now=datetime(2026, 12, 5, 10, 30, 0), **kw)


def test_цепочка_порядок_топики_и_таблицы():
    chain = _chain()
    assert [m["step"] for m in chain] == [1, 2, 3, 4]
    assert [m["topic"] for m in chain] == ["REPL.PKAP1173.911_CMDB"] * 2 + ["REPL.PKAP1173.911_MPR"] * 2
    assert [(m["value"]["table_name"], m["value"]["table_schema"]) for m in chain] == [
        ("device2m1_911", "espd_receiver"), ("t_sm_rdh_cirelationsm1_nrt", "sberesm_receiver_nrt"),
        ("espd13_sbrisktaskm1", "espd_receiver"), ("sbrelatedevicem1_cr", "espd_receiver")]
    assert all(set(m["value"]) == {"table_name", "table_schema", "data"} for m in chain)


def test_кэ_серверов_по_шаблону_с_номером_из_префикса():
    rows = _chain()[0]["value"]["data"]
    assert [r["logical_name"] for r in rows] == ["CI01100666", "CI01110666", "CI01120666"]
    assert [r["tps_name"] for r in rows] == ["tvlds-pprb00007", "tvlds-pprb00008", "tvlds-pprb00009"]
    assert rows[0]["display_name"] == "tvlds-pprb00007 (CI01100666)"
    assert rows[0]["hpc_device_type_rus"] == "Сервер" and rows[0]["ctl_action"] == "I"
    infra = _chain(_params(server_prefix="tvldd-pprb"))[0]["value"]["data"]
    assert infra[0]["tps_name"] == "tvldd-pprb00007"


def test_связи_сервер_ир():
    rows = _chain()[1]["value"]["data"]
    assert rows[0] == {"tps_related_cis": "CI01100666", "logical_name": "CI06332747", "relationship_type": "Physical",
                       "ctl_action": "I", "ctl_validfrom": "2026-12-05T10:30:00", "relationship_name": "CI06332747-CI01100666"}


def test_мпр_номер_и_услуга_по_строкам_пример_не_меняется():
    two = {"table_name": "espd13_sbrisktaskm1", "table_schema": "espd_receiver",
           "data": [{"number": "X", "sb_service": "Y", "risk_number": "R1"}, {"number": "X", "risk_number": "R2"}]}
    mg.add_examples(mg.ExamplesBody(examples=[two]))
    eid = next(e["id"] for e in mg.get_state()["examples"] if not e["builtin"])
    chain = _chain(_params(example_id=eid, service_ci="CI00736331"))
    mpr = chain[2]["value"]["data"]
    assert [r["number"] for r in mpr] == ["TEST_RSKT00000041", "TEST_RSKT00000042"]
    assert {r["sb_service"] for r in mpr} == {"CI00736331"}
    assert [r["risk_number"] for r in mpr] == ["R1", "R2"]
    # по сообщению связей на каждый номер МПР, record_id — номер, logical_name — CI сервера
    rel = [m for m in chain if m["step"] == 4]
    assert [m["numbers"] for m in rel] == [["TEST_RSKT00000041"], ["TEST_RSKT00000042"]]
    assert {r["record_id"] for r in rel[1]["value"]["data"]} == {"TEST_RSKT00000042"}
    assert [r["logical_name"] for r in rel[0]["value"]["data"]] == ["CI01100666", "CI01110666", "CI01120666"]
    # сохранённый пример остался как был
    saved = next(e for e in mg.get_state()["examples"] if e["id"] == eid)["message"]["data"]
    assert saved[0]["number"] == "X"


def test_параметры_из_настроек_префикс_номера_и_топики():
    store.update(lambda d: d["settings"].update(number_prefix="TEST_RSKX", mpr_topic="mpr.t", cmdb_topic="cmdb.t"))
    chain = _chain()
    assert chain[2]["value"]["data"][0]["number"] == "TEST_RSKX00000041"
    assert [m["topic"] for m in chain] == ["cmdb.t", "cmdb.t", "mpr.t", "mpr.t"]


def test_связанные_ci_без_повторов_и_проверка_кодов():
    assert mg.clean_cis([" CI1 ", "CI1", "", "CI2"]) == ["CI1", "CI2"]
    with pytest.raises(HTTPException):
        mg.clean_cis(["", " "])
    with pytest.raises(HTTPException):
        mg.clean_cis(["CI 1; DROP"])
    with pytest.raises(HTTPException):
        _chain(_params(ir_ci="ИР"))


def test_по_умолчанию_40_связанных_ci_и_встроенные_примеры():
    s = mg.get_state()
    assert s["settings"]["related_cis"][0] == "CI01100666" and s["settings"]["related_cis"][-1] == "CI01490666"
    assert len(s["settings"]["related_cis"]) == 40
    risks = {e["risk_number"] for e in s["examples"] if e["builtin"]}
    assert risks == {"TEST_RSK_SOWA001", "TEST_RSK_LINUX001"}
    with pytest.raises(HTTPException):
        mg.delete_example("builtin-sowa")


def test_загрузка_примеров_массивом_повторы_и_ошибки():
    ex = {"table_name": "espd13_sbrisktaskm1", "table_schema": "espd_receiver", "data": [{"description": "#Vulns X", "risk_number": "R"}]}
    r = mg.add_examples(mg.ExamplesBody(examples=[ex, ex]))
    assert r["added"] == 1 and r["skipped"] == 1
    assert mg.add_examples(mg.ExamplesBody(examples=ex))["added"] == 0           # одно сообщение без массива — тоже можно
    mine = [e for e in r["examples"] if not e["builtin"]]
    assert mine[0]["name"] == "#Vulns X" and mine[0]["rows"] == 1
    with pytest.raises(HTTPException):
        mg.add_examples(mg.ExamplesBody(examples=[{"table_name": "t", "data": []}]))
    with pytest.raises(HTTPException):
        mg.add_examples(mg.ExamplesBody(examples=["строка"]))
    assert len(mg.delete_example(mine[0]["id"])["examples"]) == 2


class FakeFuture:
    def __init__(self, offset, fail=False):
        self.offset, self.partition, self.fail = offset, 0, fail

    def get(self, timeout=None):
        if self.fail:
            raise RuntimeError("брокер отказал")
        return self


class FakeProducer:
    sent: list = []
    fail_at = 0

    def send(self, topic, value=None, key=None, partition=None):
        FakeProducer.sent.append((topic, json.loads(value), key, partition))
        return FakeFuture(len(FakeProducer.sent), fail=len(FakeProducer.sent) == FakeProducer.fail_at)

    def close(self, timeout=None):
        pass


@pytest.fixture
def producer(monkeypatch):
    from agents.kafka_client import KafkaClient
    from backend.api import incident_gen
    FakeProducer.sent, FakeProducer.fail_at = [], 0
    monkeypatch.setattr(KafkaClient, "_build_producer", staticmethod(lambda cfg: FakeProducer()))
    monkeypatch.setattr(incident_gen, "kafka_cfg", lambda s: {})
    return FakeProducer


def test_отправка_по_порядку_ключ_uuid_партиция_0(producer):
    run = asyncio.run(mg.send(mg.SendBody(params=_params(), name="Проверка")))
    assert [t for t, *_ in producer.sent] == ["REPL.PKAP1173.911_CMDB"] * 2 + ["REPL.PKAP1173.911_MPR"] * 2
    keys = [k.decode() for *_, k, _ in producer.sent]
    assert len(set(keys)) == 4 and all(len(k) == 36 for k in keys)
    assert {p for *_, p in producer.sent} == {0}
    assert [r["offset"] for r in run["results"]] == [1, 2, 3, 4]
    assert run["numbers"][0].startswith("TEST_RSKT") and run["cis"] == 3
    assert mg.history()["history"][0]["name"] == "Проверка"


def test_ошибка_шага_останавливает_цепочку(producer):
    producer.fail_at = 2
    run = asyncio.run(mg.send(mg.SendBody(params=_params())))
    assert len(producer.sent) == 2                       # МПР без связей с ИР не отправляется
    errs = [r.get("error", "") for r in run["results"]]
    assert errs[0] == "" and errs[1].startswith("RuntimeError") and all(e.startswith("не отправлено") for e in errs[2:])


def test_корзина_сохраняет_параметры_и_отправляет_цепочку(producer):
    b = mg.add_basket(mg.BasketBody(name="SOWA на Карточке", icon="bug", params=_params(related_cis=["CI1", "CI1", "CI2"])))
    rec = b["baskets"][0]
    assert rec["params"]["related_cis"] == ["CI1", "CI2"]
    run = asyncio.run(mg.send_basket(b["id"]))
    assert run["name"] == "SOWA на Карточке" and len(producer.sent) == 4
    assert producer.sent[2][1]["data"][0]["sb_service"] == "CI00641491"
    with pytest.raises(HTTPException):
        mg.add_basket(mg.BasketBody(name="x", params=_params(example_id="нет-такого")))
    assert mg.delete_basket(b["id"])["baskets"] == []


def test_мок_продюсер_копит_сообщения_для_просмотра_kafka():
    from backend.mock import kafka as mk
    mk.SENT.clear()
    p = mk.MockProducer()
    meta = p.send("REPL.PKAP1173.911_MPR", value=b'{"a": 1}', key=b"k", partition=0).get()
    assert meta.offset == 0 and "REPL.PKAP1173.911_MPR" in mk.topics()
    assert mk.fetch_recent("REPL.PKAP1173.911_MPR")[0]["value"] == '{"a": 1}'
    mk.SENT.clear()


def test_номер_случайный_если_не_задан():
    data = store.read()
    chain = mg.build_chain(mg.find_example(data, "builtin-rhel"), _params(example_id="builtin-rhel"), data["settings"],
                           rng=random.Random(3))
    assert chain[2]["value"]["data"][0]["number"].startswith("TEST_RSKT")
    assert chain[2]["value"]["data"][0]["risk_number"] == "TEST_RSK_LINUX001"


def test_сценарии_change_и_run_у_примеров():
    ex = {e["id"]: e for e in mg.all_examples(store.read())}
    assert ex["builtin-sowa"]["scenario"] == "change" and ex["builtin-rhel"]["scenario"] == "run"
    msg = {"table_name": "espd13_sbrisktaskm1", "table_schema": "espd_receiver", "data": [{"description": "Run-пример"}]}
    r = mg.add_examples(mg.ExamplesBody(examples=[msg], scenario="run"))
    mine = next(e for e in r["examples"] if not e["builtin"])
    assert mine["scenario"] == "run"
    # перенос своего и встроенного примера в другой сценарий
    r = mg.set_example_scenario(mine["id"], mg.ExampleScenarioBody(scenario="change"))
    assert next(e for e in r["examples"] if e["id"] == mine["id"])["scenario"] == "change"
    r = mg.set_example_scenario("builtin-sowa", mg.ExampleScenarioBody(scenario="run"))
    assert next(e for e in r["examples"] if e["id"] == "builtin-sowa")["scenario"] == "run"
    with pytest.raises(HTTPException):
        mg.set_example_scenario("нет-такого", mg.ExampleScenarioBody(scenario="run"))


def test_старый_пример_без_сценария_считается_change(producer):
    store.update(lambda d: d["examples"].append({"id": "old", "icon": "file", "message": {
        "table_name": "espd13_sbrisktaskm1", "table_schema": "espd_receiver", "data": [{"description": "старый"}]}}))
    assert next(e for e in mg.all_examples(store.read()) if e["id"] == "old")["scenario"] == "change"
    run = asyncio.run(mg.run_chain(_params(example_id="builtin-rhel"), "rhel"))
    assert run["scenario"] == "run"
