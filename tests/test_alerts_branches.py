"""Мультискрипт: ветки-линии алерта — запуск ветки, чередование общих участков и веток, проверка, хранение полей."""
import pytest
from fastapi import HTTPException

from backend.api import alerts
from db import alerts_store as store_mod
from db.alerts_store import AlertsStore


def _cell(i, lane=None, src="x", kind="init"):
    c = {"id": f"c{i}", "type": kind, "source": src}
    if lane:
        c["lane"] = lane
    return c


BRANCHES = [{"id": "L1", "name": "МПР"}, {"id": "L2", "name": "АСУТП"}]
# общий → ветки → общий шаг → снова ветки → общий
CELLS = [
    _cell(1, src="import json"),
    _cell(2, "L1", 'e = "МПР"'), _cell(3, "L2", 'e = "АСУТП"'), _cell(4, "L1", "e += '!'"),
    _cell(5, src="send(e)"),
    _cell(6, "L2", "check_asutp()"),
    _cell(7, src="flush()"),
]


def _param(pid, ph):
    return {"id": pid, "label": pid, "code_key": pid, "placeholder": ph, "field_type": "text", "options": []}


def test_ветка_выполняет_общие_и_свои_блоки_по_порядку_несколько_участков():
    assert [c["id"] for c in alerts.run_cells(CELLS, "L1")] == ["c1", "c2", "c4", "c5", "c7"]
    assert [c["id"] for c in alerts.run_cells(CELLS, "L2")] == ["c1", "c3", "c5", "c6", "c7"]
    assert alerts.branch_problems(BRANCHES, CELLS) == []


def test_старый_скрипт_без_веток_как_раньше():
    cells = [_cell(1), _cell(2, kind="loop")]
    assert alerts.run_cells(cells, None) == cells
    data = alerts._normalize_branches({"notebook": cells, "dynamic_params": [_param("p", "CI1")], "branch_params": {"x": []}})
    assert data["branch_params"] == {} and data["branches"] == [] and data["dynamic_params"][0]["id"] == "p"


@pytest.mark.parametrize("branches, cells, text", [
    ([{"id": "a", "name": " "}], [], "имя"),
    ([{"id": "a", "name": "А"}, {"id": "b", "name": "а"}], [], "повторяется"),
    ([{"id": "a", "name": "А"}], [_cell(1, "нет такой")], "удалённой ветке"),
    ([{"id": "a", "name": "А"}, {"id": "a", "name": "Б"}], [], "уникальные"),
])
def test_ошибки_веток(branches, cells, text):
    with pytest.raises(HTTPException) as e:
        alerts._normalize_branches({"notebook": cells, "branches": branches})
    assert e.value.status_code == 422 and text in e.value.detail


def test_ветки_и_поля_сохраняются_и_переживают_перечитывание(tmp_path, monkeypatch):
    monkeypatch.setattr(store_mod, "_SCRIPTS_FILE", tmp_path / "alert_scripts.json")   # настоящий файл — чтение с диска
    script = alerts.AlertScript(name="Мульти", notebook=CELLS, branches=BRANCHES, branch_params={
        "L1": [_param("a", "CI1")], "L2": [_param("b", "CI2")], "удалённая": [_param("z", "zzz")]})
    saved = alerts.upsert_script(script)
    again = next(s for s in AlertsStore.get_scripts() if s["id"] == saved["id"])
    assert [b["name"] for b in again["branches"]] == ["МПР", "АСУТП"]
    assert set(again["branch_params"]) == {"L1", "L2"}                    # поля удалённой ветки не остаются
    assert again["branch_params"]["L2"][0]["placeholder"] == "CI2"
    assert again["dynamic_params"][0]["id"] == "a"                          # старым клиентам — поля первой ветки
    assert [c.get("lane") for c in again["notebook"]] == [None, "L1", "L2", "L1", None, "L2", None]


def test_промпт_участка_ветки_с_уже_написанным_кодом():
    prompt = alerts._ai_prompt("ТРЕБ", {"name": "пример", "notebook": CELLS, "dynamic_params": []}, "", "МПР", "producer = 1")
    assert "ветки «МПР»" in prompt and "producer = 1" in prompt
    assert 'e = "МПР"' not in prompt                                          # в примере — только общие блоки
    assert "ветки «" not in alerts._ai_prompt("ТРЕБ", None, "")
