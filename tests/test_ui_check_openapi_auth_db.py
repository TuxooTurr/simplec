"""«Проверка UI»: сценарии из OpenAPI, подключение по сертификату и паролю, шаги «Запрос к API» и «Запрос к БД»."""
from __future__ import annotations

import asyncio
import datetime as dt
import json
import threading
import time
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from agents import ui_check_db as uidb
from agents import ui_check_mcp as mcp
from agents import ui_check_openapi as openapi
from agents.ui_check_http import CertError, HttpFailed, HttpResult, cert_info, ssl_context
from agents.ui_check_runner import Runner
from agents.ui_check_scenario import Scenario, needs_browser, problems
from backend.api import auth, ui_check
from db import ui_check_auth as ui_auth
from db import ui_check_store as store

DEMO = Path(__file__).resolve().parent.parent / "docs" / "examples" / "ui-check-demo-openapi.yaml"
BASE = "https://demo-api.shark.mock/api/v1"


@pytest.fixture()
def data_dir(tmp_path, monkeypatch):
    from cryptography.fernet import Fernet
    monkeypatch.setattr(store, "DATA_DIR", tmp_path)
    monkeypatch.setenv("SIMPLETEST_SECRET_KEY", Fernet.generate_key().decode())   # не трогаем ключ пользователя
    return tmp_path


def _certs(tmp: Path, password: str = "s3cret") -> dict:
    """Самоподписанный сертификат: .p12 с паролем, .pem и зашифрованный ключ."""
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.serialization import pkcs12
    from cryptography.x509.oid import NameOID
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "qa-shark")])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(1).not_valid_before(now - dt.timedelta(days=1)).not_valid_after(now + dt.timedelta(days=30))
            .sign(key, hashes.SHA256()))
    enc = serialization.BestAvailableEncryption(password.encode())
    paths = {"p12": tmp / "client.p12", "pem": tmp / "client.pem", "key": tmp / "client.key"}
    paths["p12"].write_bytes(pkcs12.serialize_key_and_certificates(b"qa", key, cert, None, enc))
    paths["pem"].write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    paths["key"].write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, enc))
    return {k: str(v) for k, v in paths.items()}


# ── OpenAPI ──────────────────────────────────────────────────────────────────

def test_openapi_yaml_and_json_are_read_and_summarized():
    spec = openapi.load(DEMO.read_text(encoding="utf-8"))
    info = openapi.summary(spec)
    assert info["title"] == "Демо-стенд клиентов" and info["servers"] == [BASE]
    assert info["operations"] == 6 and info["unsafe"] == 1
    assert {t["name"]: t["operations"] for t in info["tags"]} == {"Служебные": 1, "Клиенты": 4, "Отчёты": 1}
    assert openapi.load(json.dumps(spec))["openapi"] == "3.0.3"
    with pytest.raises(openapi.SpecError, match="не OpenAPI"):
        openapi.load('{"hello": 1}')
    with pytest.raises(openapi.SpecError, match="ни как JSON, ни как YAML"):
        openapi.load("openapi: [3\n  bad: :")


def test_openapi_steps_take_params_bodies_statuses_and_skip_unsafe_by_default():
    spec = openapi.load(DEMO.read_text(encoding="utf-8"))
    out = openapi.build(spec)
    assert len(out["scenarios"]) == 1 and any("изменяющих методов" in w for w in out["warnings"])
    sc = Scenario.model_validate(out["scenarios"][0])
    assert sc.base_url == BASE and sc.source.kind == "openapi" and sc.on_fail == "continue"
    by_url = {s.url: s for s in sc.steps}
    assert set(by_url) == {"/health", "/clients", "/clients/1", "/search?q=%D0%98%D0%B2%D0%B0%D0%BD", "/reports"}
    assert by_url["/clients"].expect_json == ["items", "total"] and by_url["/clients"].expect_status == "200"
    assert by_url["/clients/1"].expect_json == ["id", "name", "status"]         # $ref на схему ответа
    assert all(s.method in ("GET", "HEAD") for s in sc.steps)
    assert problems(sc, for_run=True) == [] and not needs_browser(sc)

    full = openapi.build(spec, include_unsafe=True, negative=True, tags=["Клиенты"], base_url="https://stand.local/api")
    steps = Scenario.model_validate(full["scenarios"][0]).steps
    post = next(s for s in steps if s.method == "POST" and s.expect_status == "201")
    assert json.loads(post.body) == {"name": "Анна Тестова", "phone": "+79990000009"}   # пример из схемы через $ref
    negatives = [s for s in steps if s.expect_status == "4xx"]
    assert {(s.method, s.url) for s in negatives} == {("POST", "/clients"), ("GET", "/search")}
    assert Scenario.model_validate(full["scenarios"][0]).base_url == "https://stand.local/api"


