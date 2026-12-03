"""«Проверка UI»: формат сценария, хранилище с версиями, разбор ответов DevTools MCP, черновики из Zephyr/требований."""
from __future__ import annotations

import json

import pytest
from pydantic import ValidationError

from agents import ui_check_author as author
from agents import ui_check_mcp as mcp
from agents.ui_check_scenario import Scenario, Source, Step, Target, problems, resolve_url, slug, smoke_preset
from db import ui_check_store as store


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    return tmp_path


def _sc(**kw) -> Scenario:
    base = {"name": "Smoke главной", "base_url": "http://localhost:3000", "steps": [
        {"action": "goto", "url": "/"},
        {"action": "click", "target": {"by": "text", "value": "Сборки"}},
    ]}
    return Scenario.model_validate({**base, **kw})


def test_example_from_spec_parses_and_is_runnable():
    sc = Scenario.model_validate({
        "id": "smoke-home", "name": "Smoke главной Shark", "viewport": {"width": 1440, "height": 900},
        "steps": [
            {"action": "goto", "url": "http://localhost:3000/"},
            {"action": "wait_for", "text": "Главная"},
            {"action": "click", "target": {"by": "text", "value": "Сборки"}},
            {"action": "fill", "target": {"by": "css", "value": "#search"}, "value": "SimpleTest"},
            {"action": "press_key", "key": "Enter"},
            {"action": "screenshot", "name": "after-search"},
        ],
        "checks": {"console_levels_fail": ["Error"], "network_status_fail_min": 400, "dom_min_nodes": 10},
        "ignore": ["DevTools", "favicon", "  "], "on_fail": "stop",
    })
    assert problems(sc, for_run=True) == []
    assert sc.checks.console_levels_fail == ["error"] and sc.ignore == ["DevTools", "favicon"]
    assert sc.steps[3].title() == "Ввести значение в css #search"


def test_validation_explains_what_blocks_save_and_run():
    sc = _sc(steps=[{"action": "click"}, {"action": "todo", "note": "Войти под оператором"},
                    {"action": "press_key"}, {"action": "assert_text"}])
    save = problems(sc, for_run=False)
    assert any("не указан элемент" in p for p in save)
    assert any("не указана клавиша" in p for p in save)
    assert not any("заготовка" in p for p in save)        # todo сохранить можно
    run = problems(sc, for_run=True)
    assert any("заготовка" in p for p in run) and any("Первый шаг" in p for p in run)
    assert any("http(s)" in p for p in problems(_sc(base_url="ftp://x", steps=[{"action": "goto", "url": "/"}]), for_run=True))
    with pytest.raises(ValidationError):
        Scenario.model_validate({"name": "x", "steps": [{"action": "rm -rf"}]})
    with pytest.raises(ValidationError):
        Scenario.model_validate({"name": "x", "id": "../etc"})


def test_relative_urls_resolve_from_base_and_slugs_are_safe():
    assert resolve_url("http://h:3000", "/builds?q=1") == "http://h:3000/builds?q=1"
    assert resolve_url("http://h:3000/app/", "builds") == "http://h:3000/app/builds"
    assert resolve_url("http://h", "https://other/x") == "https://other/x"
    assert slug("Smoke главной Shark!") == "smoke-glavnoy-shark"
    assert slug("***") == "scenario"
    assert problems(smoke_preset("http://localhost:3000/"), for_run=True) == []


def test_store_keeps_versions_and_runs_reference_them(data_dir):
    saved = store.create_scenario(_sc(), "stefan")
    assert (saved.id, saved.version, saved.author) == ("smoke-glavnoy", 1, "stefan")
    twin = store.create_scenario(_sc(), "stefan")
    assert twin.id == "smoke-glavnoy-2"
    v2 = store.update_scenario(saved.id, _sc(description="правка"), "anna")
    assert v2.version == 2 and v2.created_at == saved.created_at
    assert store.get_scenario(saved.id).description == "правка"
    assert store.get_scenario(saved.id, 1).description == ""
    assert [v["version"] for v in store.versions(saved.id)] == [2, 1]
    listed = {s["id"]: s for s in store.list_scenarios()}
    assert listed[saved.id]["steps"] == 2 and listed[saved.id]["version"] == 2
    assert store.delete_scenario(saved.id) and store.get_scenario(saved.id) is None
    assert not list((data_dir / "ui_check" / "scenarios").glob("smoke-glavnoy.v*.json"))
    with pytest.raises(KeyError):
        store.get_scenario("../../secret")


