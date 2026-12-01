"""ИИ-помощник генератора событий: проверка черновика скрипта из ответа модели."""
import pytest
from fastapi import HTTPException
from backend.api import alerts


def test_draft_validates_types_options_and_placeholders():
    data = {"name": "МПР", "topic": "events", "cells": [
        {"type": "markdown", "source": "# Отправка"},
        {"type": "code", "source": 'system = "CI0001"\nstate = "OPEN"\nwhen = "2026-11-23T10:00"'},
        {"type": "code", "source": "  "}],
        "params": [
            {"label": "Система", "code_key": "system", "placeholder": "CI0001", "field_type": "text"},
            {"label": "Статус", "code_key": "state", "placeholder": "OPEN", "field_type": "select", "options": []},
            {"label": "Время", "code_key": "when", "placeholder": "2026-11-23T10:00", "field_type": "calendar"},
            {"label": "Нет в коде", "code_key": "x", "placeholder": "ZZZ", "field_type": "text"},
        ]}
    d = alerts.ai_draft(data)
    assert [c["type"] for c in d["notebook"]] == ["markdown", "code"]
    assert [(p["label"], p["field_type"]) for p in d["dynamic_params"]] == [("Система", "text"), ("Статус", "text"), ("Время", "text")]
    assert any("Нет в коде" in n for n in d["notes"]) and any("вариантов нет" in n for n in d["notes"])


def test_list_type_with_options_kept_and_no_code_rejected():
    d = alerts.ai_draft({"cells": [{"type": "code", "source": 'lvl = "P1"'}],
                         "params": [{"label": "Приоритет", "placeholder": "P1", "field_type": "dropdown", "options": ["P1", "P2"]}]})
    assert d["dynamic_params"][0]["field_type"] == "dropdown" and d["dynamic_params"][0]["options"] == ["P1", "P2"]
    with pytest.raises(HTTPException):
        alerts.ai_draft({"cells": [{"type": "markdown", "source": "только текст"}], "params": []})


def test_parse_json_inside_fence():
    assert alerts._ai_parse('```json\n{"name": "x", "cells": []}\n```')["name"] == "x"
    with pytest.raises(HTTPException):
        alerts._ai_parse("не json")


def test_each_tool_and_version_gets_a_separate_named_draft():
    scripts = [
        {"version": "V1", "server": "incident-tools", "tool": "list_links", "business": "Показать связи",
         "cells": [{"type": "code", "source": "print('read')"}]},
        {"version": "V2", "server": "incident-tools", "tool": "filter_links", "business": "Отобрать связи",
         "cells": [{"type": "code", "source": "print('filter')"}]},
    ]
    drafts = alerts.ai_drafts({"scripts": scripts})
    assert len({draft["id"] for draft in drafts}) == 2
    assert [draft["name"] for draft in drafts] == [
        "V1 · Сервер incident-tools · Tool list_links · Показать связи",
        "V2 · Сервер incident-tools · Tool filter_links · Отобрать связи",
    ]
    assert [draft["notebook"][0]["source"] for draft in drafts] == ["print('read')", "print('filter')"]
    with pytest.raises(HTTPException, match="повторил название"):
        alerts.ai_drafts({"scripts": [scripts[0], scripts[0]]})


def test_batch_save_retry_preserves_order_and_reuses_ids(monkeypatch, tmp_path):
    from db import alerts_store

    monkeypatch.setattr(alerts_store, "_SCRIPTS_FILE", tmp_path / "scripts.json")
    alerts.AlertsStore.save_script({"id": "existing", "name": "Существующий"})
    batch = [{"id": "qa-v1", "name": "V1"}, {"id": "qa-v2", "name": "V2"}]
    saved = alerts.AlertsStore.save_scripts(batch)
    again = alerts.AlertsStore.save_scripts([{"id": "qa-v1", "name": "V1 после правки"}, batch[1]])
    assert again[0]["created_at"] == saved[0]["created_at"]
    assert [script["name"] for script in alerts.AlertsStore.get_scripts()] == ["Существующий", "V1 после правки", "V2"]


def test_requirements_as_plain_text():
    body = alerts.AiScriptBody(provider="giga", requirements_text="  Сценарий: отправить событие МПР  ")
    assert "Сценарий: отправить событие МПР" in alerts._ai_requirements(body)
    with pytest.raises(HTTPException) as e:
        alerts._ai_requirements(alerts.AiScriptBody(provider="giga", requirements_text="   "))
    assert "текст" in e.value.detail
