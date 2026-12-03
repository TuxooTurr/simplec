"""«Проверка UI»: runner на мок-браузере (PASS / FAIL / BLOCKED, ignore, поиск элемента), настоящий stdio-транспорт
с фиктивным MCP-сервером и API (401, 409, отмена, полный путь прогона)."""
from __future__ import annotations

import asyncio
import json
import sys
import time

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from agents import ui_check_mcp as mcp
from agents.ui_check_mcp import DevtoolsSession, MockBrowser, MockPage, ToolResult
from agents.ui_check_runner import Runner, inspect_page
from agents.ui_check_scenario import Scenario
from backend.api import auth, ui_check
from db import ui_check_store as store

ORIGIN = MockBrowser.ORIGIN


def _run(sc: dict, tmp_path, browser: MockBrowser | None = None) -> tuple[dict, MockBrowser]:
    b = browser or MockBrowser()
    report = asyncio.run(Runner(Scenario.model_validate(sc), DevtoolsSession(b), tmp_path).run())
    return report, b


def _clean_site() -> dict[str, MockPage]:
    nodes = [("heading", "Главная"), ("link", "Сборки"), ("searchbox", "Поиск"), ("button", "Найти"),
             *[("StaticText", f"строка {i}") for i in range(8)]]
    return {"/": MockPage("Главная", nodes, [("GET", "/", "success - 200")], [("log", "ok")], {"Сборки": "/"})}


def test_pass_when_steps_succeed_and_page_is_clean(tmp_path):
    report, b = _run({"name": "Чистая", "base_url": ORIGIN, "steps": [
        {"action": "goto", "url": "/"}, {"action": "click", "target": {"by": "text", "value": "Сборки"}},
        {"action": "fill", "target": {"by": "text", "value": "Поиск"}, "value": "SimpleTest"},
        {"action": "assert_text", "text": "Главная"}, {"action": "screenshot", "name": "итог"}]},
        tmp_path, MockBrowser(_clean_site()))
    assert report["status"] == "PASS", report["problems"]
    assert report["verdict"] == f"STATUS: PASS console_errors=0 network_errors=0 dom=ok url={ORIGIN}/"
    assert [s["status"] for s in report["steps"]] == ["ok"] * 5
    assert b.filled and list(b.filled.values()) == ["SimpleTest"]
    fill_uid = next(a["uid"] for n, a in b.calls if n == "fill")
    assert fill_uid.endswith("_3")                               # searchbox, а не одноимённый текст
    assert ("resize_page", {"width": 1440, "height": 900}) in b.calls
    assert (tmp_path / "shots" / report["shots"][0]).is_file()
    for name in ("report.json", "verdict.md", "console.jsonl", "network.jsonl"):
        assert (tmp_path / name).is_file()
    assert (tmp_path / "verdict.md").read_text(encoding="utf-8").startswith("STATUS: PASS")


def test_fail_collects_api_errors_console_and_masks_secrets(tmp_path):
    report, _ = _run({"name": "Отчёты", "base_url": ORIGIN, "ignore": ["metrics.example"], "steps": [
        {"action": "goto", "url": "/"}, {"action": "click", "target": {"by": "text", "value": "Отчёты"}}]}, tmp_path)
    assert report["status"] == "FAIL"
    assert report["verdict"].startswith("STATUS: FAIL console_errors=2 network_errors=2 dom=ok")
    titles = [p["title"] for p in report["problems"]]
    api = next(p for p in report["problems"] if p["method"] == "POST")
    assert api["status"] == "500" and api["severity"] == "high" and "/api/reports/search" in api["url"]
    assert "Internal error" in api["detail"] and "secret-token" not in json.dumps(report) and "abc123" not in json.dumps(report)
    favicon = next(p for p in report["problems"] if "favicon" in p["url"])
    assert favicon["severity"] == "medium" and any("status of 404" in e for e in favicon["evidence"])  # консоль слита с запросом
    assert any("TypeError" in t for t in titles)
    assert [i["pattern"] for i in report["ignored"]] == ["metrics.example"]                         # ignore не меняет вердикт
    rows = [json.loads(x) for x in (tmp_path / "network.jsonl").read_text(encoding="utf-8").splitlines()]
    assert all("secret-token" not in json.dumps(r) for r in rows)