def test_run_rotation_removes_oldest_finished_runs_with_files(data_dir):
    ids = []
    for i in range(4):
        rid = store.new_run_id()
        store.run_dir(rid).mkdir(parents=True)
        (store.run_dir(rid) / "report.json").write_text("{}")
        store.put_run({"run_id": rid, "status": "running" if i == 0 else "done"}, keep=10)
        ids.append(rid)
    removed = store.put_run({"run_id": store.new_run_id(), "status": "done"}, keep=3)
    assert removed == [ids[1], ids[2]]                    # самый старый «running» не трогаем
    assert not store.run_dir(ids[1]).exists() and store.run_dir(ids[0]).exists()
    store.mark_interrupted(set())
    assert store.get_run(ids[0])["status"] == "failed"


def test_artifacts_are_served_only_from_whitelist(data_dir):
    rid = store.new_run_id()
    (store.run_dir(rid) / "shots").mkdir(parents=True)
    (store.run_dir(rid) / "shots" / "01-final.png").write_bytes(b"png")
    (store.run_dir(rid) / "mcp-stderr.log").write_text("secret")
    assert store.file_path(rid, "shots/01-final.png")
    assert store.file_path(rid, "mcp-stderr.log") is None
    assert store.file_path(rid, "shots/../../x.png") is None
    with pytest.raises(KeyError):
        store.run_dir("../x")


def test_devtools_text_formats_are_parsed():
    nodes = mcp.parse_snapshot('## Latest page snapshot\nuid=1_0 RootWebArea "Shark" url="http://localhost:3000/"\n'
                               '  uid=1_1 button "Сохранить \\"черновик\\""\n  uid=1_2 StaticText "Привет"\n  uid=1_3 generic\n')
    assert [(n.uid, n.role, n.name) for n in nodes] == [
        ("1_0", "RootWebArea", "Shark"), ("1_1", "button", 'Сохранить "черновик"'), ("1_2", "StaticText", "Привет"),
        ("1_3", "generic", "")]
    assert mcp.snapshot_url(nodes) == "http://localhost:3000/"
    reqs, truncated = mcp.parse_network("Showing 1-3 of 40 (Page 1 of 14).\nreqid=1 GET http://a/ [success - 200]\n"
                                        "reqid=2 POST http://a/api [failed - 500]\nreqid=3 GET https://b/ [net::ERR_CERT_AUTHORITY_INVALID]\n"
                                        "reqid=4 GET http://a/x [pending]")
    assert truncated
    assert [(r.status, r.failed, r.pending) for r in reqs] == [(200, False, False), (500, False, False), (None, True, False), (None, False, True)]
    msgs, _ = mcp.parse_console("msgid=7 [error] Uncaught TypeError: x (2 args)\nmsgid=8 [warn] Deprecated")
    assert [(m.msgid, m.level, m.text) for m in msgs] == [("7", "error", "Uncaught TypeError: x"), ("8", "warn", "Deprecated")]
    assert mcp.parse_script_result('Script ran on page and returned:\n```json\n{"count": 1}\n```') == {"count": 1}


def test_secrets_are_masked_before_saving():
    text = ("- cookie: SESSION=abc; other=1\n- Authorization: Bearer top.secret\nurl http://h/?access_token=qwerty&x=1\n"
            '{"password": "p@ss", "ok": 1}')
    out = mcp.redact(text)
    for secret in ("abc", "top.secret", "qwerty", "p@ss"):
        assert secret not in out
    assert '"ok": 1' in out


def test_child_process_gets_minimal_environment(monkeypatch):
    monkeypatch.setenv("SIMPLETEST_SECRET_KEY", "k")
    monkeypatch.setenv("JIRA_TOKEN", "t")
    monkeypatch.setenv("NODE_EXTRA_CA_CERTS", "/ca.pem")
    monkeypatch.setenv("UI_CHECK_BROWSER_PATH", "/Applications/SberBrowser.app")
    monkeypatch.setenv("UI_CHECK_EXTRA_ARGS", json.dumps(["--acceptInsecureCerts", "--viewport=1440x900"]))
    s = mcp.settings()
    env = mcp.child_env(s)
    assert "SIMPLETEST_SECRET_KEY" not in env and "JIRA_TOKEN" not in env
    assert env["NODE_EXTRA_CA_CERTS"] == "/ca.pem" and env["CHROME_DEVTOOLS_BROWSER_PATH"] == "/Applications/SberBrowser.app"
    assert s.args()[1:] == ["--isolated", "--headless", "--viewport=1440x900"]     # проверку TLS не отключить
    monkeypatch.setenv("UI_CHECK_MODE", "attach")
    monkeypatch.setenv("UI_CHECK_ATTACH_URL", "http://127.0.0.1:9222")
    assert mcp.settings().args()[1] == "--browser-url=http://127.0.0.1:9222"


