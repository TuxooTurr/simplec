"""Папки принятого набора ТМ правятся человеком до XML и Zephyr; своё название фичи при выборе из «Данных» (04.12.2026)."""

import uuid
import xml.etree.ElementTree as ET

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import backend.api.tm_gen as T
from agents import tm_pipeline as tm
from backend.api.auth import require_user
from db.requirements_store import RequirementsStore

PLACE = ["РМС", "Дашборд", "Инциденты"]


def _case(name, scenario="Открыть карточку", kind="Позитивные сценарии"):
    return {"name": name, "priority": "Normal", "case_type": "positive", "scenario": scenario, "scenario_type": kind,
            "folder": "/".join([*PLACE, scenario, kind]), "plan_id": name,
            "steps": [{"action": "Открыть", "test_data": "", "ui": "Открыто", "api": "", "db": ""}]}


# ── Чистая логика ────────────────────────────────────────────────────────────

def test_переименование_папки_фичи_меняет_пути_кейсов_и_место():
    cases = [_case("A"), _case("B", "Отфильтровать", "Негативные сценарии")]
    out, extra, place = tm.apply_folder_op(cases, [], PLACE, {"op": "rename", "path": "РМС/Дашборд/Инциденты", "name": " Мои  инциденты "})
    assert place == ["РМС", "Дашборд", "Мои инциденты"]
    assert [c["folder"] for c in out] == ["РМС/Дашборд/Мои инциденты/Открыть карточку/Позитивные сценарии",
                                          "РМС/Дашборд/Мои инциденты/Отфильтровать/Негативные сценарии"]
    assert cases[0]["folder"].startswith("РМС/Дашборд/Инциденты/")  # исходные данные не мутируются
    assert extra == []


def test_переименование_папки_сценария_не_трогает_соседей():
    cases = [_case("A"), _case("B", "Отфильтровать")]
    out, _, place = tm.apply_folder_op(cases, [], PLACE, {"op": "rename", "path": "РМС/Дашборд/Инциденты/Открыть карточку", "name": "Открыть детальную карточку"})
    assert out[0]["folder"] == "РМС/Дашборд/Инциденты/Открыть детальную карточку/Позитивные сценарии"
    assert out[1]["folder"] == cases[1]["folder"]
    assert place == PLACE


def test_создать_папку_и_перенести_в_неё_кейс():
    cases = [_case("A"), _case("B")]
    cases, extra, place = tm.apply_folder_op(cases, [], PLACE, {"op": "create", "parent": "РМС/Дашборд/Инциденты", "name": "Новые/проверки"})
    assert extra == ["РМС/Дашборд/Инциденты/Новые-проверки"]  # «/» в имени не плодит уровни
    cases, extra, _ = tm.apply_folder_op(cases, extra, place, {"op": "move", "to": "РМС/Дашборд/Инциденты/Новые-проверки", "cases": [1]})
    assert cases[1]["folder"] == "РМС/Дашборд/Инциденты/Новые-проверки"
    assert cases[0]["folder"].endswith("Открыть карточку/Позитивные сценарии")


def test_опустевшая_папка_остаётся_а_удаление_поднимает_содержимое_выше():
    cases = [_case("A"), _case("B", "Отфильтровать")]
    src = "РМС/Дашборд/Инциденты/Отфильтровать"
    cases, extra, _ = tm.apply_folder_op(cases, [], PLACE, {"op": "move", "to": "РМС/Дашборд/Инциденты/Открыть карточку/Позитивные сценарии", "cases": [1]})
    assert src in tm.folder_tree(cases, extra)  # видна пустой, а не пропала молча
    cases, extra, _ = tm.apply_folder_op(cases, extra, PLACE, {"op": "delete", "path": src})
    assert not any(p.startswith(src) for p in tm.folder_tree(cases, extra))
    # Папка с кейсами: удаляется только папка, кейсы и вложенные папки — на уровень выше.
    cases, extra, _ = tm.apply_folder_op(cases, extra, PLACE, {"op": "delete", "path": "РМС/Дашборд/Инциденты/Открыть карточку"})
    assert [c["folder"] for c in cases] == ["РМС/Дашборд/Инциденты/Позитивные сценарии"] * 2
    assert len(cases) == 2


@pytest.mark.parametrize("op, err", [
    ({"op": "create", "parent": "РМС/Дашборд/Инциденты", "name": "Открыть карточку"}, "уже есть"),
    ({"op": "create", "parent": "Нет такой", "name": "X"}, "нет в наборе"),
    ({"op": "rename", "path": "РМС/Дашборд/Инциденты/Открыть карточку", "name": "   "}, "пустым"),
    ({"op": "move", "to": "Нет/такой", "cases": [0]}, "Выберите папку"),
    ({"op": "move", "to": "РМС", "cases": [7]}, "Не выбраны"),
])
def test_ошибочные_операции_отклоняются(op, err):
    with pytest.raises(tm.FolderError, match=err):
        tm.apply_folder_op([_case("A")], [], PLACE, op)


