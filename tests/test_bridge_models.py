"""Выбор модели моста GigaCode: список из /v1/models моста, выбор сохраняется и применяется ко всем вызовам."""
import json

import httpx
import pytest
from fastapi import HTTPException

from agents import llm_client as lc
from backend.api import system


@pytest.fixture
def bridge(monkeypatch, tmp_path):
    monkeypatch.setattr(lc, "_bridge_model_file", lambda: tmp_path / "llm_bridge.json")
    monkeypatch.setenv("GIGACODE_BRIDGE_KEY", "k")
    monkeypatch.setenv("GIGACODE_BRIDGE_PORT", "8011")
    monkeypatch.delenv("GIGACODE_BRIDGE_MODEL", raising=False)
    seen = {}

    def fake_get(url, headers=None, timeout=None, trust_env=True):
        seen.update(url=url, headers=headers, trust_env=trust_env)
        return httpx.Response(200, json={"object": "list", "data": [
            {"id": "Qwen3.6-35B", "description": "быстрая"}, {"id": "GigaChat-3-Ultra", "description": ""}]})

    monkeypatch.setattr(httpx, "get", fake_get)
    return seen


def test_модель_по_умолчанию_затем_env_затем_выбор(bridge, monkeypatch):
    assert (lc.bridge_config()["model"], lc.bridge_config()["model_source"]) == (lc.BRIDGE_DEFAULT_MODEL, "default")
    monkeypatch.setenv("GIGACODE_BRIDGE_MODEL", "Qwen3.8-Flash-Next")
    assert (lc.bridge_config()["model"], lc.bridge_config()["model_source"]) == ("Qwen3.8-Flash-Next", "env")
    lc.set_bridge_model("GigaChat-3-Ultra")
    cfg = lc.bridge_config()
    assert (cfg["model"], cfg["model_source"], cfg["env_model"]) == ("GigaChat-3-Ultra", "ui", "Qwen3.8-Flash-Next")
    lc.set_bridge_model("")
    assert lc.bridge_config()["model_source"] == "env"


def test_список_моделей_берётся_у_моста(bridge):
    out = system.bridge_models()
    assert [m["id"] for m in out["models"]] == ["Qwen3.6-35B", "GigaChat-3-Ultra"]
    assert bridge["url"] == "http://127.0.0.1:8011/v1/models"
    assert bridge["headers"]["Authorization"] == "Bearer k" and bridge["trust_env"] is False


def test_выбор_сохраняется_и_уходит_в_запрос(bridge, tmp_path):
    assert system.set_bridge_model(system.BridgeModelBody(model="GigaChat-3-Ultra"))["model_source"] == "ui"
    assert json.loads((tmp_path / "llm_bridge.json").read_text())["model"] == "GigaChat-3-Ultra"
    client = lc.LLMClient(lc.BRIDGE_ID)
    assert client.model == "GigaChat-3-Ultra"


def test_неизвестную_модель_не_сохраняем(bridge, tmp_path):
    with pytest.raises(HTTPException) as e:
        system.set_bridge_model(system.BridgeModelBody(model="Опечатка-1"))
    assert e.value.status_code == 400 and "Qwen3.6-35B" in e.value.detail
    assert not (tmp_path / "llm_bridge.json").exists()


def test_мост_не_отвечает_понятная_ошибка(bridge, monkeypatch):
    def down(*a, **k):
        raise httpx.ConnectError("refused")
    monkeypatch.setattr(httpx, "get", down)
    with pytest.raises(HTTPException) as e:
        system.bridge_models()
    assert e.value.status_code == 502 and "restart.sh" in e.value.detail