def test_openapi_split_by_tag_swagger2_and_cancel():
    spec = openapi.load(DEMO.read_text(encoding="utf-8"))
    split = openapi.build(spec, split_by_tag=True)
    assert sorted(s["source"]["title"] for s in split["scenarios"]) == ["Клиенты", "Отчёты", "Служебные"]
    v2 = {"swagger": "2.0", "info": {"title": "Old", "version": "1"}, "host": "old.local", "basePath": "/v2", "schemes": ["https"],
          "paths": {"/items": {"post": {"parameters": [{"in": "body", "name": "b", "required": True,
                                                        "schema": {"type": "object", "properties": {"n": {"type": "integer"}}}}],
                                        "responses": {"200": {"description": "ok"}}}}}}
    out = openapi.build(openapi.load(json.dumps(v2)), include_unsafe=True)
    step = out["scenarios"][0]["steps"][0]
    assert out["scenarios"][0]["base_url"] == "https://old.local/v2" and json.loads(step["body"]) == {"n": 1}
    stop = threading.Event()
    stop.set()
    with pytest.raises(InterruptedError):
        openapi.build(spec, stop=stop)


# ── Формат шагов API / БД ────────────────────────────────────────────────────

def test_api_and_db_steps_are_validated_and_variables_must_be_defined():
    bad = Scenario.model_validate({"name": "x", "base_url": BASE, "steps": [
        {"action": "api", "url": "/a", "expect_status": "OK"},
        {"action": "db_query", "connection_id": "c1", "sql": "DELETE FROM t", "expect_rows": "много"},
        {"action": "api", "url": "/clients/{{client_id}}"},
        {"action": "goto", "url": "/", "save_as": "x"},
    ]})
    run = problems(bad, for_run=True)
    assert any("ожидаемый статус" in p for p in run)
    assert any("только запросы на чтение" in p for p in run)
    assert any("число строк" in p for p in run)
    assert any("{{client_id}} не задана" in p for p in run)
    assert any("только из запроса к API или БД" in p for p in run)
    ok = Scenario.model_validate({"name": "x", "base_url": BASE, "steps": [
        {"action": "db_query", "connection_id": "c1", "sql": "SELECT id FROM clients", "save_as": "client_id"},
        {"action": "goto", "url": "/clients/{{client_id}}"},
        {"action": "fill", "target": {"value": "Пароль"}, "value": "{{auth.password}}"},
    ]})
    assert problems(ok, for_run=True) == [] and needs_browser(ok)   # первый шаг в браузере — goto, БД до него можно


# ── Исполнение API / БД без браузера ─────────────────────────────────────────

class FakeHttp:
    def __init__(self, replies: dict[str, tuple[int, object]]):
        self.replies, self.calls = replies, []

    async def request(self, method, url, *, headers, body, use_auth, timeout=None):
        self.calls.append((method, url, headers, body))
        for frag, (status, data) in self.replies.items():
            if frag in url:
                if status == 0:
                    raise HttpFailed("ошибка TLS")
                return HttpResult(status, data if isinstance(data, str) else json.dumps(data), "application/json", 5)
        return HttpResult(404, "{}", "application/json", 5)


def _run(sc: dict, tmp_path, http=None, db=None, auth_cfg=None) -> dict:
    runner = Runner(Scenario.model_validate(sc), None, tmp_path, http=http, db_exec=db, auth=auth_cfg)
    return asyncio.run(runner.run())