def test_health_explains_why_section_is_unavailable(monkeypatch, tmp_path):
    monkeypatch.setattr(mcp, "MOCK", False)
    monkeypatch.setenv("UI_CHECK_MCP_ENTRY", str(tmp_path / "нет.mjs"))
    h = mcp.health()
    assert not h["enabled"] and "sberbro-devtools" in h["reason"]
    entry = tmp_path / "run.mjs"
    entry.write_text("")
    monkeypatch.setenv("UI_CHECK_MCP_ENTRY", str(entry))
    monkeypatch.setattr(mcp, "node_version", lambda node: (20, 11, 0))
    assert "Node.js" in mcp.health()["reason"]
    monkeypatch.setattr(mcp, "node_version", lambda node: (22, 16, 0))
    monkeypatch.setenv("UI_CHECK_BROWSER_PATH", str(tmp_path / "SberBrowser.app"))
    assert "браузер" in mcp.health()["reason"]
    (tmp_path / "SberBrowser.app").mkdir()
    assert mcp.health()["enabled"]
    monkeypatch.setenv("UI_CHECK_ENABLED", "0")
    assert not mcp.health()["enabled"]
    assert mcp.node_ok((22, 12, 0)) and mcp.node_ok((24, 0, 0)) and not mcp.node_ok((21, 9, 0))
    assert "закройте второй экземпляр" in mcp.explain_start_failure("Error: listen EADDRINUSE 127.0.0.1:9222").lower()


def test_zephyr_case_becomes_prompt_or_skeleton_without_ai():
    case = {"key": "SBER911-T42", "name": "Поиск сборки", "objective": "<p>Проверить&nbsp;поиск</p>",
            "steps": [{"description": "Открыть <b>Сборки</b>", "testData": "SimpleTest", "expectedResult": "Список найден"}]}
    material = author.zephyr_material(case)
    assert "Шаг 1. Открыть Сборки" in material and "Ожидаемый результат: Список найден" in material
    prompt = author.build_prompt("zephyr", material, base_url="http://h", hints="раздел /builds",
                                 elements=[{"role": "button", "name": "Найти"}])
    assert "button «Найти»" in prompt and "раздел /builds" in prompt and "НИКОГДА не придумывай пароли" in prompt
    sk = author.skeleton(case, base_url="http://h")
    assert [s.action for s in sk.steps] == ["goto", "todo"] and "Данные: SimpleTest" in sk.steps[1].note
    assert sk.source.ref == "SBER911-T42" and sk.description == "Проверить поиск"


def test_model_answer_is_validated_and_bad_steps_become_todo():
    answer = "Вот сценарий:\n```json\n" + json.dumps({"name": "Поиск", "steps": [
        {"action": "click", "target": {"by": "text", "value": "Сборки"}},
        {"action": "drag_and_drop", "note": "Перетащить карточку"},
        {"action": "wait_for", "text": "Найдено"}]}, ensure_ascii=False) + "\n```"
    sc, warnings = author.to_scenario(author.extract_json(answer), source=Source(kind="zephyr", ref="T1"),
                                      base_url="http://h", fallback_name="x")
    assert [s.action for s in sc.steps] == ["goto", "click", "todo", "wait_for"]   # goto добавлен, неизвестное — todo
    assert sc.steps[2].note == "Перетащить карточку" and len(warnings) == 1
    with pytest.raises(ValueError):
        author.extract_json("модель ответила прозой")


def test_requirement_material_prefers_qa_document():
    m = author.requirement_material({"name": "СТ Поиск", "feature": "Сборки", "qa_doc": "## QA", "text": "исходник"})
    assert "# ДОКУМЕНТ QA\n## QA" in m and "исходник" in m


def test_target_description_is_human_readable():
    assert Target(by="text", value="Найти", role="button", index=1).describe() == "button «Найти» №2"
    assert Step(action="assert_url", text="/builds").title() == "Проверить адрес: содержит «/builds»"
