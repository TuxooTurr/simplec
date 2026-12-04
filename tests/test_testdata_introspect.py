"""Выгрузка схемы БД в «Тестовых данных»: не обрезается на 200 таблицах, служебные схемы не тратят лимит (04.12.2026)."""

import backend.api.db_connector as dc


class _RS:
    def __init__(self, rows):
        self.rows, self.i = rows, -1

    def next(self):
        self.i += 1
        return self.i < len(self.rows)

    def getString(self, k):
        return self.rows[self.i].get(k)

    def getInt(self, k):
        return self.rows[self.i].get(k, 0)

    def close(self):
        pass


class _Meta:
    def __init__(self, tables):
        self.tables = tables

    def getTables(self, *a):
        return _RS([{"TABLE_SCHEM": s, "TABLE_NAME": t} for s, t in self.tables])

    def getColumns(self, cat, schema, table, pat):
        return _RS([{"COLUMN_NAME": "id", "TYPE_NAME": "NUMBER", "NULLABLE": 0}])

    def getPrimaryKeys(self, *a):
        return _RS([])

    def getImportedKeys(self, *a):
        return _RS([])

    def getIndexInfo(self, *a):
        return _RS([])


class _Conn:
    def __init__(self, tables):
        self.jconn = type("J", (), {"getMetaData": lambda _self: _Meta(tables)})()


def test_больше_200_таблиц_выгружаются_все():
    tables = [("APP", f"T{i:04d}") for i in range(450)]
    stats: dict = {}
    schema = dc.introspect_schema(_Conn(tables), stats=stats)
    assert len(schema) == 450 and stats == {"total": 450, "truncated": False}


def test_служебные_схемы_пропускаются():
    tables = [("SYS", "OBJ$"), ("XDB", "X"), ("APEX_210200", "A"), ("pg_catalog", "pg_class"), ("APP", "ORDERS"), (None, "PLAIN")]
    schema = dc.introspect_schema(_Conn(tables))
    assert set(schema) == {"APP.ORDERS", "PLAIN"}


def test_предохранитель_обозначает_неполную_выборку():
    stats: dict = {}
    schema = dc.introspect_schema(_Conn([("APP", f"T{i}") for i in range(30)]), max_tables=10, stats=stats)
    assert len(schema) == 10 and stats == {"total": 30, "truncated": True}


def test_прогресс_и_остановка():
    tables = [("APP", f"T{i}") for i in range(5)]
    seen: list = []
    dc.introspect_schema(_Conn(tables), progress=lambda d, t: seen.append((d, t)))
    assert seen[0] == (0, 5) and seen[-1] == (5, 5)

    import pytest
    calls = {"n": 0}

    def cancelled():
        calls["n"] += 1
        return calls["n"] > 2
    with pytest.raises(dc.IntrospectCancelled):
        dc.introspect_schema(_Conn(tables), cancelled=cancelled)


def test_фоновая_задача_схемы_не_рвётся_и_пишет_кэш(monkeypatch):
    """Долгая схема — фоновая задача: старт сразу возвращает job_id, итог и прогресс — опросом."""
    import time
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    import backend.api.testdata as td

    saved = {}
    monkeypatch.setattr(td.TestDataConnectionsStore, "get_connection", staticmethod(lambda cid: {"id": cid} if cid == "c1" else None))
    monkeypatch.setattr(td.TestDataConnectionsStore, "update_cached_schema", staticmethod(lambda cid, s: saved.update({cid: s})))
    monkeypatch.setattr(td, "get_db_connection", lambda cfg: (_Closable([("APP", f"T{i}") for i in range(12)]), None))
    app = FastAPI(); app.include_router(td.router)
    c = TestClient(app)
    assert c.post("/api/testdata/connections/nope/introspect").status_code == 404
    job_id = c.post("/api/testdata/connections/c1/introspect").json()["job_id"]
    for _ in range(100):
        job = c.get(f"/api/testdata/introspect-jobs/{job_id}").json()
        if job["status"] != "running":
            break
        time.sleep(0.02)
    assert job["status"] == "done" and job["table_count"] == 12 and job["done"] == job["total"] == 12
    assert len(saved["c1"]) == 12


def test_ошибка_и_остановка_не_трогают_кэш(monkeypatch):
    import time
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    import backend.api.testdata as td

    saved = {}
    monkeypatch.setattr(td.TestDataConnectionsStore, "get_connection", staticmethod(lambda cid: {"id": cid}))
    monkeypatch.setattr(td.TestDataConnectionsStore, "update_cached_schema", staticmethod(lambda cid, s: saved.update({cid: s})))

    def boom(cfg):
        raise RuntimeError("ORA-12170: TNS:Connect timeout")
    monkeypatch.setattr(td, "get_db_connection", boom)
    app = FastAPI(); app.include_router(td.router)
    c = TestClient(app)
    job_id = c.post("/api/testdata/connections/c9/introspect").json()["job_id"]
    for _ in range(100):
        job = c.get(f"/api/testdata/introspect-jobs/{job_id}").json()
        if job["status"] != "running":
            break
        time.sleep(0.02)
    assert job["status"] == "error" and "12170" in job["error"] and not saved
    assert c.post(f"/api/testdata/introspect-jobs/{job_id}/cancel").status_code == 200
    assert c.get("/api/testdata/introspect-jobs/none").status_code == 404


class _Closable(_Conn):
    def close(self):
        pass