def test_db_value_flows_into_api_step_and_report_masks_password(tmp_path):
    http = FakeHttp({"/clients/2": (200, {"id": 2, "name": "Мария", "token": "abc"})})
    queries = []

    def db(conn_id, sql):
        queries.append((conn_id, sql))
        return {"columns": ["ID", "NAME"], "rows": [[2, "Мария"]], "row_count": 1, "db_name": "Тестовая БД"}

    cfg = ui_auth.AuthConfig(method="cert_password", cert_path="x", login="qa", password="P@ssw0rd!")
    rep = _run({"name": "API+БД", "base_url": BASE, "steps": [
        {"action": "db_query", "connection_id": "c1", "sql": "SELECT id, name FROM clients WHERE status = 'active'",
         "expect_rows": ">=1", "text": "Мария", "save_as": "client_id", "save_path": "id"},
        {"action": "api", "url": "/clients/{{client_id}}", "headers": {"X-Pass": "{{auth.password}}"},
         "expect_json": ["id", "name"], "save_as": "name", "save_path": "name"},
        {"action": "api", "url": "/clients/{{client_id}}", "text": "{{name}}"},
    ]}, tmp_path, http=http, db=db, auth_cfg=cfg)
    assert rep["status"] == "PASS", rep["problems"]
    assert http.calls[0][1] == f"{BASE}/clients/2" and http.calls[0][2]["X-Pass"] == "P@ssw0rd!"
    assert rep["db"][0]["rows"] == [[2, "Мария"]] and rep["db"][0]["row_count"] == 1
    assert "Запросов к API: 2" in rep["checked"] and "Запросов к БД: 1" in rep["checked"]
    assert "P@ssw0rd!" not in (tmp_path / "report.json").read_text(encoding="utf-8")


def test_api_status_mismatch_missing_fields_and_no_response_are_findings(tmp_path):
    http = FakeHttp({"/reports": (500, {"error": "Internal", "password": "x"}), "/clients": (200, {"items": []}),
                     "/down": (0, None)})
    rep = _run({"name": "API", "base_url": BASE, "on_fail": "continue", "steps": [
        {"action": "api", "url": "/reports"},
        {"action": "api", "url": "/clients", "expect_json": ["items", "total"]},
        {"action": "api", "url": "/down"},
        {"action": "api", "url": "/missing", "expect_status": "4xx"},
    ]}, tmp_path, http=http)
    assert rep["status"] == "FAIL" and rep["counts"]["api"] == 3
    titles = [p["title"] for p in rep["problems"]]
    assert any("→ 500, ожидался 2xx" in t for t in titles)
    assert any("нет полей total" in t for t in titles)
    assert any("нет HTTP-ответа: ошибка TLS" in t for t in titles)
    p500 = next(p for p in rep["problems"] if p["status"] == "500")
    assert p500["method"] == "GET" and '"password": "x"' not in p500["detail"]       # тело ответа замаскировано
    assert [s["status"] for s in rep["steps"]] == ["fail", "fail", "fail", "ok"]
    assert rep["shots"] == []                                                       # без браузера скриншотов нет


def test_db_step_checks_row_count_and_explains_errors(tmp_path):
    def db(conn_id, sql):
        if "broken" in sql:
            raise uidb.DbError("ORA-00942: table or view does not exist")
        return {"columns": ["N"], "rows": [], "row_count": 0, "db_name": "БД"}

    rep = _run({"name": "БД", "on_fail": "continue", "steps": [
        {"action": "db_query", "connection_id": "c1", "sql": "SELECT n FROM t", "expect_rows": ">=1"},
        {"action": "db_query", "connection_id": "c1", "sql": "SELECT broken FROM t"},
        {"action": "db_query", "connection_id": "c1", "sql": "SELECT n FROM t", "save_as": "n"},
    ]}, tmp_path, db=db)
    titles = [p["title"] for p in rep["problems"]]
    assert any("Строк 0, ожидалось >=1" in t for t in titles)
    assert any("ORA-00942" in t for t in titles)
    assert any("не вернул строк" in t for t in titles)


def test_mock_db_runs_select_in_demo_sqlite_and_rejects_writes(monkeypatch):
    from db.testdata_connections import TestDataConnectionsStore
    monkeypatch.setattr(uidb, "MOCK", True)
    monkeypatch.setattr(TestDataConnectionsStore, "get_connection", classmethod(lambda cls, cid: {"id": cid, "display_name": "ИФТ"} if cid == "c1" else None))
    out = uidb.execute("c1", "SELECT name FROM clients WHERE status = 'active' ORDER BY id")
    assert out["rows"] == [["Иван Петров"], ["Мария Соколова"]] and out["demo"] and "демо" in out["db_name"]
    with pytest.raises(uidb.DbError, match="только SELECT"):
        uidb.execute("c1", "DELETE FROM clients")
    with pytest.raises(uidb.DbError, match="не найдено"):
        uidb.execute("nope", "SELECT 1")


