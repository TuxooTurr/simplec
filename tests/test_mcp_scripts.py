"""Папка «MCP-серверы»: скрипт на сервер, ветка на инструмент, поля — аргументы; код веток реально исполняется
с подменённым KafkaProducer — проверяем, какой tools/call уходит в mcp-in."""
import json
import re
import sys
import types

import pytest

from agents import mcp_scripts
from agents.mcp_catalog import CATALOG_VERSION, SERVERS
from backend.api import alerts
from db import alerts_store as store_mod
from db.alerts_store import AlertsStore


def apply_params(source: str, params: list[dict], values: dict[str, str]) -> str:
    """Как applyParams во фронтенде: образец → значение за один проход, длинные образцы первыми."""
    pairs = {p["placeholder"]: values[p["id"]] for p in params if p["placeholder"] and values.get(p["id"], "") != ""}
    if not pairs:
        return source
    keys = sorted(pairs, key=len, reverse=True)
    return re.sub("|".join(re.escape(k) for k in keys), lambda m: pairs[m.group(0)], source)


class FakeProducer:
    sent: list[dict] = []

    def __init__(self, **kw):
        self.config = kw

    def send(self, topic, value=None, key=None, headers=None):
        FakeProducer.sent.append({"topic": topic, "value": json.loads(value), "key": key.decode(), "headers": dict(headers)})
        meta = types.SimpleNamespace(topic=topic, partition=0, offset=len(FakeProducer.sent))
        return types.SimpleNamespace(get=lambda timeout=None: meta)

    def flush(self, timeout=None):
        pass


@pytest.fixture
def kafka(monkeypatch, tmp_path):
    monkeypatch.setitem(sys.modules, "kafka", types.SimpleNamespace(KafkaProducer=FakeProducer))
    monkeypatch.chdir(tmp_path)            # журнал mcp_*_log.json пишется в текущую папку
    FakeProducer.sent = []
    return FakeProducer


def run_branch(script: dict, branch: str, values: dict[str, str]) -> str:
    """Выполнить общие init-блоки и блок ветки, как ядро Shark; вернуть напечатанное."""
    params = script["branch_params"][branch]
    ns: dict = {}
    out: list[str] = []
    ns["print"] = lambda *a, **k: out.append(" ".join(str(x) for x in a))
    for cell in alerts.run_cells(script["notebook"], branch):
        if cell["source"].startswith("%pip"):
            continue
        exec(compile(apply_params(cell["source"], params, values), cell["id"], "exec"), ns)
    return "\n".join(out)


def required_values(script: dict, branch: str) -> dict[str, str]:
    """Заполнить обязательные поля примерами из каталога (образец без скобок ‹ ›)."""
    vals = {}
    for p in script["branch_params"][branch]:
        if p["optional"]:
            continue
        ex = p["placeholder"].strip("‹›")
        vals[p["id"]] = ex.split(" · ")[0] if p["code_key"] != "RECIPIENT_AGENT" else "sber.support_platform.mcp_change_request"
    return vals


def test_скрипт_на_каждый_сервер_ветка_на_каждый_инструмент():
    scripts = mcp_scripts.build_all()
    assert len(scripts) == len(SERVERS) == 18
    assert len({s["id"] for s in scripts}) == 18
    for server, s in zip(SERVERS, scripts):
        assert s["folder_id"] == mcp_scripts.FOLDER_ID
        assert [b["id"] for b in s["branches"]] == [mcp_scripts.TOOLS_LIST] + [t["name"] for t in server["tools"]]
        assert alerts.branch_problems(s["branches"], s["notebook"]) == []
        assert set(s["branch_params"]) == {b["id"] for b in s["branches"]}
    assert sum(len(x["tools"]) for x in SERVERS) == 43


def test_образцы_полей_уникальны_и_не_встречаются_в_общем_коде():
    for s in mcp_scripts.build_all():
        common = "\n".join(c["source"] for c in s["notebook"] if not c.get("lane"))
        for branch, params in s["branch_params"].items():
            marks = [p["placeholder"] for p in params]
            assert len(marks) == len(set(marks)), (s["id"], branch)
            for p in params:
                assert p["placeholder"].startswith("‹") and p["placeholder"].endswith("›")
                if p["code_key"] != "RECIPIENT_AGENT":
                    assert p["placeholder"] not in common, (s["id"], p["placeholder"])
            lane = next((c["source"] for c in s["notebook"] if c.get("lane") == branch), "")
            for p in params:
                if p["code_key"] != "RECIPIENT_AGENT":
                    assert p["placeholder"] in lane, (s["id"], branch, p["code_key"])


def test_каждая_ветка_с_примерами_отправляет_tools_call_с_нужными_аргументами(kafka):
    for server, s in zip(SERVERS, mcp_scripts.build_all()):
        for tool in server["tools"]:
            kafka.sent = []
            out = run_branch(s, tool["name"], required_values(s, tool["name"]))
            assert len(kafka.sent) == 1, (s["id"], tool["name"], out)
            msg = kafka.sent[0]
            body = msg["value"]
            assert msg["topic"] == "mcp-in"
            assert body["method"] == "tools/call" and body["params"]["name"] == tool["name"]
            assert body["id"] == msg["key"] == msg["headers"]["ContexId"].decode()
            args = body["params"]["arguments"]
            for p in tool["params"]:
                top = p["name"].split(".")[0]
                if p["req"] or p["kind"] in ("uuid", "uuid7"):
                    assert top in args, (s["id"], tool["name"], p["name"])
                elif "." not in p["name"]:
                    assert p["name"] not in args, (s["id"], tool["name"], p["name"])   # пустое необязательное не уходит
            assert f"Ответ в mcp-out по id: {body['id']}" in out


