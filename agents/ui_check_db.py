"""Шаг «Запрос к БД»: SELECT по подключению из «Тестовых данных» (тот же реестр, JDBC и та же проверка SQL).

Разрешено только чтение — проверка `_validate_sql` раздела «Тестовые данные» (SELECT/WITH, запрет DML/DDL, LIMIT).
В мок-режиме (SHARK_MOCK=1) JDBC и корпоративной базы нет: запрос к любому подключению выполняется в демо-SQLite
в памяти (таблицы clients, orders), чтобы сценарий можно было собрать и прогнать без сети. Это помечается в отчёте.
"""
from __future__ import annotations

import sqlite3

from db.paths import MOCK

MAX_ROWS_IN_REPORT = 20


class DbError(Exception):
    """Запрос не выполнен: подключение, SQL, драйвер. Текст — для пользователя, без пароля."""


_DEMO_SQL = """
CREATE TABLE clients (id INTEGER PRIMARY KEY, name TEXT, phone TEXT, status TEXT, region TEXT);
CREATE TABLE orders (id INTEGER PRIMARY KEY, client_id INTEGER, amount REAL, status TEXT, created_at TEXT);
INSERT INTO clients VALUES (1, 'Иван Петров', '+79990000001', 'active', 'Москва'),
  (2, 'Мария Соколова', '+79990000002', 'active', 'Казань'), (3, 'Олег Смирнов', '+79990000003', 'blocked', 'Москва');
INSERT INTO orders VALUES (101, 1, 1500.0, 'paid', '2026-12-01'), (102, 1, 320.5, 'new', '2026-12-05'),
  (103, 2, 99.9, 'paid', '2026-12-07');
"""


def connections() -> list[dict]:
    """Подключения «Тестовых данных» без паролей — для выбора в шаге."""
    from db.testdata_connections import TestDataConnectionsStore
    return [{"id": c.get("id", ""), "name": c.get("display_name") or c.get("db_name") or c.get("id", ""),
             "db_name": c.get("db_name", ""), "host": c.get("host", "")} for c in TestDataConnectionsStore.list_connections()]


def _demo(sql: str, name: str) -> dict:
    from backend.api.testdata import _validate_sql
    try:
        checked = _validate_sql(sql, "generic")
    except ValueError as exc:
        raise DbError(str(exc)) from exc
    con = sqlite3.connect(":memory:")
    try:
        con.executescript(_DEMO_SQL)
        cur = con.execute(checked)
        cols = [d[0] for d in cur.description or []]
        rows = [list(r) for r in cur.fetchall()]
    except sqlite3.Error as exc:
        raise DbError(f"Ошибка SQL в демо-БД: {exc}") from exc
    finally:
        con.close()
    return {"columns": cols, "rows": rows, "row_count": len(rows), "db_name": f"{name} (мок: демо-БД)", "demo": True}


def execute(connection_id: str, sql: str) -> dict:
    """Синхронно (вызывать в потоке): {columns, rows, row_count, db_name}. Ошибка — DbError."""
    from db.testdata_connections import TestDataConnectionsStore
    cfg = TestDataConnectionsStore.get_connection(connection_id)
    if not cfg:
        raise DbError(f"Подключение {connection_id} не найдено в «Тестовых данных» — выберите базу в шаге заново.")
    name = cfg.get("display_name") or cfg.get("db_name") or connection_id
    if MOCK:
        return _demo(sql, name)
    from backend.api.db_connector import describe_db_error, get_db_connection
    from backend.api.testdata import _execute_query, _validate_sql
    from db.jdbc_drivers_store import JdbcDriversStore
    driver = JdbcDriversStore.get_driver(cfg.get("driver_id", ""))
    try:
        checked = _validate_sql(sql, driver.get("sql_dialect", "generic") if driver else "generic")
    except ValueError as exc:
        raise DbError(str(exc)) from exc
    try:
        conn, _ = get_db_connection(cfg)
        try:
            out = _execute_query(conn, checked)
        finally:
            conn.close()
    except Exception as exc:                                   # noqa: BLE001 — JDBC бросает что угодно
        raise DbError(describe_db_error(exc)) from exc
    out["db_name"] = name
    return out
