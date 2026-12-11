"""
Агент поиска тестовых данных: требование на естественном языке → SELECT по каждой выбранной БД → результат.

Почему не «один запрос в модель»: на больших базах схема целиком не помещается в промпт, у разных БД разные
диалекты и таблицы, а первая версия SQL часто ошибается в имени колонки. Поэтому для каждой БД отдельно:
  1. схема не помещается в лимит — модель сначала выбирает нужные таблицы по списку имён (pick_tables: требование
     по-русски, имена таблиц по-английски — совпадение слов тут не помогает); relevant_schema ставит их первыми,
     затем таблицы с совпадением слов, остальное отмечается как обрезанное;
  2. модель пишет SELECT в диалекте этой БД (extract_sql вынимает запрос из ответа с пояснениями/markdown);
  3. запрос выполняется; ошибка БД или проверки безопасности возвращается модели на исправление (до MAX_FIX раз);
  4. ноль строк — одна попытка ослабить условия (RELAX), лучший результат остаётся.
Все попытки (SQL, ошибка, строки) возвращаются для показа пользователю.
"""
from __future__ import annotations

import re
from typing import Callable, Optional

SCHEMA_LIMIT = 14_000
MAX_FIX = 2
_WORD = re.compile(r"[a-zа-яё0-9]+", re.I)
_STOP = {"и", "в", "на", "с", "по", "для", "из", "у", "не", "или", "что", "где", "все", "всех", "есть", "это", "как",
         "найди", "найти", "нужен", "нужна", "нужно", "нужны", "данные", "тестовые", "который", "которые", "которых",
         "the", "a", "of", "and", "or", "with", "for", "to", "in", "by", "id"}


def _tokens(text: str) -> set[str]:
    """Слова, обрезанные до 5 букв (грубая основа: «клиенты»/«клиента» → «клиен», «client»/«clients» → «clien»)."""
    out = set()
    for w in _WORD.findall((text or "").lower().replace("_", " ")):
        if len(w) >= 3 and w not in _STOP:
            out.add(w[:5])
    return out


def schema_lines(schema: dict) -> dict[str, str]:
    """Таблица → строка описания «TABLE t (col type [NOT NULL], …)»."""
    out = {}
    for table, cols in (schema or {}).items():
        parts = []
        for c in cols or []:
            if isinstance(c, dict) and c.get("name"):
                flags = " PK" if c.get("pk") else ""
                nn = "" if c.get("nullable", True) else " NOT NULL"
                fk = c.get("fk") if isinstance(c.get("fk"), dict) else None
                ref = f" -> {fk.get('table')}.{fk.get('column')}" if fk and fk.get("table") else ""
                parts.append(f"{c['name']} {c.get('type', '')}{flags}{nn}{ref}".strip())
        out[str(table)] = f"TABLE {table} (" + ", ".join(parts) + ")"
    return out


def relevant_schema(schema: dict, requirement: str, limit: int = SCHEMA_LIMIT,
                    prefer: frozenset[str] = frozenset()) -> tuple[str, int, int]:
    """Текст схемы для промпта: сперва таблицы, выбранные моделью (prefer), затем с совпадениями слов требования
    (имя таблицы весит больше колонок), затем остальные по алфавиту, пока не кончится лимит.
    → (текст, таблиц в тексте, всего таблиц)."""
    lines = schema_lines(schema)
    want = _tokens(requirement)
    chosen = {p.casefold() for p in prefer}

    def score(table: str) -> float:
        if table.casefold() in chosen or table.split(".")[-1].casefold() in chosen:
            return 1000.0
        cols = schema.get(table) or []
        tname = _tokens(table)
        cnames = set().union(*(_tokens(str(c.get("name", ""))) for c in cols if isinstance(c, dict))) if cols else set()
        return 3 * len(want & tname) + len(want & cnames)

    ordered = sorted(lines, key=lambda t: (-score(t), t.casefold()))
    picked, used = [], 0
    for t in ordered:
        line = lines[t]
        if used + len(line) + 1 > limit:
            if score(t) > 0 and not picked:
                picked.append(line[:limit])     # одна огромная подходящая таблица — хотя бы её начало
            continue
        picked.append(line)
        used += len(line) + 1
    return "\n".join(picked), len(picked), len(lines)


PICK_NAMES_LIMIT = 40_000
PICK_MAX = 30


def pick_tables(ask: Callable[[str], str], requirement: str, schema: dict) -> frozenset[str]:
    """Модель выбирает по списку имён таблицы, где искать (до PICK_MAX). Сбой или пустой ответ — пустой набор."""
    names, used = [], 0
    for t in sorted(schema, key=lambda x: str(x).casefold()):
        if used + len(str(t)) + 1 > PICK_NAMES_LIMIT:
            break
        names.append(str(t))
        used += len(str(t)) + 1
    prompt = f"""Тестировщик ищет в базе данные под требование:
{requirement}

Таблицы базы ({len(names)} из {len(schema)}):
{chr(10).join(names)}

Выбери до {PICK_MAX} таблиц, где вероятнее всего лежат нужные данные, включая таблицы для JOIN.
Ответ — только имена таблиц из списка, по одному в строке, без пояснений."""
    known = {n.casefold(): n for n in names}
    try:
        answer = ask(prompt)
    except Exception:  # noqa: BLE001 — без выбора модели работает совпадение слов
        return frozenset()
    picked = []
    for line in (answer or "").splitlines():
        name = line.strip().strip("-*•`'\" ,.;").strip()
        if name.casefold() in known:
            picked.append(known[name.casefold()])
    return frozenset(picked[:PICK_MAX])


