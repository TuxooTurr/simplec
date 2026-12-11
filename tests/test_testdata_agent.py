"""Агент поиска тестовых данных: отбор схемы, извлечение SQL, исправление по ошибке, проверка безопасности."""
import pytest

from agents import testdata_agent as A
from backend.api.testdata import _validate_sql

SCHEMA = {
    "public.clients": [{"name": "id", "type": "int", "pk": True}, {"name": "phone", "type": "text"}, {"name": "status", "type": "text"}],
    "public.call": [{"name": "id", "type": "int"}, {"name": "client_id", "type": "int", "fk": {"table": "public.clients", "column": "id"}}],
    **{f"public.misc_{i}": [{"name": "value", "type": "text"}] for i in range(200)},
}


def test_релевантные_таблицы_первыми_и_лимит():
    text, shown, total = A.relevant_schema(SCHEMA, "Найди clients с phone", limit=400)
    assert text.splitlines()[0].startswith("TABLE public.clients") and shown < total == 202
    assert len(text) <= 400
    # Русское требование и английские имена: выбор модели ставит таблицу первой.
    text, _, _ = A.relevant_schema(SCHEMA, "активные клиенты", limit=400, prefer=frozenset({"public.call"}))
    assert text.splitlines()[0].startswith("TABLE public.call")


def test_модель_выбирает_таблицы_по_именам():
    got = A.pick_tables(lambda p: "- public.clients\npublic.call\nнет_такой", "клиенты", SCHEMA)
    assert got == {"public.clients", "public.call"}
    assert A.pick_tables(lambda p: (_ for _ in ()).throw(RuntimeError("bridge")), "x", SCHEMA) == frozenset()


def test_извлечение_sql_из_ответа_с_пояснениями():
    assert A.extract_sql("Вот запрос:\n```sql\nSELECT 1 FROM t;\n```\nГотово") == "SELECT 1 FROM t"
    assert A.extract_sql("Конечно! SELECT a FROM t WHERE x = 'a;b'; -- конец") == "SELECT a FROM t WHERE x = 'a;b'"
    assert A.extract_sql("не знаю") == ""


def test_исправление_по_ошибке_и_ослабление_при_нуле():
    answers = iter(["SELECT bad FROM public.clients", "SELECT id FROM public.clients WHERE status = 'x'",
                    "SELECT id FROM public.clients"])
    prompts = []

    def ask(p):
        prompts.append(p)
        return next(answers)

    def execute(sql):
        if "bad" in sql:
            raise RuntimeError('column "bad" does not exist')
        rows = [] if "status" in sql else [[1], [2]]
        return {"columns": ["id"], "rows": rows, "row_count": len(rows)}

    res = A.search_db(ask, "клиенты", SCHEMA, "Основная", "postgresql", lambda s: _validate_sql(s, "postgresql"), execute)
    assert res["row_count"] == 2 and res["sql"].startswith("SELECT id FROM public.clients LIMIT")
    assert [a["row_count"] for a in res["attempts"]] == [0, 0, 2]
    assert 'column "bad" does not exist' in prompts[1] and "0 строк" in prompts[2]


def test_ошибки_исчерпаны_возвращается_причина():
    res = A.search_db(lambda p: "SELECT nope FROM t", "x", SCHEMA, "db", "postgresql", lambda s: s,
                      lambda s: (_ for _ in ()).throw(RuntimeError("relation t does not exist")))
    assert res["error"] == "relation t does not exist" and len(res["attempts"]) == 1 + A.MAX_FIX


def test_пустая_схема():
    assert "схему" in A.search_db(lambda p: "", "x", {}, "db", "generic", lambda s: s, lambda s: {})["error"].lower()


@pytest.mark.parametrize("sql", [
    "SELECT replace(phone, '-', '') AS p FROM clients",
    "SELECT comment, call_id FROM public.call",
    "SELECT * FROM t WHERE note = 'DELETE me; please'",
    'SELECT "update" FROM t',
])
def test_безопасный_select_не_бракуется(sql):
    assert _validate_sql(sql, "postgresql").startswith(sql)


@pytest.mark.parametrize("sql", [
    "SELECT 1; DROP TABLE t", "SELECT * INTO copy_t FROM t", "SELECT 1 DELETE FROM t",
    "WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x", "UPDATE t SET a = 1",
])
def test_изменение_данных_запрещено(sql):
    with pytest.raises(ValueError):
        _validate_sql(sql, "postgresql")


def test_ограничение_строк_по_диалекту():
    assert _validate_sql("SELECT TOP 5 * FROM t", "generic") == "SELECT TOP 5 * FROM t"
    assert _validate_sql("SELECT * FROM t", "oracle").endswith("FETCH FIRST 500 ROWS ONLY")
    assert _validate_sql("SELECT * FROM t;", "mysql") == "SELECT * FROM t LIMIT 500"