def test_missing_element_fails_step_stops_and_keeps_screenshot(tmp_path):
    report, _ = _run({"name": "Нет кнопки", "base_url": ORIGIN, "steps": [
        {"action": "goto", "url": "/"}, {"action": "click", "target": {"by": "text", "value": "Удалить всё"}},
        {"action": "screenshot"}]}, tmp_path, MockBrowser(_clean_site()))
    assert report["status"] == "FAIL"
    assert [s["status"] for s in report["steps"]] == ["ok", "fail", "skipped"]
    step = report["problems"][0]
    assert step["kind"] == "step" and "«Удалить всё» не найден" in step["detail"] and step["screenshot"]


def test_continue_mode_runs_all_steps_and_assertions_fail(tmp_path):
    report, _ = _run({"name": "Проверки", "base_url": ORIGIN, "on_fail": "continue", "steps": [
        {"action": "goto", "url": "/"}, {"action": "assert_text", "text": "Нет такого"},
        {"action": "wait_for", "text": "Главная"}, {"action": "assert_url", "text": "/builds"}]},
        tmp_path, MockBrowser(_clean_site()))
    assert [s["status"] for s in report["steps"]] == ["ok", "fail", "ok", "fail"]
    assert {p["kind"] for p in report["problems"]} == {"assert"}


def test_navigation_error_is_blocked_not_fail(tmp_path):
    report, _ = _run({"name": "Битый адрес", "steps": [
        {"action": "goto", "url": "https://no-such-host.invalid/"}, {"action": "check"}]}, tmp_path)
    assert report["status"] == "BLOCKED" and report["verdict"].startswith("STATUS: BLOCKED")
    assert "не открылась" in report["blocked_reason"]
    assert [s["status"] for s in report["steps"]] == ["error", "skipped"]
    assert "BLOCKED_REASON:" in (tmp_path / "verdict.md").read_text(encoding="utf-8")


def test_port_conflict_on_lazy_browser_start_gives_clear_message(tmp_path):
    class Busy(MockBrowser):
        async def raw_call(self, name, args):
            if name == "navigate_page":
                return ToolResult("Error: The browser is already running for /tmp/profile. Use --isolated", is_error=True)
            return await super().raw_call(name, args)
    report, _ = _run({"name": "Порт", "steps": [{"action": "goto", "url": ORIGIN + "/"}]}, tmp_path, Busy())
    assert report["status"] == "BLOCKED" and "Закройте второй экземпляр" in report["blocked_reason"]


def test_empty_page_is_high_severity_problem(tmp_path):
    site = {"/": MockPage("Пусто", [("generic", "")], [("GET", "/", "success - 200")])}
    report, _ = _run({"name": "Пусто", "steps": [{"action": "goto", "url": ORIGIN + "/"}]}, tmp_path, MockBrowser(site))
    assert report["status"] == "FAIL" and report["counts"]["dom"] == "empty"
    assert report["problems"][0]["kind"] == "dom" and report["problems"][0]["severity"] == "high"


def test_css_locator_finds_element_through_read_only_script(tmp_path):
    report, b = _run({"name": "CSS", "base_url": ORIGIN, "steps": [
        {"action": "goto", "url": "/builds"},
        {"action": "fill", "target": {"by": "css", "value": "Поиск"}, "value": "x"}]}, tmp_path)
    script = next(a["function"] for n, a in b.calls if n == "evaluate_script")
    assert "querySelectorAll" in script and ".click(" not in script and ".value =" not in script
    assert report["steps"][1]["status"] == "ok" and "searchbox «Поиск сборок»" in report["steps"][1]["detail"]


