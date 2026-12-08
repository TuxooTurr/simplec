"""Справочник «КЭ — сервисы» генерации ТМ: свои строки, слияние с файлом правил в промте, API."""

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from agents import tm_pipeline as tm
from db import ke_services_store as store


@pytest.fixture(autouse=True)
def ke_file(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "FILE", tmp_path / "ke_services.json")
    return store.FILE


def test_normalize_requires_code_and_services():
    with pytest.raises(ValueError, match="кодом"):
        store.normalize("Чат", ["chat-web-gate"])
    with pytest.raises(ValueError, match="хотя бы один"):
        store.normalize("Чат [CI04510531]", "")
    with pytest.raises(ValueError, match="не похоже"):
        store.normalize("Чат [CI04510531]", ["Чат сервис"])
    row = store.normalize("  Новый  КЭ CI00000123 ", "a-svc, b-svc;a-svc  C-Svc")
    assert row == {"title": "Новый КЭ [CI00000123]", "services": ["a-svc", "b-svc", "c-svc"]}


def test_upsert_replaces_same_code_and_remove(ke_file):
    store.upsert("Мой КЭ [CI00000001]", ["one-svc"])
    store.upsert("Мой КЭ переименован [ci00000001]", ["two-svc"])
    assert store.load() == [{"title": "Мой КЭ переименован [CI00000001]", "services": ["two-svc"]}]
    assert store.remove("CI00000001") == []
    assert ke_file.exists()


def test_ke_table_merges_over_file():
    base = tm.ke_table()
    assert "chat-web-gate" in base and "Добавлено в справочник Shark" not in base
    # Тот же КЭ, что в файле, — заменяет строку; новый — дописывается.
    store.upsert("Чат [CI04510531]", ["chat-web-gate", "chat-new-service"])
    store.upsert("Новый КЭ [CI00000777]", ["brand-new-service"])
    merged = tm.ke_table()
    assert merged.count("Чат [CI04510531]") == 1
    assert "chat-new-service" in merged and "chat-message-service" not in merged
    assert "Добавлено в справочник Shark:" in merged and "- **Новый КЭ [CI00000777]**: brand-new-service" in merged
    index = tm.service_index(merged)
    assert index["brand-new-service"] == "Новый КЭ [CI00000777]"
    assert index["chat-new-service"] == "Чат [CI04510531]"


def test_ke_table_survives_broken_store(ke_file):
    ke_file.write_text("{not json", "utf-8")
    assert tm.ke_table() == tm._read("ke-services.md")


def test_api_list_add_delete(monkeypatch):
    from backend.api import ke_services, tm_gen
    from backend.api.auth import require_user
    monkeypatch.setattr(tm_gen, "_service_catalog", lambda: "| Чат (CI04510531) | chat-web-gate |\n| Другое (CI09) | other-svc |")
    app = FastAPI()
    app.include_router(ke_services.router)
    app.dependency_overrides[require_user] = lambda: {"login": "qa"}
    with TestClient(app) as client:
        view = client.get("/api/tm/ke-services").json()
        assert view["confluence"] is True
        sources = {r["source"] for r in view["rows"]}
        assert sources == {"file", "confluence"}
        assert len([r for r in view["rows"] if r["source"] == "file"]) == len(tm.ke_file_rows()) > 30

        bad = client.post("/api/tm/ke-services", json={"title": "Без кода", "services": ["x-svc"]})
        assert bad.status_code == 422 and "кодом" in bad.json()["detail"]

        view = client.post("/api/tm/ke-services", json={"title": "Чат [CI04510531]", "services": ["chat-x-svc"]}).json()
        chat = [r for r in view["rows"] if r["title"] == "Чат [CI04510531]"]
        assert {(r["source"], r["replaced"]) for r in chat} >= {("file", True), ("shark", False)}

        view = client.delete("/api/tm/ke-services/CI04510531").json()
        assert not [r for r in view["rows"] if r["source"] == "shark"]
        assert all(not r["replaced"] for r in view["rows"])
