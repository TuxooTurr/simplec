"""Дерево папок требований («Данные»): стартовое дерево, создание, перенос с требованиями, защита от потери."""

import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import backend.api.requirements as RQ
from db import requirements_store as store_mod


@pytest.fixture
def client(tmp_path, monkeypatch):
    default = tmp_path / "default.json"
    default.write_text(json.dumps(["/Блок", "/Блок/Раздел", "/Блок/Раздел/Фича"], ensure_ascii=False), encoding="utf-8")
    monkeypatch.setattr(store_mod, "_FILE", tmp_path / "requirements.json")
    monkeypatch.setattr(store_mod, "_FOLDERS_FILE", tmp_path / "requirement_folders.json")
    monkeypatch.setattr(store_mod, "_FOLDERS_DEFAULT", default)
    app = FastAPI()
    app.include_router(RQ.router)
    return TestClient(app)


def paths(client) -> list[str]:
    out: list[str] = []
    def walk(nodes):
        for n in nodes:
            out.append(f"{n['path']}={n['count']}")
            walk(n["children"])
    walk(client.get("/api/requirements/tree").json()["folders"])
    return out


def add(client, folder: str) -> str:
    return client.post("/api/requirements", json={"name": "Т", "text": "текст", "folder": folder}).json()["id"]


def test_стартовое_дерево_пока_нет_рабочей_копии(client):
    assert paths(client) == ["/Блок=0", "/Блок/Раздел=0", "/Блок/Раздел/Фича=0"]
    assert not store_mod._FOLDERS_FILE.exists()


def test_новая_папка_создаёт_родителей(client):
    assert client.post("/api/requirements/folders", json={"path": " Новый / Раздел 2 /"}).json() == {"path": "/Новый/Раздел 2"}
    assert {"/Новый=0", "/Новый/Раздел 2=0"} <= set(paths(client))


def test_счётчик_требований_по_дереву(client):
    add(client, "/Блок/Раздел/Фича")
    add(client, "/Блок/Раздел/Фича")
    add(client, "")
    tree = client.get("/api/requirements/tree").json()
    assert tree["total"] == 3
    assert paths(client) == ["/Блок=2", "/Блок/Раздел=2", "/Блок/Раздел/Фича=2"]


def test_переименование_переносит_подпапки_и_требования(client):
    rid = add(client, "/Блок/Раздел/Фича")
    r = client.post("/api/requirements/folders/move", json={"source": "/Блок/Раздел", "target": "/Блок/Сценарии"})
    assert r.status_code == 200
    assert paths(client) == ["/Блок=1", "/Блок/Сценарии=1", "/Блок/Сценарии/Фича=1"]
    assert [i["folder"] for i in client.get("/api/requirements").json() if i["id"] == rid] == ["/Блок/Сценарии/Фича"]


def test_нельзя_перенести_в_саму_себя_и_на_занятое_имя(client):
    assert client.post("/api/requirements/folders/move", json={"source": "/Блок", "target": "/Блок/Раздел/Блок"}).status_code == 400
    assert client.post("/api/requirements/folders/move", json={"source": "/Блок/Раздел/Фича", "target": "/Блок/Раздел"}).status_code == 400
    assert client.post("/api/requirements/folders/move", json={"source": "/Нет", "target": "/Есть"}).status_code == 404


def test_папку_с_требованиями_не_удалить(client):
    rid = add(client, "/Блок/Раздел/Фича")
    r = client.delete("/api/requirements/folders", params={"path": "/Блок"})
    assert r.status_code == 400 and "требования (1)" in r.json()["detail"]
    client.post("/api/requirements/move", json={"ids": [rid], "folder": ""})
    assert client.delete("/api/requirements/folders", params={"path": "/Блок/Раздел"}).status_code == 200
    assert paths(client) == ["/Блок=0"]


def test_перенос_требований_только_в_существующую_папку(client):
    rid = add(client, "")
    assert client.post("/api/requirements/move", json={"ids": [rid], "folder": "/Нет"}).status_code == 404
    assert client.post("/api/requirements/move", json={"ids": [rid], "folder": "/Блок/Раздел/Фича"}).json() == {"moved": 1}
