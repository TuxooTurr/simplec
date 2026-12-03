"""С 04.12.2026 провайдер один — мост GigaCode: адрес и ключ из окружения (shark-corp.env), остальные id уходят в мост."""
import pytest

from agents import llm_client as lc


@pytest.fixture
def bridge_env(monkeypatch):
    monkeypatch.setattr(lc, "LLM_ONLY_BRIDGE", True)
    monkeypatch.setenv("GIGACODE_BRIDGE_KEY", "k")
    monkeypatch.setenv("GIGACODE_BRIDGE_PORT", "8011")
    monkeypatch.delenv("GIGACODE_BRIDGE_MODEL", raising=False)
    monkeypatch.setenv("CUSTOM_LLM_PROVIDERS", '[{"id": "custom_openai", "name": "OpenAI", "base_url": "https://x", '
                                               '"model": "m", "api_key": "s"}]')


def test_в_списке_только_мост(bridge_env):
    assert [p["id"] for p in lc.LLMClient.get_available_providers()] == ["gigacode"]
    assert lc.LLMClient.get_available_providers()[0]["status"] == "ready"


def test_мост_берёт_адрес_ключ_и_модель_из_окружения(bridge_env, monkeypatch):
    c = lc.LLMClient("gigacode")
    assert (c.base_url, c.api_key, c.model) == ("http://127.0.0.1:8011/v1", "k", lc.BRIDGE_DEFAULT_MODEL)
    monkeypatch.setenv("GIGACODE_BRIDGE_MODEL", "GigaChat-3-Ultra")
    assert lc.LLMClient().model == "GigaChat-3-Ultra"


@pytest.mark.parametrize("old", ["gigachat", "gigachat_pers", "custom_openai", ""])
def test_прежние_провайдеры_уходят_в_мост(bridge_env, old):
    c = lc.LLMClient(old)
    assert c.provider == "gigacode" and c.base_url.startswith("http://127.0.0.1:8011")


def test_без_ключа_мост_красный_и_подсказка(bridge_env, monkeypatch):
    monkeypatch.delenv("GIGACODE_BRIDGE_KEY")
    assert lc.LLMClient.get_available_providers()[0]["status"] == "no_key"
    hc = lc.LLMClient.health_check("gigachat")
    assert hc["status"] == "red" and "GIGACODE_BRIDGE_KEY" in hc["message"]


def test_конфиг_системы_не_отдаёт_ключ(bridge_env):
    from backend.api.system import get_config
    cfg = get_config()
    assert cfg["only_bridge"] and cfg["bridge"]["configured"] and "api_key" not in cfg["bridge"]