def test_tool_arguments_follow_the_server_schema():
    b = MockBrowser()
    b.tools["navigate_page"] = {"type": "object", "properties": {"url": {}}, "required": ["url"]}   # старая схема без type
    s = DevtoolsSession(b)
    assert s.build_args("navigate_page", {"type": "url", "url": "http://x", "timeout": None}) == {"url": "http://x"}
    b.tools["get_console_message"] = {"type": "object", "properties": {"id": {}}, "required": ["id"]}
    assert s.build_args("get_console_message", {"msgid": 3}) == {"id": 3}
    b.tools["fill"] = {"type": "object", "properties": {"uid": {}, "text": {}}, "required": ["uid", "text"]}
    with pytest.raises(mcp.ToolFailed, match="требует аргументы text"):
        s.build_args("fill", {"uid": "1_1", "value": "x"})
    with pytest.raises(mcp.ToolFailed, match="нет инструмента"):
        s.build_args("browser_run_code_unsafe", {})


def test_inspect_lists_interactive_elements_first(tmp_path):
    res = asyncio.run(inspect_page(DevtoolsSession(MockBrowser()), ORIGIN + "/builds", tmp_path))
    assert res["elements"][0]["interactive"] and {"role": "searchbox", "name": "Поиск сборок", "interactive": True} in res["elements"]
    assert res["screenshot"] == "inspect.png" and (tmp_path / "inspect.png").is_file()


# ── Настоящий stdio-транспорт с фиктивным MCP-сервером ──────────────────────

FAKE_SERVER = '''
import os, sys
from mcp.server.mcpserver import MCPServer

srv = MCPServer("fake devtools")
state = {"url": ""}
assert "--isolated" in sys.argv and "--headless" in sys.argv

@srv.tool(name="navigate_page", structured_output=False)
def navigate_page(url: str, type: str = "url") -> str:
    if "SHARK_TEST_SECRET" in os.environ:
        raise ValueError("secret leaked to child process")
    if os.environ.get("CHROME_DEVTOOLS_BROWSER_PATH") != os.environ.get("EXPECT_BROWSER"):
        raise ValueError("browser path not passed")
    state["url"] = url
    return f"Successfully navigated to {url}."

@srv.tool(name="take_snapshot", structured_output=False)
def take_snapshot() -> str:
    rows = [f'uid=1_0 RootWebArea "Fake" url="{state["url"]}"'] + [f'  uid=1_{i} button "Кнопка {i}"' for i in range(1, 12)]
    return "## Latest page snapshot\\n" + "\\n".join(rows)

@srv.tool(name="click", structured_output=False)
def click(uid: str) -> str:
    return "Successfully clicked on the element."

@srv.tool(name="list_network_requests", structured_output=False)
def list_network_requests(pageSize: int = 20) -> str:
    return "Showing 1-2 of 2 (Page 1 of 1).\\nreqid=1 GET http://fake/ [success - 200]\\nreqid=2 GET http://fake/api/items [failed - 502]"

@srv.tool(name="get_network_request", structured_output=False)
def get_network_request(reqid: int) -> str:
    return "## Request http://fake/api/items\\n### Response Body\\nBad gateway"

@srv.tool(name="list_console_messages", structured_output=False)
def list_console_messages(pageSize: int = 20) -> str:
    return "Showing 0-0 of 0 (Page 1 of 1)."

if __name__ == "__main__":
    srv.run(transport="stdio")
'''


