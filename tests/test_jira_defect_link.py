"""Дефект к стори: после создания — связь «дефект is a bug for стори» (04.12.2026); нет такого типа — «Relates» с предупреждением."""

from fastapi import HTTPException

import backend.api.jira_defects as jd


def _fake(types, fail=False):
    calls = []

    def req(cfg, method, path, json_body=None, **kw):
        calls.append((method, path, json_body))
        if path == "/rest/api/2/issueLinkType":
            return {"issueLinkTypes": types}
        if path == "/rest/api/2/issueLink":
            if fail:
                raise HTTPException(400, "No issue link type with name")
            return {}
        raise AssertionError(path)
    return req, calls


BUG = {"name": "Bug", "inward": "has a bug", "outward": "is a bug for"}


def test_связь_is_a_bug_for_дефект_источник(monkeypatch):
    req, calls = _fake([{"name": "Relates", "inward": "relates to", "outward": "relates to"}, BUG])
    monkeypatch.setattr(jd, "_jira_request", req)
    warnings: list[str] = []
    assert jd.link_issue({}, "SBER911-9", "SBER911-1", warnings) and not warnings
    # «is a bug for» — outward: дефект в inwardIssue, у него в Jira видно «is a bug for SBER911-1».
    assert calls[-1][2] == {"type": {"name": "Bug"}, "inwardIssue": {"key": "SBER911-9"}, "outwardIssue": {"key": "SBER911-1"}}


def test_is_a_bug_for_во_входящем_направлении_меняет_стороны(monkeypatch):
    req, calls = _fake([{"name": "Defect", "inward": "Is a bug for", "outward": "has bug"}])
    monkeypatch.setattr(jd, "_jira_request", req)
    assert jd.link_issue({}, "SBER911-9", "SBER911-1", [])
    assert calls[-1][2] == {"type": {"name": "Defect"}, "inwardIssue": {"key": "SBER911-1"}, "outwardIssue": {"key": "SBER911-9"}}


def test_нет_типа_is_a_bug_for_relates_с_предупреждением(monkeypatch):
    req, calls = _fake([{"name": "Blocks", "inward": "is blocked by", "outward": "blocks"},
                        {"name": "Relates", "inward": "relates to", "outward": "relates to"}])
    monkeypatch.setattr(jd, "_jira_request", req)
    warnings: list[str] = []
    assert jd.link_issue({}, "SBER911-9", "SBER911-1", warnings)
    assert calls[-1][2]["type"] == {"name": "Relates"}
    assert "is a bug for" in warnings[0]


def test_русская_jira_связь_по_описанию(monkeypatch):
    req, calls = _fake([{"name": "Блокирует", "inward": "блокируется", "outward": "блокирует"},
                        {"name": "Ссылка", "inward": "связано с", "outward": "связано с"}])
    monkeypatch.setattr(jd, "_jira_request", req)
    warnings: list[str] = []
    jd.link_issue({}, "A-1", "A-2", warnings)
    assert calls[-1][2]["type"] == {"name": "Ссылка"} and "is a bug for" in warnings[0]


def test_не_связалось_предупреждение(monkeypatch):
    req, _ = _fake([], fail=True)
    monkeypatch.setattr(jd, "_jira_request", req)
    warnings: list[str] = []
    assert not jd.link_issue({}, "A-1", "A-2", warnings)
    assert len(warnings) == 1 and "связь с A-2 не создалась" in warnings[0]


# ── Переключатель «Эпик / Стори» в форме дефекта: что уходит в Jira ────────────

import pytest


def _create_env(monkeypatch, story_type="История", story_missing=False):
    """Сеть и настройки подменены; возвращает журнал вызовов Jira и поля POST /issue."""
    calls: list[tuple] = []
    sent: dict = {}

    def req(cfg, method, path, json_body=None, params=None, **kw):
        calls.append((method, path, json_body))
        if method == "POST" and path == "/rest/api/2/issue":
            sent.update(json_body["fields"])
            return {"key": "SBER911-900"}
        if method == "GET" and path.startswith("/rest/api/2/issue/SBER911-") and not path.endswith("/transitions"):
            if story_missing:
                raise HTTPException(404, "Issue Does Not Exist")
            return {"key": path.rsplit("/", 1)[1], "fields": {"issuetype": {"name": story_type}, "summary": "Стори"}}
        if path == "/rest/api/2/issueLinkType":
            return {"issueLinkTypes": [{"name": "Relates", "inward": "relates to", "outward": "relates to"}, BUG]}
        return {}

    monkeypatch.setattr(jd, "_jira_request", req)
    monkeypatch.setattr(jd, "_load_cfg", lambda db: {
        "base_url": "https://jira.example", "token": "t", "token_path": "",
        "ssl_verify": False, "labels": [], "issuetype": "Дефект",
    })
    monkeypatch.setattr(jd, "_resolve_fields", lambda cfg, project, issuetype: {"_by_id": {}})
    return calls, sent


def test_режим_эпик_пишет_epic_link_без_связи(monkeypatch):
    from backend.api import jira_constants as JC
    calls, sent = _create_env(monkeypatch)
    res = jd.create_defect(jd.CreateDefectBody(project="SBER911", summary="Д", epic_key="SBER911-100"), db=None)
    assert res["key"] == "SBER911-900"
    assert sent[JC.FIELD_EPIC_LINK] == "SBER911-100"
    assert not [c for c in calls if c[1] == "/rest/api/2/issueLink"]


def test_режим_стори_связь_is_a_bug_for_без_epic_link(monkeypatch):
    from backend.api import jira_constants as JC
    calls, sent = _create_env(monkeypatch)
    res = jd.create_defect(jd.CreateDefectBody(project="SBER911", summary="Д", link_key=" sber911-12345 "), db=None)
    assert res["key"] == "SBER911-900" and not [w for w in res["warnings"] if "связь" in w]
    assert JC.FIELD_EPIC_LINK not in sent
    # Стори проверена до создания дефекта, связь — после.
    paths = [c[1] for c in calls]
    assert paths.index("/rest/api/2/issue/SBER911-12345") < paths.index("/rest/api/2/issue")
    link = next(c for c in calls if c[1] == "/rest/api/2/issueLink")
    assert link[2] == {"type": {"name": "Bug"}, "inwardIssue": {"key": "SBER911-900"},
                       "outwardIssue": {"key": "SBER911-12345"}}


def test_стори_не_найдена_дефект_не_создаётся(monkeypatch):
    calls, _ = _create_env(monkeypatch, story_missing=True)
    with pytest.raises(HTTPException) as e:
        jd.create_defect(jd.CreateDefectBody(project="SBER911", summary="Д", link_key="SBER911-404"), db=None)
    assert e.value.status_code == 400 and "SBER911-404 не найдена" in e.value.detail
    assert not [c for c in calls if c[0] == "POST"]


def test_вместо_стори_эпик_дефект_не_создаётся(monkeypatch):
    calls, _ = _create_env(monkeypatch, story_type="Эпик")
    with pytest.raises(HTTPException) as e:
        jd.create_defect(jd.CreateDefectBody(project="SBER911", summary="Д", link_key="SBER911-7"), db=None)
    assert "эпик" in e.value.detail and not [c for c in calls if c[0] == "POST"]


def test_ключ_стори_не_в_формате_jira(monkeypatch):
    calls, _ = _create_env(monkeypatch)
    with pytest.raises(HTTPException) as e:
        jd.create_defect(jd.CreateDefectBody(project="SBER911", summary="Д", link_key="12345"), db=None)
    assert e.value.status_code == 400 and not calls