def test_mock_demo_api_answers_like_the_openapi_document():
    from backend.mock import route
    assert route("GET", f"{BASE}/clients", {}, None).body["total"] == 3
    assert route("GET", f"{BASE}/search", {}, None).status == 400
    assert route("GET", f"{BASE}/reports", {}, None).status == 500


# ── Подключение: сертификат и пароль ─────────────────────────────────────────

def test_connection_store_encrypts_passwords_and_hides_them(data_dir):
    pub = ui_auth.save(method="cert_password", cert_path="/c.p12", cert_password="certpw", login="qa", password="pw-123",
                       basic_auth=True, by="anna")
    raw = (data_dir / "ui_check" / "auth.json").read_text(encoding="utf-8")
    assert "certpw" not in raw and "pw-123" not in raw
    assert pub["has_cert_password"] and pub["has_password"] and "pw-123" not in json.dumps(pub)
    ui_auth.save(method="cert_password", cert_path="/c2.p12", login="qa")        # None — пароли не меняются
    cfg = ui_auth.resolve()
    assert (cfg.cert_path, cfg.cert_password, cfg.password) == ("/c2.p12", "certpw", "pw-123")
    ui_auth.save(method="cert_password", cert_path="/c2.p12", login="", cert_password="")   # "" — убрать
    assert ui_auth.resolve().cert_password == "" and ui_auth.resolve().password == ""
    assert ui_auth.summary() == {"method": "cert_password", "ready": True, "has_login": False, "unavailable": False}
    ui_auth.clear()
    assert ui_auth.resolve().method == "browser"


def test_certificate_with_password_is_read_and_loaded_for_tls(tmp_path):
    c = _certs(tmp_path)
    p12 = ui_auth.AuthConfig(method="cert_password", cert_path=c["p12"], cert_password="s3cret")
    info = cert_info(p12)
    assert "CN=qa-shark" in info["subject"] and info["days_left"] >= 29 and not info["expired"]
    with pytest.raises(CertError, match="Пароль сертификата не подошёл"):
        cert_info(ui_auth.AuthConfig(method="cert_password", cert_path=c["p12"], cert_password="wrong"))
    tls_tmp = tmp_path / "tls"
    ssl_context(p12, tls_tmp)
    assert list(tls_tmp.iterdir()) == []                                  # временные PEM удалены сразу после загрузки
    pem = ui_auth.AuthConfig(method="cert_password", cert_path=c["pem"], key_path=c["key"], cert_password="s3cret")
    assert cert_info(pem)["subject"] == info["subject"]
    ssl_context(pem, tls_tmp)
    with pytest.raises(CertError, match="закрытого ключа"):
        cert_info(ui_auth.AuthConfig(method="cert_password", cert_path=c["pem"]))
    with pytest.raises(CertError, match="не найден"):
        cert_info(ui_auth.AuthConfig(method="cert_password", cert_path=str(tmp_path / "nope.p12")))


# ── API раздела ──────────────────────────────────────────────────────────────

@pytest.fixture()
def client(data_dir, monkeypatch):
    monkeypatch.setattr(mcp, "MOCK", True)
    monkeypatch.setitem(auth._sessions, "tok-a", {"login": "anna", "role": "user"})
    monkeypatch.setitem(auth._sessions, "tok-admin", {"login": "admin", "role": "superuser"})
    ui_check._jobs.clear()
    app = FastAPI()
    app.include_router(ui_check.router)
    with TestClient(app) as c:
        yield c
    ui_check._jobs.clear()


A = {"Authorization": "Bearer tok-a"}
ADMIN = {"Authorization": "Bearer tok-admin"}


def _job(c, job_id: str, limit: float = 10) -> dict:
    until = time.monotonic() + limit
    while time.monotonic() < until:
        j = c.get(f"/api/ui-check/jobs/{job_id}", headers=A).json()
        if j["status"] != "running":
            return j
        time.sleep(0.05)
    raise AssertionError("задача не завершилась")


