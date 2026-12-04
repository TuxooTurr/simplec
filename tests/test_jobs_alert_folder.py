"""SQL Jobs в папках алертов: джоб хранит alert_folder_id, старые джобы без поля читаются как «Без папки»."""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import backend.api.jobs as J
from db import jobs_store as jobs_mod
from db.jobs_store import JobsStore


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs_mod, "_JOBS_FILE", tmp_path / "jobs.json")
    monkeypatch.setattr(J.TestDataConnectionsStore, "get_connection", staticmethod(lambda cid: {"id": cid} if cid == "db1" else None))
    app = FastAPI()
    app.include_router(J.router)
    return TestClient(app)


def test_джоб_сохраняется_с_папкой_алертов_и_без_флага_мониторинга(client):
    r = client.post("/api/jobs", json={"name": "Отчёт", "connection_id": "db1", "update_sql": "UPDATE t SET a = 1",
                                       "alert_folder_id": "fld-1"})
    assert r.status_code == 200
    job = r.json()
    assert job["alert_folder_id"] == "fld-1"
    assert job["visible_to_monitoring"] is False
    assert JobsStore.get_job(job["id"])["alert_folder_id"] == "fld-1"


def test_старый_джоб_без_поля_читается_и_пересохраняется(client):
    JobsStore._save_jobs([{"id": "old", "name": "Старый", "connection_id": "db1", "update_sql": "UPDATE t SET a = 1",
                           "folder_id": None, "visible_to_monitoring": True, "created_at": "t"}])
    assert "alert_folder_id" not in client.get("/api/jobs").json()[0]
    r = client.post("/api/jobs", json={**client.get("/api/jobs").json()[0], "alert_folder_id": "fld-2"})
    assert r.status_code == 200
    saved = JobsStore.get_job("old")
    assert saved["alert_folder_id"] == "fld-2" and saved["visible_to_monitoring"] is True


def test_неизвестная_бд_не_принимается(client):
    r = client.post("/api/jobs", json={"name": "X", "connection_id": "nope", "update_sql": "UPDATE t SET a = 1"})
    assert r.status_code == 400