def test_real_stdio_transport_runs_scenario_against_fake_devtools_server(tmp_path, monkeypatch):
    entry = tmp_path / "fake_devtools.py"
    entry.write_text(FAKE_SERVER, encoding="utf-8")
    browser = tmp_path / "SberBrowser.app"
    browser.mkdir()
    monkeypatch.setattr(mcp, "MOCK", False)
    monkeypatch.setattr(mcp, "node_version", lambda node: (22, 16, 0))
    for k, v in {"UI_CHECK_MCP_ENTRY": str(entry), "UI_CHECK_NODE": sys.executable, "UI_CHECK_BROWSER_PATH": str(browser),
                 "UI_CHECK_MODE": "headless", "SHARK_TEST_SECRET": "x", "EXPECT_BROWSER": str(browser)}.items():
        monkeypatch.setenv(k, v)
    # EXPECT_BROWSER — служебная переменная теста; в минимальное окружение её пропускаем явно (секрет — нет)
    monkeypatch.setattr(mcp, "CHILD_ENV", mcp.CHILD_ENV + ("EXPECT_BROWSER",))
    sc = Scenario.model_validate({"name": "stdio", "steps": [
        {"action": "goto", "url": "http://fake/"}, {"action": "click", "target": {"by": "text", "value": "Кнопка 3"}}]})

    async def go():
        async with mcp.open_browser(tmp_path / "run") as s:
            assert "take_screenshot" not in s.tools
            return await Runner(sc, s, tmp_path / "run").run()

    report = asyncio.run(go())
    assert report["status"] == "FAIL", report
    assert report["steps"][0]["status"] == "ok" and report["steps"][1]["detail"].startswith("button «Кнопка 3»")
    assert report["problems"][0]["status"] == "502" and report["problems"][0]["detail"] == "Bad gateway"
    assert any("take_screenshot" in x for x in report["limitations"])
    assert json.loads((tmp_path / "run" / "tools.json").read_text())[0] == "click"


def test_mcp_start_failure_is_blocked_with_reason(tmp_path, monkeypatch):
    entry = tmp_path / "broken.py"
    entry.write_text("import sys; sys.stderr.write('Error: listen EADDRINUSE 127.0.0.1:9222\\n'); sys.exit(1)")
    browser = tmp_path / "b"
    browser.mkdir()
    monkeypatch.setattr(mcp, "MOCK", False)
    monkeypatch.setattr(mcp, "node_version", lambda node: (22, 16, 0))
    monkeypatch.setenv("UI_CHECK_MCP_ENTRY", str(entry))
    monkeypatch.setenv("UI_CHECK_NODE", sys.executable)
    monkeypatch.setenv("UI_CHECK_BROWSER_PATH", str(browser))
    monkeypatch.setenv("UI_CHECK_CALL_TIMEOUT", "10")

    async def go():
        async with mcp.open_browser(tmp_path / "run"):
            pass

    with pytest.raises(mcp.BrowserUnavailable, match="Закройте второй экземпляр"):
        asyncio.run(go())


# ── API ──────────────────────────────────────────────────────────────────────

@pytest.fixture()
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    monkeypatch.setattr(mcp, "MOCK", True)
    monkeypatch.setitem(auth._sessions, "tok-a", {"login": "anna", "role": "user"})
    monkeypatch.setitem(auth._sessions, "tok-b", {"login": "boris", "role": "user"})
    monkeypatch.setitem(auth._sessions, "tok-admin", {"login": "admin", "role": "superuser"})
    ui_check._jobs.clear()
    app = FastAPI()
    app.include_router(ui_check.router)
    with TestClient(app) as c:
        yield c
    ui_check._jobs.clear()


A = {"Authorization": "Bearer tok-a"}
B = {"Authorization": "Bearer tok-b"}
ADMIN = {"Authorization": "Bearer tok-admin"}
SMOKE = {"name": "Smoke", "base_url": ORIGIN, "steps": [{"action": "goto", "url": "/"}, {"action": "check"}]}


def _wait(c, run_id: str, headers=A, limit: float = 10) -> dict:
    until = time.monotonic() + limit
    while time.monotonic() < until:
        r = c.get(f"/api/ui-check/runs/{run_id}", headers=headers).json()
        if r["status"] not in ("running", "queued"):
            return r
        time.sleep(0.05)
    raise AssertionError("прогон не завершился")