def test_api_openapi_inspect_and_background_drafts(client):
    spec = DEMO.read_text(encoding="utf-8")
    info = client.post("/api/ui-check/openapi/inspect", headers=A, json={"spec": spec}).json()
    assert info["operations"] == 6
    assert client.post("/api/ui-check/openapi/inspect", headers=A, json={"spec": "{}"}).status_code == 400
    one = _job(client, client.post("/api/ui-check/openapi/drafts", headers=A, json={"spec": spec}).json()["id"])
    assert one["status"] == "done" and one["result"]["scenario"]["steps"][0]["action"] == "api"
    db_step = {"action": "db_query", "connection_id": "c1", "sql": "SELECT id FROM clients", "save_as": "client_id"}
    many = _job(client, client.post("/api/ui-check/openapi/drafts", headers=A,
                                    json={"spec": spec, "split_by_tag": True, "prepend": [db_step]}).json()["id"])
    assert len(many["result"]["saved"]) == 3 and many["result"]["folder"] == "Демо-стенд клиентов"
    listed = client.get("/api/ui-check/scenarios", headers=A).json()
    assert len(listed) == 3
    first = client.get(f"/api/ui-check/scenarios/{listed[0]['id']}", headers=A).json()
    assert first["steps"][0]["action"] == "db_query" and first["steps"][1]["action"] == "api"   # БД первым шагом в каждом


def test_api_connection_is_admin_only_and_never_returns_passwords(client, tmp_path):
    c = _certs(tmp_path)
    assert client.get("/api/ui-check/connection", headers=A).status_code == 403
    assert client.put("/api/ui-check/connection", headers=A, json={"method": "browser"}).status_code == 403
    assert client.put("/api/ui-check/connection", headers=ADMIN, json={"method": "cert_password"}).status_code == 422
    saved = client.put("/api/ui-check/connection", headers=ADMIN, json={
        "method": "cert_password", "cert_path": c["p12"], "cert_password": "s3cret", "login": "qa", "password": "pw-1"}).json()
    assert saved["has_cert_password"] and "s3cret" not in json.dumps(saved) and "pw-1" not in json.dumps(saved)
    ok = client.post("/api/ui-check/connection/test", headers=ADMIN, json={}).json()
    assert ok["ok"] and "CN=qa-shark" in ok["message"]
    client.put("/api/ui-check/connection", headers=ADMIN, json={"method": "cert_password", "cert_path": c["p12"],
                                                                 "cert_password": "bad", "login": "qa"})
    bad = client.post("/api/ui-check/connection/test", headers=ADMIN, json={}).json()
    assert not bad["ok"] and "Пароль сертификата" in bad["message"]
    assert client.get("/api/ui-check/health", headers=A).json()["auth"]["method"] == "cert_password"
    # прогон с запросом к API при неверном пароле сертификата не стартует, а объясняет причину
    r = client.post("/api/ui-check/runs", headers=A, json={"inline": {"name": "x", "base_url": BASE,
                                                                      "steps": [{"action": "api", "url": "/health"}]}})
    assert r.status_code == 400 and "Пароль сертификата" in r.json()["detail"]
    assert client.delete("/api/ui-check/connection", headers=ADMIN).json()["method"] == "browser"


def test_api_only_run_does_not_take_the_browser(client, monkeypatch):
    class Client(FakeHttp):
        def __init__(self, *a, **kw):
            super().__init__({"/health": (200, {"status": "UP"})})

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return None

    monkeypatch.setattr(ui_check, "HttpClient", Client)
    monkeypatch.setattr(uidb, "execute", lambda cid, sql: {"columns": ["status"], "rows": [["UP"]], "row_count": 1, "db_name": "БД"})
    sc = {"name": "API", "base_url": BASE, "steps": [
        {"action": "db_query", "connection_id": "c1", "sql": "SELECT status FROM s", "save_as": "st"},
        {"action": "api", "url": "/health", "expect_json": ["status"], "text": "{{st}}"}]}
    run_id = client.post("/api/ui-check/runs", headers=A, json={"inline": sc}).json()["run_id"]
    assert client.get("/api/ui-check/health", headers=A).json()["busy"] is None     # браузер не занят
    until = time.monotonic() + 10
    while time.monotonic() < until:
        r = client.get(f"/api/ui-check/runs/{run_id}", headers=A).json()
        if r["status"] not in ("running", "queued"):
            break
        time.sleep(0.05)
    assert r["status"] == "done" and r["verdict"] == "PASS", r["report"]["problems"]
