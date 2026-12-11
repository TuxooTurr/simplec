"""Рекордер «Проверки UI»: события страницы → шаги сценария v1."""
import anyio

from agents import ui_check_recorder as R
from agents.ui_check_mcp import DevtoolsSession, ToolResult
from agents.ui_check_scenario import Scenario

BTN = {"by": "text", "value": "Найти", "role": "button"}
FIELD = {"by": "text", "value": "Номер инцидента", "role": "textbox"}


def test_события_в_шаги():
    steps = R.events_to_steps([
        {"t": "fill", "target": FIELD, "value": "1"},
        {"t": "fill", "target": FIELD, "value": "123"},          # то же поле подряд — один шаг
        {"t": "key", "key": "Enter"}, {"t": "key", "key": "Enter"},
        {"t": "click", "target": BTN},
        {"t": "click", "target": {"by": "text", "value": "  "}},  # без имени — пропуск
        {"t": "fill", "target": {"by": "testid", "value": "pwd"}, "value": "{{auth.password}}"},
        {"t": "goto", "url": "https://stand/x"}, {"t": "goto", "url": "https://stand/x"},
    ], [{"action": "goto", "url": "https://stand/"}])
    assert [s["action"] for s in steps] == ["goto", "fill", "press_key", "click", "fill", "goto"]
    assert steps[1]["value"] == "123" and steps[4]["target"]["by"] == "testid"
    Scenario.model_validate({"name": "Запись", "steps": steps})   # формат v1 принимает записанное


class _Fake:
    def __init__(self, batches):
        self.batches = list(batches)
        self.tools = {"new_page": {"properties": {"url": {}}, "required": ["url"]},
                      "evaluate_script": {"properties": {"function": {}}, "required": ["function"]}}

    async def raw_call(self, name, args):
        if name == "new_page":
            return ToolResult("ok")
        import json
        body = self.batches.pop(0) if self.batches else {"href": "https://stand/b", "events": []}
        return ToolResult("```json\n" + json.dumps(body) + "\n```")


def test_запись_до_остановки_и_ручной_переход(monkeypatch):
    monkeypatch.setattr(R, "POLL_S", 0)
    fake = _Fake([
        {"href": "https://stand/", "events": [{"t": "click", "target": BTN}]},
        {"href": "https://stand/a", "events": []},                 # переход после клика — без goto
        {"href": "https://stand/b", "events": []},                 # ручная смена адреса — goto
        {"href": "https://stand/b", "events": [{"t": "fill", "target": FIELD, "value": "7"}]},
    ])
    seen = []
    polls = {"n": 0}

    def stopped():
        polls["n"] += 1
        return polls["n"] > 3

    steps = anyio.run(R.record, DevtoolsSession(fake), "https://stand/", lambda st, h: seen.append(len(st)), stopped, 60)
    assert [s["action"] for s in steps] == ["goto", "click", "goto", "fill"]
    assert steps[2]["url"] == "https://stand/b" and seen[-1] == 4