def test_api_requires_token(client):
    assert client.get("/api/ui-check/health").status_code == 401
    assert client.get("/api/ui-check/scenarios").status_code == 401
    assert client.post("/api/ui-check/runs", json={"inline": SMOKE}).status_code == 401
    assert client.get("/api/ui-check/config", headers=A).status_code == 403
    assert client.get("/api/ui-check/config", headers=ADMIN).json()["args"][:2] == ["--isolated", "--headless"]


def test_api_scenario_crud_versions_and_full_mock_run(client):
    h = client.get("/api/ui-check/health", headers=A).json()
    assert h["enabled"] and h["demo"] and h["busy"] is None
    bad = client.post("/api/ui-check/scenarios", headers=A, json={"name": "x", "steps": [{"action": "click"}]})
    assert bad.status_code == 400 and "элемент" in bad.json()["detail"]
    sc = client.post("/api/ui-check/scenarios", headers=A, json=SMOKE).json()
    assert sc["id"] == "smoke" and sc["author"] == "anna"
    v2 = client.put(f"/api/ui-check/scenarios/{sc['id']}", headers=B, json={**SMOKE, "description": "v2"}).json()
    assert v2["version"] == 2
    assert client.get(f"/api/ui-check/scenarios/{sc['id']}?version=1", headers=A).json()["description"] == ""
    assert client.post("/api/ui-check/scenarios/validate", headers=A,
                       json={"name": "x", "steps": [{"action": "todo"}]}).json()["save"] == []

    run_id = client.post("/api/ui-check/runs", headers=A, json={"scenario_id": sc["id"], "version": 1}).json()["run_id"]
    done = _wait(client, run_id)
    assert done["status"] == "done" and done["verdict"] == "FAIL" and done["scenario_version"] == 1
    assert done["report"]["verdict"].startswith("STATUS: FAIL")              # favicon 404 + ошибка консоли демо-сайта
    shot = done["report"]["shots"][0]
    img = client.get(f"/api/ui-check/runs/{run_id}/files/shots/{shot}", headers=A)
    assert img.status_code == 200 and img.headers["content-type"] == "image/png"
    assert client.get(f"/api/ui-check/runs/{run_id}/files/mcp-stderr.log", headers=A).status_code == 404
    assert client.get("/api/ui-check/runs", headers=A).json()[0]["run_id"] == run_id
    assert client.delete(f"/api/ui-check/runs/{run_id}", headers=B).status_code == 403
    assert client.delete(f"/api/ui-check/runs/{run_id}", headers=A).json() == {"ok": True}
    assert client.delete(f"/api/ui-check/scenarios/{sc['id']}", headers=A).json() == {"ok": True}


def test_api_runs_are_exclusive_and_cancellable(client, monkeypatch):
    original = MockBrowser.raw_call

    async def slow(self, name, args):
        await asyncio.sleep(0.3)
        return await original(self, name, args)

    monkeypatch.setattr(MockBrowser, "raw_call", slow)
    run_id = client.post("/api/ui-check/runs", headers=A, json={"inline": SMOKE}).json()["run_id"]
    busy = client.post("/api/ui-check/runs", headers=B, json={"inline": SMOKE})
    assert busy.status_code == 409 and "anna" in busy.json()["detail"]
    assert client.post("/api/ui-check/inspect", headers=B, json={"url": ORIGIN + "/"}).status_code == 409
    assert client.get("/api/ui-check/health", headers=B).json()["busy"]["run_id"] == run_id
    live = client.get(f"/api/ui-check/runs/{run_id}", headers=B).json()
    assert live["status"] == "running" and "progress" in live
    assert client.post(f"/api/ui-check/runs/{run_id}/cancel", headers=B).status_code == 403
    assert client.post(f"/api/ui-check/runs/{run_id}/cancel", headers=A).json() == {"ok": True}
    done = _wait(client, run_id)
    assert done["status"] == "cancelled" and done["verdict"] == "BLOCKED"
    assert done["report"]["blocked_reason"] == "Прогон отменён пользователем."
    assert client.post("/api/ui-check/runs", headers=B, json={"inline": SMOKE}).status_code == 202   # браузер свободен