def test_типы_значений_приводятся_по_схеме(kafka):
    s = next(x for x in mcp_scripts.build_all() if x["id"] == "mcp-linked_objects")
    params = {p["code_key"]: p["id"] for p in s["branch_params"]["getLinkedObjects"]}
    run_branch(s, "getLinkedObjects", {params["objectId"]: "INC1", params["sourceType"]: "SM_INCIDENT",
                                       params["linkTypes"]: "CAUSE_EFFECT, MASTER_DOUBLE", params["pageSize"]: "20"})
    args = kafka.sent[0]["value"]["params"]["arguments"]
    assert args == {"objectId": "INC1", "sourceType": "SM_INCIDENT", "linkTypes": ["CAUSE_EFFECT", "MASTER_DOUBLE"], "pageSize": 20}


def test_время_в_мс_и_вложенные_атрибуты(kafka):
    s = next(x for x in mcp_scripts.build_all() if x["id"] == "mcp-system_monitoring")
    run_branch(s, "getDeviationsByConfigElement", required_values(s, "getDeviationsByConfigElement"))
    args = kafka.sent[0]["value"]["params"]["arguments"]
    assert 0 < args["dateTo"] - args["dateFrom"] <= 3 * 3600 * 1000 + 1000

    kafka.sent = []
    znI = next(x for x in mcp_scripts.build_all() if x["id"] == "mcp-change_request")
    run_branch(znI, "registerChangeRequest", required_values(znI, "registerChangeRequest"))
    msg = kafka.sent[0]
    args = msg["value"]["params"]["arguments"]
    assert args["attributes"]["service"] == "CI00149215" and args["attributes"]["tplID"] == "10000811"
    assert re.fullmatch(r"[0-9a-f-]{36}", args["generation_id"]) and args["generation_id"][14] == "7"
    assert isinstance(args["tables"], dict)
    assert msg["headers"]["RecipientAgentName"] == b"sber.support_platform.mcp_change_request"


def test_ошибка_поля_не_отправляет_запрос(kafka):
    s = next(x for x in mcp_scripts.build_all() if x["id"] == "mcp-conference")
    vals = required_values(s, "getTcsTemplateByIncidentDescription")
    uid = next(p["id"] for p in s["branch_params"]["getTcsTemplateByIncidentDescription"] if p["code_key"] == "userId")
    vals[uid] = "не число"
    out = run_branch(s, "getTcsTemplateByIncidentDescription", vals)
    assert kafka.sent == [] and "userId: ожидалось целое число" in out


def test_arguments_целиком_заменяют_поля(kafka):
    s = next(x for x in mcp_scripts.build_all() if x["id"] == "mcp-zno_details")
    vals = required_values(s, "getZnoDetails")
    arg_id = next(p["id"] for p in s["branch_params"]["getZnoDetails"] if p["code_key"] == "arguments")
    vals[arg_id] = '{"znoNumber": ["SR1", "SR1"]}'          # дубли — негативная проверка схемы на стороне MCP
    run_branch(s, "getZnoDetails", vals)
    assert kafka.sent[0]["value"]["params"]["arguments"] == {"znoNumber": ["SR1", "SR1"]}


def test_tools_list_в_каждом_скрипте(kafka):
    for s in mcp_scripts.build_all():
        kafka.sent = []
        run_branch(s, mcp_scripts.TOOLS_LIST, required_values(s, mcp_scripts.TOOLS_LIST))
        assert kafka.sent[0]["value"]["method"] == "tools/list"


def test_установка_один_раз_на_версию_каталога(tmp_path, monkeypatch):
    monkeypatch.setattr(store_mod, "_SCRIPTS_FILE", tmp_path / "alert_scripts.json")
    monkeypatch.setattr(store_mod, "_FOLDERS_FILE", tmp_path / "alert_folders.json")
    monkeypatch.setattr(mcp_scripts, "_marker_file", lambda: tmp_path / "mcp_scripts_seeded.json")
    AlertsStore.save_scripts([{"id": "own", "name": "Свой", "folder_id": None}])

    assert mcp_scripts.seed() is True
    assert {"id": mcp_scripts.FOLDER_ID, "name": mcp_scripts.FOLDER_NAME} in AlertsStore.get_folders()
    assert len([s for s in AlertsStore.get_scripts() if s.get("folder_id") == mcp_scripts.FOLDER_ID]) == 18
    assert AlertsStore.get_script("own")["name"] == "Свой"

    AlertsStore.delete_folder(mcp_scripts.FOLDER_ID)       # удалили — до новой версии каталога не возвращается
    assert mcp_scripts.seed() is False
    assert json.loads((tmp_path / "mcp_scripts_seeded.json").read_text())["version"] == CATALOG_VERSION


def test_поле_optional_принимается_моделью_алерта():
    p = alerts.DynamicParam(id="p", label="x", placeholder="‹x›", optional=True)
    assert p.optional is True
    assert alerts.DynamicParam(id="p", label="x").optional is False