_CODE = re.compile(r"```(?:sql)?\s*(.*?)```", re.S | re.I)
_START = re.compile(r"\b(SELECT|WITH)\b", re.I)


def extract_sql(text: str) -> str:
    """SQL из ответа модели: блок ```sql``` или текст с первого SELECT/WITH до первой «;» вне строк."""
    text = (text or "").strip()
    m = _CODE.search(text)
    if m:
        text = m.group(1).strip()
    s = _START.search(text)
    if not s:
        return ""
    text = text[s.start():]
    out, quote = [], ""
    for ch in text:
        if quote:
            if ch == quote:
                quote = ""
        elif ch in "'\"":
            quote = ch
        elif ch == ";":
            break
        out.append(ch)
    return "".join(out).strip()


def _prompt(requirement: str, db_label: str, dialect: str, schema_txt: str, shown: int, total: int) -> str:
    cut = f"\n(показаны {shown} из {total} таблиц — наиболее похожие на требование)" if shown < total else ""
    limit = "FETCH FIRST 100 ROWS ONLY" if dialect == "oracle" else "LIMIT 100"
    return f"""Ты — эксперт по SQL. Найди в базе тестовые данные под требование тестировщика.

ТРЕБОВАНИЕ:
{requirement}

БАЗА: {db_label}, диалект SQL: {dialect.upper()}
СХЕМА (только эти таблицы и колонки существуют):{cut}
{schema_txt}

ПРАВИЛА:
1. Ровно один запрос SELECT (или WITH … SELECT). Никаких изменений данных.
2. Используй ТОЛЬКО таблицы и колонки из схемы, имена — как в схеме (со схемой-префиксом, если он указан).
3. Синтаксис {dialect.upper()}; ограничь выборку: {limit}.
4. Текстовые условия делай нестрогими (ILIKE/LIKE '%…%', UPPER(...)), если точное значение не дано.
5. Если нужно связать таблицы — используй JOIN по внешним ключам (-> в схеме) или очевидным полям *_id.
6. Ответ — только SQL, без пояснений."""


def _fix_prompt(base: str, sql: str, error: str) -> str:
    return f"""{base}

Твой прошлый запрос:
{sql}

Он завершился ошибкой:
{error[:800]}

Исправь запрос (проверь имена таблиц и колонок по схеме, синтаксис диалекта). Ответ — только исправленный SQL."""


def _relax_prompt(base: str, sql: str) -> str:
    return f"""{base}

Твой прошлый запрос выполнился, но вернул 0 строк:
{sql}

Ослабь условия: убери самые строгие фильтры, замени точные сравнения на LIKE '%…%', проверь JOIN
(возможно, нужен LEFT JOIN). Ответ — только новый SQL."""


def search_db(ask: Callable[[str], str], requirement: str, schema: dict, db_label: str, dialect: str,
              validate: Callable[[str], str], execute: Callable[[str], dict],
              cancelled: Optional[Callable[[], bool]] = None) -> dict:
    """Агентный поиск в одной БД. ask(prompt) → текст модели; validate(sql) → безопасный SQL или ValueError;
    execute(sql) → {columns, rows, row_count}. → результат лучшей попытки + attempts + sql."""
    if not schema:
        return {"error": "Схема БД пуста — нажмите «Получить схему» в настройках подключения", "rows": [], "columns": [],
                "row_count": 0, "sql": "", "attempts": []}
    full = sum(len(x) + 1 for x in schema_lines(schema).values())
    prefer = pick_tables(ask, requirement, schema) if full > SCHEMA_LIMIT else frozenset()
    schema_txt, shown, total = relevant_schema(schema, requirement, prefer=prefer)
    if not schema_txt:
        return {"error": "Схема БД пуста — нажмите «Получить схему» в настройках подключения", "rows": [], "columns": [],
                "row_count": 0, "sql": "", "attempts": []}
    base = _prompt(requirement, db_label, dialect, schema_txt, shown, total)
    attempts: list[dict] = []
    best: Optional[dict] = None
    prompt, relaxed, fixes = base, False, 0
    while True:
        if cancelled and cancelled():
            break
        sql = extract_sql(ask(prompt))
        attempt = {"sql": sql, "error": "", "row_count": 0}
        attempts.append(attempt)
        if not sql:
            attempt["error"] = "Модель не вернула SELECT-запрос"
        else:
            try:
                safe = validate(sql)
                attempt["sql"] = safe
                res = execute(safe)
                attempt["row_count"] = res.get("row_count", 0)
                if best is None or attempt["row_count"] > best.get("row_count", 0):
                    best = {**res, "sql": safe}
            except Exception as e:  # noqa: BLE001 — ошибка БД/проверки уходит модели на исправление
                attempt["error"] = str(e)[:800] or type(e).__name__
        if attempt["error"]:
            if fixes >= MAX_FIX:
                break
            fixes += 1
            prompt = _fix_prompt(base, sql or "(пусто)", attempt["error"])
            continue
        if attempt["row_count"] == 0 and not relaxed:
            relaxed = True
            prompt = _relax_prompt(base, attempt["sql"])
            continue
        break
    if best is None:
        last = attempts[-1] if attempts else {"sql": "", "error": "Поиск остановлен"}
        return {"error": last["error"], "rows": [], "columns": [], "row_count": 0, "sql": last["sql"], "attempts": attempts}
    note = f"Схема в промпте: {shown} из {total} таблиц" if shown < total else ""
    return {**best, "attempts": attempts, **({"note": note} if note else {})}