def test_xml_содержит_пустые_папки_с_родителями():
    from agents.layered_generator import LayeredGenerator
    from backend.api.generation import _dict_to_tc
    xml = LayeredGenerator(None).cases_to_xml([_dict_to_tc(_case("A"))], folder="Новая ТМ",
                                              extra_folders=["РМС/Дашборд/Инциденты/Новые/Пустая"])
    paths = [f.attrib["fullPath"] for f in ET.fromstring(xml).findall("./folders/folder")]
    assert "Новая ТМ/РМС/Дашборд/Инциденты/Новые" in paths and "Новая ТМ/РМС/Дашборд/Инциденты/Новые/Пустая" in paths
    assert len(paths) == len(set(paths))


# ── API ──────────────────────────────────────────────────────────────────────

class _Store:
    data: dict = {}

    @classmethod
    def create_session(cls, d):
        s = {**d, "id": uuid.uuid4().hex[:8]}
        cls.data[s["id"]] = s
        return s

    @classmethod
    def get_session(cls, sid):
        return cls.data.get(sid)

    @classmethod
    def update_session(cls, sid, **f):
        cls.data[sid].update(f)
        return cls.data[sid]


@pytest.fixture
def client(monkeypatch):
    _Store.data = {}
    monkeypatch.setattr(T, "_store", lambda: _Store)
    monkeypatch.setattr(T, "_launch", lambda sid, fn: None)
    app = FastAPI()
    app.include_router(T.router)
    app.dependency_overrides[require_user] = lambda: {"login": "t"}
    return TestClient(app)


def _done(**extra):
    return _Store.create_session({"kind": "tm", "status": "done", "feature": "Инциденты", "place": list(PLACE),
                                  "plan": {"place": list(PLACE), "scenarios": []}, "cases": [_case("A"), _case("B")], **extra})


def test_правка_папок_доходит_до_xml(client):
    s = _done()
    r = client.post(f"/api/tm/sessions/{s['id']}/folders", json={"op": "rename", "path": "РМС/Дашборд/Инциденты", "name": "Мои инциденты"})
    assert r.status_code == 200 and r.json()["place"] == ["РМС", "Дашборд", "Мои инциденты"]
    assert r.json()["plan"]["place"] == ["РМС", "Дашборд", "Мои инциденты"]
    client.post(f"/api/tm/sessions/{s['id']}/folders", json={"op": "create", "parent": "РМС/Дашборд/Мои инциденты", "name": "Пустая"})
    xml = client.post("/api/tm/xml", json={"ids": [s["id"]]}).json()["xml"]
    root = ET.fromstring(xml)
    assert {tc.findtext("folder") for tc in root.findall("./testCases/testCase")} == {"Новая ТМ/РМС/Дашборд/Мои инциденты/Открыть карточку/Позитивные сценарии"}
    assert "Новая ТМ/РМС/Дашборд/Мои инциденты/Пустая" in [f.attrib["fullPath"] for f in root.findall("./folders/folder")]


def test_папки_правятся_только_у_принятого_набора(client):
    s = _done(status="review_ready")
    r = client.post(f"/api/tm/sessions/{s['id']}/folders", json={"op": "create", "parent": "", "name": "X"})
    assert r.status_code == 409
    s = _done()
    r = client.post(f"/api/tm/sessions/{s['id']}/folders", json={"op": "delete", "path": "РМС"})
    assert r.status_code == 422 and "папка фичи" in r.json()["detail"]


def test_своё_название_фичи_при_выборе_документа_из_данных(client, monkeypatch):
    folders = [{"id": "b", "name": "РМС", "parent_id": ""}, {"id": "r", "name": "Дашборд", "parent_id": "b"},
               {"id": "f", "name": "Инциденты на моих услугах", "parent_id": "r"}]
    monkeypatch.setattr(RequirementsStore, "list_folders", staticmethod(lambda: folders))
    monkeypatch.setattr(RequirementsStore, "get_requirement", staticmethod(lambda i: {"id": i, "folder_id": "f", "text": "Требование"}))
    body = {"requirement": "Требование", "feature": "Мои инциденты", "provider": "gigacode", "source": "data", "document_ids": ["d1"]}
    s = client.post("/api/tm/sessions", json=body).json()
    assert s["feature"] == "Мои инциденты"                       # раньше затиралось именем папки «Данных»
    assert s["place"] == ["РМС", "Дашборд", "Мои инциденты"]     # блок и раздел — из дерева, фича — своя
    # Название совпадает с папкой — место ровно как в «Данных».
    s = client.post("/api/tm/sessions", json={**body, "feature": "Инциденты на моих услугах"}).json()
    assert s["place"] == ["РМС", "Дашборд", "Инциденты на моих услугах"]


def test_исправленный_кейс_остаётся_в_папке_человека(client, monkeypatch):
    import asyncio
    s = _done(status="fixing", folders_edited=True, provider="x", requirement="r", answers={},
              review={"remarks": [{"id": "1", "case": "A", "status": "picked"}]})
    s["cases"][0]["folder"] = "РМС/Своя папка"
    monkeypatch.setattr(T, "_llm", lambda p: None)
    monkeypatch.setattr(tm, "fix", lambda *a: {**_case("A"), "name": "A"})
    asyncio.run(T._do_fix(s["id"]))
    assert _Store.data[s["id"]]["cases"][0]["folder"] == "РМС/Своя папка"
