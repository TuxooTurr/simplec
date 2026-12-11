"""
Тестовая модель по этапам (методика Sber911-QA): планирование → утверждение человеком → генерация → проверка → правки.

Сессия — та же запись data/gen_sessions.json (GenSessionsStore), с kind="tm": готовую сессию открывает «История»
и выгружает прежний экспорт (cases, qa_doc). Работа идёт фоновой задачей и переживает уход со страницы;
экран опрашивает сессию.

Статусы (свои, чтобы старый экран генерации не принял их за свою «generating»):
  studying (фаза 0: источники + дайджест требований) → planning (+ автоответы на вопросы) → plan_ready (ждёт
  «Утвердить») → [db_study: изучение БД, если выбрано подключение «Тестовых данных»] → writing → reviewing → review_ready (замечания) → fixing → review_ready …
  → done («Принять»). Ошибка — error (повтор с того же этапа), отмена — cancelled.

REST:
  POST /api/tm/sessions                    — новая сессия: изучение требований, затем планирование
  GET  /api/tm/sessions/{id}               — сессия целиком
  POST /api/tm/sessions/{id}/approve       — утвердить план (с правками), ответы и подключение БД → [изучение БД] →
                                             генерация и проверка
  POST /api/tm/sessions/{id}/fix           — исправить отмеченные замечания
  POST /api/tm/sessions/{id}/recheck       — проверить набор ещё раз
  POST /api/tm/sessions/{id}/accept        — принять набор (done)
  POST /api/tm/sessions/{id}/retry         — повторить упавший этап
  POST /api/tm/sessions/{id}/cancel        — остановить
  POST /api/tm/sessions/{id}/attachments   — файл к ответу на вопрос плана (OpenAPI, docx, pdf, md, txt…)
  DELETE /api/tm/sessions/{id}/attachments/{aid} — убрать файл
  POST /api/tm/xml

Обрывы (таймаут вызова модели, 5xx моста, ответ не тем форматом) не роняют этап: работа сохраняется после каждого
вызова (кейс, страница карты, порция проверки, исправленная группа), и этап сам дозапускается с места обрыва —
повторяется только недоделанная часть. Таймаут одного вызова — у HTTP-клиента (llm_client, мост + запас), общий
бюджет этапа — STAGE_BUDGET. Исчерпан бюджет или ошибка не транзиентная (ключ, квота) — статус error, данные целы.
Автоответы и изучение БД — fail-open: их сбой не роняет генерацию (автоответов нет / db_note с причиной).
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from backend.api.auth import require_user
from pydantic import BaseModel, Field

from db.gen_sessions_store import GenSessionsStore

logger = logging.getLogger(__name__)
router = APIRouter()

_tasks: dict[str, asyncio.Task] = {}
# Модель зовём по одному запросу за раз: несколько задач в очереди не должны упираться в лимиты GigaChat.
_llm_gate: Optional[asyncio.Semaphore] = None

RUNNING = {"studying", "planning", "writing", "reviewing", "fixing", "db_study"}

# Автодозапуск этапа после обрыва: паузы между попытками (сек) и общий бюджет этапа. Тесты ставят паузы в ноль.
RESUME_DELAYS = (5, 10, 20, 40, 60, 60, 60, 60)
STAGE_BUDGET = 3 * 3600
RESTART_RESUMES = 3       # сколько раз подхватывать этап, прерванный перезапуском сервера


def _gate() -> asyncio.Semaphore:
    global _llm_gate
    if _llm_gate is None:
        _llm_gate = asyncio.Semaphore(1)
    return _llm_gate


def _store():
    return GenSessionsStore


def _get(sid: str) -> dict:
    s = _store().get_session(sid)
    if not s or s.get("kind") != "tm":
        raise HTTPException(status_code=404, detail="Сессия не найдена")
    return s


def _llm(provider: str):
    from agents.llm_client import LLMClient
    return LLMClient(provider=provider)


async def _call(fn, *args):
    async with _gate():
        return await asyncio.to_thread(fn, *args)


def _upd(sid: str, **fields):
    return _store().update_session(sid, **fields)


def _resumable(e: BaseException) -> bool:
    """Обрыв, после которого этап продолжается сам: транзиентная ошибка связи с моделью или ответ не тем форматом."""
    from agents.llm_client import LLMClient
    from agents.tm_pipeline import ModelFormatError
    return isinstance(e, ModelFormatError) or LLMClient.is_transient(e)


def _stage_fn(status: str, default):
    return {"studying": _do_study, "planning": _do_plan, "writing": _do_write, "reviewing": _do_review,
            "fixing": _do_fix, "db_study": _do_db_study}.get(status, default)


def _launch(sid: str, coro_fn):
    old = _tasks.pop(sid, None)
    if old and not old.done():
        old.cancel()

    async def runner():
        t0 = time.time()
        fn, attempt = coro_fn, 0
        try:
            while True:
                try:
                    await fn(sid)
                    break
                except asyncio.CancelledError:
                    raise
                except Exception as e:     # noqa: BLE001 — решаем ниже: дозапуск или ошибка
                    if not _resumable(e) or attempt >= len(RESUME_DELAYS) or time.time() - t0 > STAGE_BUDGET:
                        raise
                    attempt += 1
                    s = _store().get_session(sid) or {}
                    logger.warning("tm %s: обрыв на этапе %s, дозапуск %d: %s", sid, s.get("status"), attempt, e)
                    # Продолжаем тот этап, на котором оборвались (генерация могла уже перейти к проверке), с чекпоинта.
                    fn = _stage_fn(s.get("status", ""), coro_fn)
                    prog = s.get("progress") or {"current": 1, "total": 1, "name": ""}
                    _upd(sid, resumes=int(s.get("resumes") or 0) + 1, last_resume_reason=str(e)[:300],
                         progress={**prog, "resume": attempt,
                                   "note": "Связь с моделью прервалась — продолжаю с места остановки, готовое сохранено"})
                    await asyncio.sleep(RESUME_DELAYS[attempt - 1])
        except asyncio.CancelledError:
            _upd(sid, status="cancelled", progress=None)
            raise
        except Exception as e:     # noqa: BLE001 — показываем человеку текст ошибки модели или сети
            from agents.llm_client import LLMClient
            is_llm, msg = LLMClient.classify_error(e)
            logger.warning("tm %s: %s", sid, e)
            s = _store().get_session(sid) or {}
            _upd(sid, status="error", error=msg, error_is_llm=is_llm, failed_stage=s.get("status"), progress=None)
        finally:
            s = _store().get_session(sid)
            if s:
                _upd(sid, elapsed=int(s.get("elapsed", 0) + (time.time() - t0)))
            _tasks.pop(sid, None)

    _tasks[sid] = asyncio.create_task(runner())


# ── Этапы ───────────────────────────────────────────────────────────────────

SERVICE_MAP_URL = "https://confluence.sberbank.ru/pages/viewpage.action?pageId=25633370345"


_service_lock = threading.Lock()
_service_cache: tuple[float, str] = (0, "")


def _service_catalog():
    from backend.api.requirements import fetch_page
    from db.paths import MOCK
    if MOCK:
        return ""
    global _service_cache
    with _service_lock:
        expires, current = _service_cache
        if expires > time.monotonic():
            return current
        try:
            markdown = fetch_page(SERVICE_MAP_URL)["markdown"]
        except HTTPException:
            markdown = ""
        _service_cache = (time.monotonic() + (300 if markdown else 45), markdown)
        return markdown


PLAN_SOURCES_LIMIT = 400_000   # символов источников планирования: больше — уже не модель фичи, а выгрузка пространства


async def _do_study(sid: str):
    """Фаза 0: источники требования (один раз) → дайджест порциями с чекпоинтом digest_draft → планирование."""
    from agents import tm_pipeline as tm
    s = _get(sid)
    _upd(sid, status="studying", error=None)
    if not s.get("sources_ready"):
        await _plan_sources(sid, s)
        s = _get(sid)
    requirement = s["requirement"]
    draft = s.get("digest_draft") or {}
    if draft.get("key") != tm.digest_draft(requirement)["key"]:
        draft = tm.digest_draft(requirement)
    llm = _llm(s["provider"])
    while not draft.get("done"):
        k, n = int(draft.get("part") or 0), int(draft.get("parts") or 1)
        _upd(sid, progress={"current": k + 1, "total": n, "name": f"Изучение требований: порция {k + 1} из {n}"})
        draft = await _call(tm.digest_next, llm, requirement, s["feature"], draft)
        _upd(sid, digest_draft=draft)
    _upd(sid, digest=tm.digest_merge(draft.get("chunks") or []), digest_draft=None, progress=None)
    await _do_plan(sid)


async def _auto_answers(sid: str, s: dict, plan: dict) -> dict:
    """Вопросы плана, закрытые текстом требований. Fail-open: любой сбой — пусто, планирование не падает."""
    from agents import tm_pipeline as tm
    questions = plan.get("questions") or []
    if not questions:
        return {}
    try:
        _upd(sid, progress={"current": 1, "total": 1, "name": "Поиск ответов на вопросы в требованиях"})
        return await _call(tm.auto_answers, _llm(s["provider"]), questions, tm.digest_text(s.get("digest")),
                           s["requirement"])
    except Exception as e:     # noqa: BLE001 — автоответы только ускоряют утверждение
        logger.warning("tm %s: автоответы не получены: %s", sid, e)
        return {}


async def _do_plan(sid: str):
    from agents import tm_pipeline as tm
    from db.requirements_store import RequirementsStore
    s = _get(sid)
    _upd(sid, status="planning", error=None)
    folders = RequirementsStore.list_folders()
    structure = tm.structure_text(folders)
    if not s.get("sources_ready"):
        await _plan_sources(sid, s)
        s = _get(sid)
    # Карта — страницами (по PLAN_PAGE_ROWS строк) и порциями требований; черновик в сессии — чекпоинт.
    requirement = s["requirement"]
    draft = s.get("plan_draft") or {}
    if draft.get("key") != tm.plan_draft(requirement)["key"]:
        draft = tm.plan_draft(requirement)
    llm = _llm(s["provider"])
    while not draft.get("done"):
        rows = len(tm._known_names(draft.get("pages") or []))
        _upd(sid, progress={"current": int(draft.get("part") or 0) + 1, "total": int(draft.get("parts") or 1),
                            "name": f"Карта сценариев: строк {rows}" + (f" · порция требований {int(draft.get('part') or 0) + 1}"
                                                                      if (draft.get("parts") or 1) > 1 else "")})
        draft = await _call(tm.plan_next, llm, requirement, s["feature"], s.get("platforms", "W"), s.get("place") or [],
                            structure, draft, tm.digest_text(s.get("digest")), s.get("target_range") or "")
        _upd(sid, plan_draft=draft)
    plan = tm.plan_merge(draft, s.get("place") or [], s["feature"], folders)
    _upd(sid, plan=plan, plan_draft=None)
    auto = await _auto_answers(sid, s, plan)
    _upd(sid, status="plan_ready", auto_answers=auto, progress=None)


async def _plan_sources(sid: str, s: dict):
    """Требование + связанные страницы, макеты и справочник сервисов → поле requirement (один раз за сессию)."""
    from agents import tm_pipeline as tm
    from agents.pixso_mcp import design_context, source_links
    from backend.api.requirements import linked_context
    from urllib.parse import urlsplit

    base = s.get("base_requirement", s["requirement"])
    links = list(dict.fromkeys([*s.get("source_links", []), *source_links(base)]))
    design = [u for u in links if urlsplit(u).hostname == "pixso.design.sber.ru"]
    confluence = [u for u in links if u not in design]
    unsupported = [u for u in confluence if urlsplit(u).scheme != "https" or
                   urlsplit(u).hostname != "confluence.sberbank.ru"]
    if unsupported:
        raise ValueError("Поддерживаются ссылки на узлы Pixso и страницы корпоративного Confluence.")
    dsl, used_design = await design_context(design, s.get("source_owner", ""))
    linked, used_docs, errors = await asyncio.to_thread(linked_context, confluence, 8000) if confluence else ("", [], [])
    if errors:
        raise ValueError("\n".join(errors))
    mapped = await asyncio.to_thread(_service_catalog)
    index = {**tm.service_index(tm.ke_table()), **tm.service_index(mapped)}
    selected_service = {name.casefold() for name in s.get("microservices", [])}
    if len(mapped) > 10000:
        lines = mapped.splitlines()
        relevant = [line for line in lines if any(name in line.casefold() for name in selected_service)]
        mapped = "\n".join(relevant or lines)[:10000]
    mapping = f"\n\n=== СПРАВОЧНИК КЭ → МИКРОСЕРВИС → АС ===\n{SERVICE_MAP_URL}\n{mapped}" if mapped else ""
    services = s.get("microservices") or []
    service_info = "\nМикросервисы задачи (ST): " + ", ".join(services) if services else ""
    requested = s.get("version_hint", "")
    version = f"\nОбласть проверки, выбранная пользователем: {requested}\n" if requested else ""
    context = dsl + linked + mapping
    intro = version + service_info
    # Прежний потолок 32 500 символов ронял планирование большой модели. Теперь большие источники идут порциями
    # (tm.plan_next), кейсу и арбитру — относящиеся к ним фрагменты (tm.fit_text); остаётся только защита от выгрузки.
    if len(context) + len(base) > PLAN_SOURCES_LIMIT:
        raise ValueError("Источники больше 400 000 символов — это уже не одна фича. Уточните страницы и узлы макетов.")
    requirement = intro + context + "\n\n=== ИСХОДНОЕ ТРЕБОВАНИЕ ===\n" + base if context or intro else base
    used = used_design + [doc["url"] for doc in used_docs]
    _upd(sid, requirement=requirement, source_links_used=used, service_catalog_live=bool(mapped), service_index=index,
         sources_ready=True)


async def _do_write(sid: str):
    from agents import tm_pipeline as tm
    s = _get(sid)
    plan, answers = s["plan"], s.get("answers") or {}
    llm = _llm(s["provider"])
    materials = _materials(s)
    rows = plan["scenarios"]
    done = {c.get("plan_id") for c in s.get("cases") or []}
    cases = [c for c in s.get("cases") or [] if c.get("plan_id") in {r["id"] for r in rows}]
    _upd(sid, status="writing", error=None)
    for i, row in enumerate(rows):
        if row["id"] in done:
            continue
        _upd(sid, progress={"current": i + 1, "total": len(rows), "name": row["name"][:80]})
        c = await _call(tm.case, llm, row, plan, s["requirement"], s["feature"], answers, materials, s.get("db_map"))
        cases.append(tm.set_service_metadata(c, row, s.get("service_index") or {}, s.get("microservices") or []))
        order = {r["id"]: k for k, r in enumerate(rows)}
        cases.sort(key=lambda x: order.get(x.get("plan_id"), 999))
        _upd(sid, cases=cases)
    _upd(sid, progress=None)
    await _do_review(sid)


def _db_connection(conn_id: str) -> Optional[dict]:
    from db.testdata_connections import TestDataConnectionsStore
    return TestDataConnectionsStore.get_connection(conn_id) if conn_id else None


def _introspect(conn_cfg: dict, stop: dict) -> dict:
    """Живая интроспекция JDBC (минуты на большой базе) — в потоке; stop["flag"] прерывает обход."""
    from backend.api.db_connector import get_db_connection, introspect_schema
    conn, _driver = get_db_connection(conn_cfg)
    try:
        return introspect_schema(conn, cancelled=lambda: stop["flag"])
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001 — закрытие не должно скрывать результат
            pass


async def _db_schema(sid: str, conn_id: str) -> tuple[dict, str]:
    """Схема подключения: кэш «Тестовых данных», нет кэша — живая интроспекция (результат кэшируется обратно).
    Сбой — не ошибка сессии: пустая схема и причина (db_note)."""
    from backend.api.db_connector import IntrospectCancelled, describe_db_error
    from db.testdata_connections import TestDataConnectionsStore
    conn_cfg = _db_connection(conn_id)
    if not conn_cfg:
        return {}, "Подключение к БД удалено из «Тестовых данных»"
    schema = conn_cfg.get("cached_schema") or {}
    if schema:
        return schema, ""
    stop = {"flag": False}
    _upd(sid, progress={"current": 1, "total": 1, "name": "Изучение БД: чтение схемы базы (интроспекция JDBC)"})
    try:
        schema = await asyncio.to_thread(_introspect, conn_cfg, stop)
    except asyncio.CancelledError:
        stop["flag"] = True
        raise
    except IntrospectCancelled:
        return {}, "интроспекция остановлена"
    except Exception as e:     # noqa: BLE001 — fail-open: кейсы пишутся без блока БД
        try:
            reason = describe_db_error(e)
        except Exception:      # noqa: BLE001
            reason = str(e)
        logger.warning("tm %s: схема БД не получена: %s", sid, reason)
        return {}, (str(reason) or type(e).__name__)[:300]
    if schema:
        TestDataConnectionsStore.update_cached_schema(conn_id, schema)
    return schema, ""


def _session_db_ids(s: dict) -> list[str]:
    """Подключения сессии: список db_connection_ids, у старых сессий — одно db_connection_id."""
    ids = [str(x).strip() for x in (s.get("db_connection_ids") or []) if str(x).strip()]
    return ids or ([s["db_connection_id"]] if s.get("db_connection_id") else [])


async def _db_schemas(sid: str, conn_ids: list[str]) -> tuple[dict, str]:
    """Схемы нескольких подключений одной картой. У нескольких БД таблица подписана именем подключения
    («[Имя БД] схема.таблица») — модель видит, в какой базе искать. Сбой одной БД не отменяет остальные."""
    if len(conn_ids) <= 1:
        return await _db_schema(sid, conn_ids[0] if conn_ids else "")
    merged: dict = {}
    notes: list[str] = []
    for cid in conn_ids:
        cfg = _db_connection(cid) or {}
        name = str(cfg.get("display_name") or cfg.get("db_name") or cid)
        schema, reason = await _db_schema(sid, cid)
        if reason:
            notes.append(f"{name}: {reason}")
        for table, cols in (schema or {}).items():
            merged[f"[{name}] {table}"] = cols
    return merged, "; ".join(notes)[:300]


async def _do_db_study(sid: str):
    """Изучение БД: строки карты батчами ↔ живая схема (чекпоинт db_map_draft) → db_map → генерация."""
    from agents import tm_pipeline as tm
    s = _get(sid)
    _upd(sid, status="db_study", error=None)
    note = s.get("db_note") or ""
    schema, reason = await _db_schemas(sid, _session_db_ids(s))
    if reason:
        note = reason
    rows = (s.get("plan") or {}).get("scenarios") or []
    schema_txt = tm.db_schema_text(schema)
    if not schema_txt:
        _upd(sid, db_map=None, db_map_draft=None, db_note=note or "Схема базы пуста — кейсы пишутся без блока БД",
             progress=None)
        await _do_write(sid)
        return
    draft = s.get("db_map_draft") or {}
    if draft.get("key") != tm.db_map_key(rows, schema_txt):
        draft = tm.db_map_draft(rows, schema_txt)
    llm = _llm(s["provider"])
    try:
        while not draft.get("done") and rows:
            _upd(sid, progress={"current": len(draft.get("parts") or []) + 1, "total": int(draft.get("total") or 1),
                                "name": "Изучение БД: сопоставление строк карты со схемой" + (f" ({note})" if note else "")})
            draft = await _call(tm.db_study_next, llm, rows, s["feature"], schema_txt, draft)
            _upd(sid, db_map_draft=draft)
    except Exception as e:     # noqa: BLE001
        if _resumable(e):
            raise              # обрыв связи с моделью — этап продолжится с чекпоинта
        logger.warning("tm %s: изучение БД прервано: %s", sid, e)
        note = f"Изучение БД прервано: {e}"[:300]
    _upd(sid, db_map=tm.db_map_merge(draft.get("parts") or []) or None, db_map_draft=None, db_note=note or None,
         progress=None)
    await _do_write(sid)


async def _do_review(sid: str):
    from agents import tm_pipeline as tm
    s = _get(sid)
    llm = _llm(s["provider"])
    cases = s.get("cases") or []
    materials = _materials(s)
    key = tm.review_key(cases)
    draft = s.get("review_draft") or {}
    if draft.get("key") != key:
        draft = {"key": key, "parts": []}
    limit = int(draft.get("limit") or tm.REVIEW_BATCH_CHARS)
    if "done" not in draft:   # черновик до 09.12.2026: число готовых порций при прежнем размере → число проверенных кейсов
        draft["done"] = sum(len(b) for b in tm.review_batches(cases)[:len(draft["parts"])])
    _upd(sid, status="reviewing", error=None)
    # Порции кейсов — отдельные вызовы; готовые ответы порций в review_draft переживают обрыв и дозапуск.
    while True:
        batches = tm.review_batches(cases, limit, draft["done"])
        if not batches:
            break
        batch = batches[0]
        n, total = len(draft["parts"]) + 1, len(draft["parts"]) + len(batches)
        prog = {"current": n, "total": total,
                "name": "Проверка набора" + (f": кейсы {batch[0] + 1}–{batch[-1] + 1} из {len(cases)}" if total > 1 else "")}
        if limit < tm.REVIEW_BATCH_CHARS:
            prog["note"] = "Модель не успела ответить на большую порцию — проверяю меньшими"
        _upd(sid, progress=prog)
        try:
            part = await _call(tm.review_part, llm, s["requirement"], s["feature"], s["plan"], cases, batch, n, total,
                               materials)
        except Exception as e:     # noqa: BLE001 — решение о дозапуске принимает _launch, здесь только уменьшаем порцию
            if _resumable(e) and limit > tm.REVIEW_MIN_CHARS and len(batch) > 1:
                _upd(sid, review_draft={**draft, "limit": max(tm.REVIEW_MIN_CHARS, limit // 2)})
            raise
        draft = {**draft, "parts": [*draft["parts"], part], "done": batch[-1] + 1}
        _upd(sid, review_draft=draft)
    rev = tm.review_merge(draft["parts"], cases)
    prev = (s.get("review") or {}).get("remarks") or []
    rev["fixed"] = [r for r in prev if r.get("status") == "fixed"]
    # Документ QA при генерации кейсов больше не пишется (решение владельца 29.11.2026): он ведётся в «Данных»
    # по требованиям и версиям, а отдельный вызов модели здесь только удлинял генерацию.
    _upd(sid, review=rev, review_draft=None, status="review_ready", progress=None)


async def _do_fix(sid: str):
    from agents import tm_pipeline as tm
    s = _get(sid)
    rev = s.get("review") or {}
    picked = [r for r in rev.get("remarks", []) if r.get("status") == "picked"]
    llm = _llm(s["provider"])
    materials = _materials(s)
    cases = list(s.get("cases") or [])
    _upd(sid, status="fixing", error=None)
    groups: dict[str, list[dict]] = {}
    for r in picked:
        groups.setdefault(r.get("case") or f"__new__{r['id']}", []).append(r)
    for n, (cname, rs) in enumerate(groups.items(), 1):
        _upd(sid, progress={"current": n, "total": len(groups), "name": cname if not cname.startswith("__new__") else "Новый кейс"})
        target = next((c for c in cases if c.get("name") == cname), None)
        new = await _call(tm.fix, llm, target, rs, s["plan"], s["requirement"], s["feature"], s.get("answers") or {},
                          materials, s.get("db_map"))
        row = next((r for r in s["plan"]["scenarios"] if r["id"] == (target or {}).get("plan_id")), {})
        new = tm.set_service_metadata(new, row, s.get("service_index") or {}, s.get("microservices") or [])
        if target:
            # Папки набора правил человек — исправленный кейс остаётся там, куда его положили.
            keep = {"folder": target["folder"]} if s.get("folders_edited") and target.get("folder") else {}
            cases[cases.index(target)] = {**new, "plan_id": target.get("plan_id", ""), **keep}
        else:
            cases.append(new)
        ids = {r["id"] for r in rs}
        rev["remarks"] = [{**r, "status": "fixed"} if r["id"] in ids else r for r in rev.get("remarks", [])]
        _upd(sid, cases=cases, review=rev)
    _upd(sid, status="review_ready", progress=None)


# ── Файлы к ответам на вопросы ──────────────────────────────────────────────
# Модель просит OpenAPI, ТЗ, выгрузку — в поле ответа такое не вставить. Файл разбирается тем же парсером, что и
# загрузка требований (agents/file_parser.py: PDF и DOCX — в Markdown), текст лежит рядом с сессиями, в сессии —
# только описание. Генерация, проверка и правки получают содержимое (tm.materials_block — фрагменты по теме кейса).

ATTACH_MAX_FILES = 20
ATTACH_MAX_CHARS = 400_000    # символов текста одного файла (OpenAPI крупного сервиса — 100–300 тыс.)


def _attach_dir(sid: str):
    from db.paths import DATA_DIR
    return DATA_DIR / "tm_attachments" / "".join(ch for ch in sid if ch.isalnum() or ch in "-_")


def _materials(s: dict) -> list[dict]:
    """Приложенные файлы сессии с текстом: [{"name", "question_id", "question", "text"}]. Пропавший файл пропускаем."""
    questions = {q["id"]: q.get("question", "") for q in (s.get("plan") or {}).get("questions", [])}
    out = []
    for a in s.get("attachments") or []:
        try:
            text = (_attach_dir(s["id"]) / f"{a['id']}.txt").read_text(encoding="utf-8")
        except OSError:
            logger.warning("tm %s: нет текста вложения %s", s["id"], a.get("name"))
            continue
        out.append({"name": a.get("name", ""), "question_id": a.get("question_id", ""),
                    "question": questions.get(a.get("question_id", ""), ""), "text": text})
    return out


@router.post("/api/tm/sessions/{sid}/attachments")
async def add_attachment(sid: str, question_id: str = Form(...), file: UploadFile = File(...)) -> dict:
    import uuid
    from agents.file_parser import parse_file, validate_file
    s = _get(sid)
    if s["status"] != "plan_ready":
        raise HTTPException(status_code=409, detail="Файлы прикладываются к ответам до утверждения плана")
    if question_id not in {q["id"] for q in (s.get("plan") or {}).get("questions", [])}:
        raise HTTPException(status_code=422, detail="Вопрос не найден — обновите страницу")
    attachments = list(s.get("attachments") or [])
    if len(attachments) >= ATTACH_MAX_FILES:
        raise HTTPException(status_code=422, detail=f"Не больше {ATTACH_MAX_FILES} файлов на сессию")
    name = (file.filename or "файл").replace("/", "_").replace("\\", "_")[:200]
    data = await file.read()
    try:
        validate_file(data, name)
        text = await asyncio.to_thread(parse_file, data, name, True)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception:      # noqa: BLE001 — битый файл: человеку понятный текст, подробности в лог
        logger.exception("tm %s: не разобран файл %s", sid, name)
        raise HTTPException(status_code=400, detail=f"Не удалось прочитать «{name}»: файл повреждён или защищён")
    text = (text or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail=f"В «{name}» нет текста")
    aid = uuid.uuid4().hex[:12]
    folder = _attach_dir(sid)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / f"{aid}.txt").write_text(text[:ATTACH_MAX_CHARS], encoding="utf-8")
    attachments.append({"id": aid, "question_id": question_id, "name": name, "size": len(data),
                        "chars": min(len(text), ATTACH_MAX_CHARS), "truncated": len(text) > ATTACH_MAX_CHARS})
    return _upd(sid, attachments=attachments)


@router.delete("/api/tm/sessions/{sid}/attachments/{aid}")
def remove_attachment(sid: str, aid: str) -> dict:
    s = _get(sid)
    if s["status"] != "plan_ready":
        raise HTTPException(status_code=409, detail="Файлы меняются до утверждения плана")
    attachments = [a for a in s.get("attachments") or [] if a.get("id") != aid]
    try:
        (_attach_dir(sid) / f"{''.join(ch for ch in aid if ch.isalnum())}.txt").unlink(missing_ok=True)
    except OSError:
        pass
    return _upd(sid, attachments=attachments)


# ── API ─────────────────────────────────────────────────────────────────────

class TaskMeta(BaseModel):
    key: str
    summary: str = ""
    project: str = ""
    reqNames: list[str] = []
    dataPath: list[str] = []


class StartBody(BaseModel):
    requirement: str = Field(min_length=1)
    feature: str = Field(min_length=1, max_length=200)
    provider: str = Field(min_length=1)
    platforms: str = "W"
    source: str = "free"                 # free | data | task
    place: list[str] = []                # место в дереве «Данных», если известно (документ, задача)
    task: Optional[TaskMeta] = None
    source_links: list[str] = Field(default_factory=list, max_length=24)
    document_ids: list[str] = Field(default_factory=list, max_length=100)
    version_hint: str = Field(default="", max_length=300)
    microservices: list[str] = Field(default_factory=list, max_length=30)
    batch: str = ""                      # очередь по задачам — общая метка
    target_range: str = Field(default="", max_length=200)   # «Целевое число кейсов», например «15–20»
    ke: str = Field(default="", max_length=200)             # КЭ фичи из справочника, например «Инцидент ИТ [CI04663751]»


def _target_range(value: str) -> str:
    from agents.prompt_guard import sanitize_input
    text = " ".join((value or "").split())
    if not text:
        return ""
    checked = sanitize_input(text)
    if checked.get("blocked"):
        raise HTTPException(status_code=422, detail="Целевое число кейсов не прошло проверку безопасности")
    text = " ".join(str(checked.get("text") or "").split())
    if len(text) > 40:
        raise HTTPException(status_code=422, detail="Целевое число кейсов — не длиннее 40 символов, например «15–20»")
    return text


def _ke_choice(value: str) -> str:
    """КЭ фичи из выпадающего списка формы: одна строка без переводов строк, проверенная prompt_guard."""
    from agents.prompt_guard import sanitize_input
    text = " ".join((value or "").split())
    if not text:
        return ""
    checked = sanitize_input(text)
    if checked.get("blocked"):
        raise HTTPException(status_code=422, detail="КЭ не прошла проверку безопасности")
    return " ".join(str(checked.get("text") or "").split())[:200]


@router.post("/api/tm/sessions")
async def start(body: StartBody, user=Depends(require_user)) -> dict:
    from agents.prompt_guard import sanitize_input
    from db.requirements_store import RequirementsStore

    docs = [RequirementsStore.get_requirement(doc_id) for doc_id in dict.fromkeys(body.document_ids)]
    if any(not doc for doc in docs):
        raise HTTPException(422, "Одно из требований удалено из «Данных». Выберите источники заново.")
    if body.source == "task" and not any((doc.get("text") or doc.get("qa_doc") or "").strip() for doc in docs):
        raise HTTPException(422, "Для задачи нужно прикрепить непустое требование из «Данных».")
    folders = {f["id"]: f for f in RequirementsStore.list_folders()}
    place = []
    selected = next((doc["folder_id"] for doc in docs if doc.get("folder_id") in folders), "")
    seen = set()
    while selected in folders and selected not in seen:
        seen.add(selected)
        current = folders[selected]
        place.insert(0, current["name"].replace("/", "-"))
        selected = current["parent_id"]
    # Название фичи — как его задал человек (можно своё, даже если документ выбран из «Данных»): оно идёт в имена
    # кейсов. Блок и раздел — из дерева «Данных»; последний уровень места — папка фичи, она получает то же название.
    feature = body.feature.strip() or (place[-1] if place else "")
    if place and feature:
        place[-1] = feature.replace("/", "-")
    req = sanitize_input(body.requirement)
    if req.get("blocked"):
        raise HTTPException(status_code=422, detail="Входные данные не прошли проверку безопасности")
    target_range = _target_range(body.target_range)
    ke = _ke_choice(body.ke)
    if ke:
        # Выбранная КЭ идёт в текст требования: её видят все этапы (план, кейсы, арбитр) без отдельных параметров.
        req["text"] = (f"{req['text'].rstrip()}\n\n=== КЭ ФИЧИ (выбрал пользователь) ===\n"
                       f"Основная КЭ кейсов: {ke}. АС и сервисы бери из её строки приложения Б; другую КЭ ставь, "
                       f"только если требование прямо относит проверку к другому сервису.\n")
    s = _store().create_session({"requirement": req["text"], "feature": sanitize_input(feature)["text"].strip(),
                                 "depth": "tm", "provider": body.provider, "platform": body.platforms})
    s = _upd(s["id"], kind="tm", status="studying", target_range=target_range, ke=ke, digest=None, digest_draft=None,
             platforms=body.platforms if body.platforms in ("W", "M", "W и M") else "W",
             source=body.source, place=place or ([p.strip() for p in body.place if p.strip()] if not docs else []),
             base_requirement=req["text"], source_owner=user["login"],
             source_links=list(dict.fromkeys([*body.source_links, *(link for doc in docs for link in doc.get("design_links", []))])),
             version_hint=body.version_hint.strip(), microservices=body.microservices,
             task=body.task.model_dump() if body.task else None, batch=body.batch,
             plan=None, answers={}, review=None, progress=None, failed_stage=None)
    _launch(s["id"], _do_study)
    return s


@router.get("/api/tm/sessions/{sid}")
async def get(sid: str) -> dict:
    s = _get(sid)
    if s.get("status") in RUNNING and sid not in _tasks:
        # Бэкенд перезапускался посреди этапа — задача потеряна, но готовое сохранено в сессии: подхватываем этап
        # с чекпоинта. Повторяющийся обрыв (сервер падает на этом этапе) — после RESTART_RESUMES уже ошибка.
        n = int(s.get("restart_resumes") or 0)
        if n < RESTART_RESUMES:
            _upd(sid, restart_resumes=n + 1)
            _launch(sid, _stage_fn(s["status"], _do_write))
            return _get(sid)
        s = _upd(sid, status="error", error="Этап прерван перезапуском сервера — нажмите «Повторить»",
                 failed_stage=s.get("status"), progress=None)
    return s


@router.get("/api/tm/batches/{batch}")
async def batch_sessions(batch: str) -> list[dict]:
    out = []
    for summary in _store().list_sessions(limit=50):
        if summary.get("kind") == "tm" and summary.get("batch") == batch:
            out.append(await get(summary["id"]))
    return out


class ApproveBody(BaseModel):
    plan: dict
    answers: dict = {}
    db_connection_id: str = Field(default="", max_length=100)   # пусто — без этапа «Изучение БД»
    # Несколько подключений «Тестовых данных» сразу; db_connection_id оставлен для старых клиентов.
    db_connection_ids: list[str] = Field(default_factory=list, max_length=20)


ANSWER_LIMIT = 2200


def merge_answers(auto: dict, user: dict) -> dict:
    """Ответы на вопросы плана: база — автоответы модели, поверх — непустые ответы человека. Автоответ, который
    человек не заменил, несёт цитату: «{answer} (из требований: «{quote}»)»."""
    out: dict = {}
    for qid, a in (auto or {}).items():
        if isinstance(a, dict) and str(a.get("answer") or "").strip():
            answer, quote = str(a["answer"]).strip(), str(a.get("quote") or "").strip()
            out[str(qid)] = (f"{answer} (из требований: «{quote}»)" if quote else answer)[:ANSWER_LIMIT]
    for qid, v in (user or {}).items():
        text = str(v if v is not None else "").strip()
        if not text:
            continue
        auto_answer = str(((auto or {}).get(str(qid)) or {}).get("answer") or "").strip()
        if auto_answer and text == auto_answer:
            continue                     # человек оставил автоответ как есть — сохраняем его с цитатой
        out[str(qid)] = text[:ANSWER_LIMIT]
    return out


@router.post("/api/tm/sessions/{sid}/approve")
async def approve(sid: str, body: ApproveBody) -> dict:
    from agents import tm_pipeline as tm
    from db.requirements_store import RequirementsStore
    s = _get(sid)
    if s["status"] != "plan_ready":
        raise HTTPException(status_code=409, detail="План уже утверждён или ещё не готов")
    chosen_place = [str(p).strip() for p in body.plan.get("place", []) if str(p).strip()]
    # Папки при утверждении — как их оставил человек: без привязки к списку folders, который предложила модель.
    # Место: путь до раздела + папка фичи (существующая в «Данных» — её имя, иначе новая).
    plan = tm.normalize_plan({**body.plan, "folders": []}, s.get("place") or chosen_place, s["feature"],
                             RequirementsStore.list_folders())
    if not plan["scenarios"]:
        raise HTTPException(status_code=422, detail="В карте нет ни одного кейса")
    db_ids = list(dict.fromkeys(x.strip() for x in [body.db_connection_id, *body.db_connection_ids] if x and x.strip()))
    if any(not _db_connection(x) for x in db_ids):
        raise HTTPException(status_code=422, detail="Подключение к БД не найдено — выберите из списка")
    s = _upd(sid, plan=plan, answers=merge_answers(s.get("auto_answers") or {}, body.answers), cases=[], qa_doc="",
             review=None, review_draft=None, place=plan["place"], db_connection_id=db_ids[0] if db_ids else "",
             db_connection_ids=db_ids, db_map=None, db_map_draft=None, db_note=None)
    if db_ids:
        _launch(sid, _do_db_study)
        return _upd(sid, status="db_study")
    _launch(sid, _do_write)
    return _upd(sid, status="writing")


class FixBody(BaseModel):
    remark_ids: list[str]


@router.post("/api/tm/sessions/{sid}/fix")
async def fix(sid: str, body: FixBody) -> dict:
    s = _get(sid)
    if s["status"] != "review_ready":
        raise HTTPException(status_code=409, detail="Сейчас исправлять нечего")
    rev = s.get("review") or {}
    ids = set(body.remark_ids)
    rev["remarks"] = [{**r, "status": "picked"} if r["id"] in ids and r.get("status") != "fixed" else r for r in rev.get("remarks", [])]
    if not any(r.get("status") == "picked" for r in rev["remarks"]):
        raise HTTPException(status_code=422, detail="Отметьте замечания, которые исправить")
    _upd(sid, review=rev)
    _launch(sid, _do_fix)
    return _upd(sid, status="fixing")


@router.post("/api/tm/sessions/{sid}/recheck")
async def recheck(sid: str) -> dict:
    s = _get(sid)
    if s["status"] not in ("review_ready", "done"):
        raise HTTPException(status_code=409, detail="Проверять пока нечего")
    _launch(sid, _do_review)
    return _upd(sid, status="reviewing")


@router.post("/api/tm/sessions/{sid}/accept")
def accept(sid: str) -> dict:
    s = _get(sid)
    if s["status"] != "review_ready":
        raise HTTPException(status_code=409, detail="Принять можно после проверки")
    return _upd(sid, status="done")


@router.post("/api/tm/sessions/{sid}/retry")
async def retry(sid: str) -> dict:
    s = _get(sid)
    if s["status"] not in ("error", "cancelled"):
        raise HTTPException(status_code=409, detail="Повторять нечего")
    stage = s.get("failed_stage") or "planning"
    _upd(sid, restart_resumes=0)
    if stage == "studying":
        _launch(sid, _do_study)
        return _upd(sid, status="studying", error=None)
    if stage == "planning" or not s.get("plan"):
        _launch(sid, _do_plan)
        return _upd(sid, status="planning", error=None)
    if stage == "plan_ready":
        return _upd(sid, status="plan_ready", error=None)
    fn = {"writing": _do_write, "reviewing": _do_review, "fixing": _do_fix, "db_study": _do_db_study}.get(stage, _do_write)
    _launch(sid, fn)
    return _upd(sid, status=stage, error=None)


@router.post("/api/tm/sessions/{sid}/cancel")
def cancel(sid: str) -> dict:
    s = _get(sid)
    t = _tasks.pop(sid, None)
    if t and not t.done():
        t.cancel()
    return _upd(sid, status="cancelled", failed_stage=s.get("status") if s.get("status") in RUNNING else s.get("failed_stage"),
                error="Остановлено", progress=None)


class FolderOp(BaseModel):
    op: str = Field(pattern="^(create|rename|move|move_folder|delete|rename_case|delete_case)$")
    path: str = Field(default="", max_length=1000)     # rename, move_folder, delete
    parent: str = Field(default="", max_length=1000)   # create; пусто — в корне «Новая ТМ»
    name: str = Field(default="", max_length=150)      # create, rename, rename_case
    to: str = Field(default="", max_length=1000)       # move, move_folder (пусто — корень)
    cases: list[int] = Field(default_factory=list, max_length=500)   # move; rename_case и delete_case — один номер


@router.post("/api/tm/sessions/{sid}/folders")
def edit_folders(sid: str, body: FolderOp) -> dict:
    """Размещение принятого набора до выгрузки (единственное место правки): папки — создать, переименовать,
    перетащить, удалить (содержимое поднимается выше); кейсы — перетащить, переименовать, удалить.
    Правка сохраняется в сессии — по ней собираются и XML, и отправка в Zephyr (там только предпросмотр)."""
    from agents import tm_pipeline as tm
    s = _get(sid)
    if s.get("status") != "done":
        raise HTTPException(status_code=409, detail="Папки правятся у принятого набора")
    try:
        cases, extra, place = tm.apply_folder_op(s.get("cases") or [], s.get("extra_folders") or [],
                                                 s.get("place") or [], body.model_dump())
    except tm.FolderError as e:
        raise HTTPException(status_code=422, detail=str(e))
    plan = {**s["plan"], "place": place} if s.get("plan") else s.get("plan")
    return _upd(sid, cases=cases, extra_folders=extra, place=place, plan=plan, folders_edited=True)


# ── Готовый XML ─────────────────────────────────────────────────────────────

TEAM = "Базовые сервисы (00G10021)"   # команда из вводных методики; АС, домен, крит и папка — у каждого кейса свои
ROOT = "Новая ТМ"


class XmlBody(BaseModel):
    ids: list[str] = Field(min_length=1)
    project: str = "SBER911"
    only: dict[str, list[int]] = {}      # отмеченные кейсы сессии (номера по порядку); нет записи — все


@router.post("/api/tm/xml")
def build_xml(body: XmlBody) -> dict:
    """XML без окна настроек экспорта: всё нужное уже есть в кейсах. Файл на сессию (для предпросмотра в модели
    по задачам) и общий файл на скачивание — кейсы всех сессий подряд, id без повторов."""
    from agents.layered_generator import LayeredGenerator
    from backend.api.generation import _dict_to_tc
    project = (body.project or "SBER911").strip().upper()
    gen = LayeredGenerator(None)
    files, all_cases, all_extra = [], [], []
    for sid in body.ids:
        s = _get(sid)
        if s.get("status") != "done":
            raise HTTPException(status_code=409, detail=f"Набор «{s.get('feature')}» ещё не принят")
        raw = s.get("cases") or []
        if sid in body.only:
            keep = set(body.only[sid])
            raw = [c for i, c in enumerate(raw) if i in keep]
        cases = [_dict_to_tc(c) for c in raw]
        if not cases:
            continue
        extra = s.get("extra_folders") or []
        xml = gen.cases_to_xml(cases, project=project, team=TEAM, folder=ROOT, extra_folders=extra)
        all_extra.extend(extra)
        files.append({"id": sid, "feature": s.get("feature", ""), "task": (s.get("task") or {}).get("key", ""), "xml": xml})
        all_cases.extend(cases)
    if not all_cases:
        raise HTTPException(status_code=422, detail="В наборах нет кейсов")
    return {"files": files, "xml": files[0]["xml"] if len(files) == 1 else gen.cases_to_xml(all_cases, project=project, team=TEAM, folder=ROOT, extra_folders=all_extra)}
