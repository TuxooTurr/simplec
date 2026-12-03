"""Qwen3.6 (thinking) через OpenAI-совместимый провайдер: температура остаётся, лимит ответа снимается."""
import json
import pytest
from agents import llm_client as lc


@pytest.fixture(autouse=True)
def _all_providers(monkeypatch):
    """Код прежних провайдеров сохранён (LLM_ONLY_BRIDGE = False возвращает его) — проверяем его в этом режиме."""
    monkeypatch.setattr(lc, "LLM_ONLY_BRIDGE", False)


class _Resp:
    def raise_for_status(self): pass
    def json(self):
        return {"model": "Qwen3.6-35B", "choices": [{"message": {"content": "{\"ok\": true}"},
                                                     "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 500, "total_tokens": 510}}


@pytest.fixture
def provider(monkeypatch):
    def make(model):
        monkeypatch.setenv("CUSTOM_LLM_PROVIDERS", json.dumps([{
            "id": "custom_gigacode", "name": "GigaCode", "base_url": "http://127.0.0.1:8001/v1",
            "model": model, "auth_type": "api_key", "api_key": "bridge"}]))
        monkeypatch.delenv("GIGACHAT_ONLY", raising=False)
        client = lc.LLMClient("custom_gigacode")
        sent = []
        client.client.post = lambda url, json, headers: (sent.append((url, json, headers)) or _Resp())
        return client, sent
    return make


def test_qwen36_сохраняет_temperature_и_снимает_лимит(provider):
    client, sent = provider("Qwen3.6-35B")
    r = client.chat([lc.Message(role="user", content="ping")], temperature=0.2, max_tokens=2000)
    url, payload, headers = sent[0]
    assert url == "http://127.0.0.1:8001/v1/chat/completions"
    assert payload["temperature"] == 0.2 and "max_tokens" not in payload
    assert headers["Authorization"] == "Bearer bridge"
    assert r.content == "{\"ok\": true}"


def test_qwen36_через_model_override(provider):
    client, sent = provider("deepseek-chat")
    client.chat([lc.Message(role="user", content="ping")], temperature=0.2, max_tokens=2000,
                model="Qwen3.6-35B")
    assert sent[0][1]["temperature"] == 0.2 and "max_tokens" not in sent[0][1]


def test_не_reasoning_модели_получают_temperature_и_лимит(provider):
    client, sent = provider("deepseek-chat")
    client.chat([lc.Message(role="user", content="ping")], temperature=0.2, max_tokens=5)
    assert sent[0][1]["temperature"] == 0.2 and sent[0][1]["max_tokens"] == 5
