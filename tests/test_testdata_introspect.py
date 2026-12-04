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