def test_api_rejects_unrunnable_and_unavailable(client, monkeypatch):
    r = client.post("/api/ui-check/runs", headers=A, json={"inline": {"name": "x", "steps": [{"action": "todo"}]}})
    assert r.status_code == 400 and "заготовка" in r.json()["detail"]
    assert client.post("/api/ui-check/runs", headers=A, json={"scenario_id": "nope"}).status_code == 404
    monkeypatch.setattr(mcp, "MOCK", False)
    monkeypatch.setenv("UI_CHECK_ENABLED", "0")
    r = client.post("/api/ui-check/runs", headers=A, json={"inline": SMOKE})
    assert r.status_code == 503 and "выключен" in r.json()["detail"]


def test_api_drafts_from_zephyr_and_requirements(client, monkeypatch):
    case = {"key": "SBER911-T7", "name": "Поиск", "steps": [{"description": "Открыть Сборки", "expectedResult": "Список"}]}
    monkeypatch.setattr(ui_check, "_zephyr_case", lambda key, project: case)
    calls = []

    def fake_draft(kind, material, **kw):
        calls.append((kind, material, kw["elements"]))
        return {"scenario": Scenario(name="AI", steps=[]).model_dump(), "warnings": []}

    monkeypatch.setattr(ui_check.author, "draft", fake_draft)

    def wait_job(job_id):
        for _ in range(200):
            j = client.get(f"/api/ui-check/jobs/{job_id}", headers=A).json()
            if j["status"] != "running":
                return j
            time.sleep(0.02)
        raise AssertionError("черновик не готов")

    j = wait_job(client.post("/api/ui-check/drafts", headers=A, json={
        "source": "zephyr", "ref": "SBER911-T7", "use_ai": False}).json()["id"])
    assert j["status"] == "done" and [s["action"] for s in j["result"]["scenario"]["steps"]] == ["goto", "todo"]
    j = wait_job(client.post("/api/ui-check/drafts", headers=A, json={
        "source": "zephyr", "ref": "SBER911-T7", "elements": [{"role": "button", "name": "Найти", "x": 1}]}).json()["id"])
    assert j["status"] == "done" and calls[-1][0] == "zephyr" and "Открыть Сборки" in calls[-1][1]
    assert calls[-1][2] == [{"role": "button", "name": "Найти"}]
    monkeypatch.setattr("db.requirements_store.RequirementsStore.get_requirement", classmethod(lambda cls, rid: None))
    j = wait_job(client.post("/api/ui-check/drafts", headers=A, json={"source": "requirement", "ref": "r1"}).json()["id"])
    assert j["status"] == "error" and "не найден" in j["detail"]
    assert client.get(f"/api/ui-check/jobs/{j and 'x'}", headers=A).status_code == 404
    assert client.post("/api/ui-check/drafts", headers=A, json={"source": "text"}).status_code == 400


def test_mock_llm_draft_is_runnable_after_todo_is_resolved(client):
    """Полный путь демо-режима: описание → мок-модель → черновик → todo убран → прогон на демо-сайте."""
    from backend.mock import llm as mock_llm
    from agents import ui_check_author as author
    text = mock_llm.answer([type("M", (), {"content": author.build_prompt("text", "Найти сборку", base_url=ORIGIN, hints="", elements=[])})()])
    sc, _ = author.to_scenario(author.extract_json(text), source=author.Source(), base_url=ORIGIN, fallback_name="x")
    sc.steps = [s for s in sc.steps if s.action != "todo"]
    run_id = client.post("/api/ui-check/runs", headers=A, json={"inline": sc.model_dump()}).json()["run_id"]
    rep = _wait(client, run_id)["report"]
    assert [s["status"] for s in rep["steps"]] == ["ok"] * len(sc.steps), rep["steps"]
