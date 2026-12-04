"""
Просмотр Kafka — реестр подключений + снапшот последних N сообщений топика.

REST:
  GET    /api/kafka/connections            — список подключений (пароль маскирован)
  POST   /api/kafka/connections            — создать
  PUT    /api/kafka/connections/{id}        — изменить
  DELETE /api/kafka/connections/{id}        — удалить
  POST   /api/kafka/connections/{id}/test   — проверить подключение (список топиков)
  GET    /api/kafka/topics?connection_id=…  — все топики брокера
  POST   /api/kafka/messages                — последние N сообщений топика + серверный фильтр
  GET    /api/kafka/trace-templates         — шаблоны режима «Агент» (набор топиков для трассировки)
  POST   /api/kafka/trace-templates         — создать шаблон
  PUT    /api/kafka/trace-templates/{id}    — изменить шаблон
  DELETE /api/kafka/trace-templates/{id}    — удалить шаблон
  POST   /api/kafka/trace                   — запустить трассировку параметра (фоновая задача)
  GET    /api/kafka/trace/{job_id}          — прогресс, шаги агента и найденные сообщения
  POST   /api/kafka/trace/{job_id}/more     — дочитать топики (новые и более старые) и пройти цепочку заново
  POST   /api/kafka/trace/{job_id}/cancel   — остановить оставшуюся работу

Это снапшот (НЕ realtime): читаем последние `limit` записей и фильтруем на сервере.
Режим «Агент» — трассировка параметра по цепочке ключей связи (agents/kafka_trace.py): каждый топик
читается один раз, ошибка одного топика не скрывает остальные, задача живёт в памяти процесса
(бэкенд — один worker) и переживает закрытие раздела.
"""

from __future__ import annotations

import asyncio
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

from agents import kafka_trace
from agents.kafka_client import MAX_FETCH, KafkaClient
from backend.api.auth import get_current_user
from db.kafka_explorer_store import KafkaExplorerStore
from db.kafka_trace_templates_store import KafkaTraceTemplatesStore

router = APIRouter()


class ConnectionBody(BaseModel):
    name: str = ""
    bootstrap_servers: str = ""
    security_protocol: str = "PLAINTEXT"
    sasl_mechanism: str = ""
    sasl_username: str = ""
    sasl_password: str = ""
    ssl_cafile: str = ""
    ssl_certfile: str = ""
    ssl_keyfile: str = ""
    ssl_verify: bool = True
    default_limit: int = 50


class MessagesBody(BaseModel):
    connection_id: str
    topic: str
    limit: int = 50
    filter: str = ""


class TraceTemplateBody(BaseModel):
    name: Optional[str] = None
    connection_id: Optional[str] = None
    topics: Optional[list[str]] = None
    depth: Optional[int] = None
    link_keys: Optional[list[str]] = None
    max_hops: Optional[int] = None
    use_llm: Optional[bool] = None
    skill: Optional[str] = None


class TraceBody(BaseModel):
    connection_id: str
    topics: list[str]
    query: str
    depth: int = 500
    link_keys: list[str] = []
    max_hops: int = kafka_trace.DEFAULT_MAX_HOPS
    use_llm: bool = False
    skill: str = ""
    provider: str = ""
    model: str = ""


def _require_conn(conn_id: str) -> dict:
    conn = KafkaExplorerStore.get_connection(conn_id)
    if not conn:
        raise HTTPException(status_code=404, detail="Подключение не найдено")
    return conn


_matches = kafka_trace.matches


@router.get("/api/kafka/connections")
def list_connections() -> list[dict]:
    return KafkaExplorerStore.list_connections()


@router.post("/api/kafka/connections")
def create_connection(body: ConnectionBody) -> dict:
    if not body.bootstrap_servers.strip():
        raise HTTPException(status_code=400, detail="Укажите bootstrap servers (host:port)")
    return KafkaExplorerStore.create_connection(body.model_dump())


@router.put("/api/kafka/connections/{conn_id}")
def update_connection(conn_id: str, body: ConnectionBody) -> dict:
    updated = KafkaExplorerStore.update_connection(conn_id, body.model_dump())
    if not updated:
        raise HTTPException(status_code=404, detail="Подключение не найдено")
    return updated


@router.delete("/api/kafka/connections/{conn_id}")
def delete_connection(conn_id: str) -> dict:
    if not KafkaExplorerStore.delete_connection(conn_id):
        raise HTTPException(status_code=404, detail="Подключение не найдено")
    return {"status": "deleted"}


@router.post("/api/kafka/connections/{conn_id}/test")
async def test_connection(conn_id: str) -> dict:
    conn = _require_conn(conn_id)
    cfg = KafkaExplorerStore.to_kafka_cfg(conn)
    try:
        topics = await asyncio.to_thread(KafkaClient.list_topics, cfg)
        return {"status": "ok", "topics_count": len(topics)}
    except Exception as exc:  # noqa: BLE001 — показываем причину пользователю
        raise HTTPException(status_code=502, detail=f"Не удалось подключиться: {exc}")


@router.get("/api/kafka/topics")
async def get_topics(connection_id: str) -> dict:
    conn = _require_conn(connection_id)
    cfg = KafkaExplorerStore.to_kafka_cfg(conn)
    try:
        topics = await asyncio.to_thread(KafkaClient.list_topics, cfg)
        return {"topics": topics}
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=502, detail=f"Не удалось получить топики: {exc}")


@router.post("/api/kafka/messages")
async def get_messages(body: MessagesBody) -> dict:
    conn = _require_conn(body.connection_id)
    cfg = KafkaExplorerStore.to_kafka_cfg(conn)
    limit = max(1, min(int(body.limit or 50), MAX_FETCH))
    if not body.topic.strip():
        raise HTTPException(status_code=400, detail="Не выбран топик")
    try:
        messages = await asyncio.to_thread(KafkaClient.fetch_recent, body.topic, limit, cfg)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=502, detail=f"Ошибка чтения топика: {exc}")

    needle = (body.filter or "").strip()
    filtered = [m for m in messages if _matches(m, needle)] if needle else messages
    return {
        "topic": body.topic,
        "limit": limit,
        "scanned": len(messages),   # сколько последних сообщений просмотрено
        "matched": len(filtered),
        "messages": filtered,
    }


# ── Шаблоны режима «Агент» ────────────────────────────────────────────────────

@router.get("/api/kafka/trace-templates")
def list_trace_templates() -> list[dict]:
    return KafkaTraceTemplatesStore.list()


@router.post("/api/kafka/trace-templates")
def create_trace_template(body: TraceTemplateBody, request: Request) -> dict:
    data = body.model_dump()
    if not (data.get("name") or "").strip():
        raise HTTPException(status_code=400, detail="Укажите имя шаблона")
    if not [t for t in (data.get("topics") or []) if str(t).strip()]:
        raise HTTPException(status_code=400, detail="Выберите хотя бы один топик")
    user = get_current_user(request) or {}
    return KafkaTraceTemplatesStore.create(data, author=user.get("display_name") or user.get("login") or "")


@router.put("/api/kafka/trace-templates/{tpl_id}")
def update_trace_template(tpl_id: str, body: TraceTemplateBody) -> dict:
    data = body.model_dump()
    if data.get("topics") is not None and not [t for t in data["topics"] if str(t).strip()]:
        raise HTTPException(status_code=400, detail="Выберите хотя бы один топик")
    updated = KafkaTraceTemplatesStore.update(tpl_id, data)
    if not updated:
        raise HTTPException(status_code=404, detail="Шаблон не найден")
    return updated


@router.delete("/api/kafka/trace-templates/{tpl_id}")
def delete_trace_template(tpl_id: str) -> dict:
    if not KafkaTraceTemplatesStore.delete(tpl_id):
        raise HTTPException(status_code=404, detail="Шаблон не найден")
    return {"status": "deleted"}


# ── Трассировка (режим «Агент») ───────────────────────────────────────────────

_JOBS: dict[str, dict] = {}
_JOBS_LOCK = threading.Lock()
_JOBS_KEEP = 30                 # последние задачи в памяти; старые выбрасываются
_READ_WORKERS = 4               # параллельное чтение топиков — брокер не заваливаем


def _job_view(job: dict) -> dict:
    tr: Optional[kafka_trace.Trace] = job.get("trace")
    return {
        "id": job["id"], "status": job["status"], "query": job["query"], "error": job.get("error", ""),
        "started_at": job["started_at"], "finished_at": job.get("finished_at"),
        "topics": job["topics"],
        "steps": list(tr.steps) if tr else list(job.get("pre_steps", [])),
        "items": tr.result_items() if tr else [],
        "truncated": bool(tr and tr.truncated),
        "scanned": sum(len(v) for v in (job.get("cache") or {}).values()),
        "more_rounds": job.get("more_rounds", 0),
        "summary": job.get("summary", ""),
        "ai_summary": job.get("ai_summary", ""),
    }


def _llm_chooser(body: TraceBody):
    from agents.llm_client import LLMClient, Message

    def ask(prompt: str, max_tokens: int) -> str:
        llm = LLMClient(provider=body.provider)
        return llm.chat([Message(role="user", content=prompt)], temperature=0.1,
                        max_tokens=max_tokens, model=body.model).content

    def choose(ctx: dict) -> dict:
        return kafka_trace.parse_json_answer(ask(kafka_trace.chooser_prompt(body.skill, ctx), 1200))

    return choose, ask


def _trace_cache(job: dict, body: TraceBody, cancelled, live: bool = True) -> None:
    """Пройти цепочку по уже прочитанному (job["cache"]): при первом чтении и после «Дочитать».
    live=False — новый путь подменяет прежний только целиком: пока идёт поиск, виден последний результат."""
    cache = job["cache"]
    # порядок топиков — как выбрал пользователь (от него зависит цвет в чате)
    ordered = {t["topic"]: cache[t["topic"]] for t in job["topics"] if t["topic"] in cache}
    chooser, ask = _llm_chooser(body) if body.use_llm else (None, None)
    tr = kafka_trace.Trace(ordered, body.query, body.link_keys, body.max_hops, chooser=chooser, cancelled=cancelled)
    tr.steps.extend(job.get("pre_steps", []))
    if live:
        job["trace"] = tr
    failed = [t["topic"] for t in job["topics"] if t["status"] == "error"]
    if failed:
        tr.step("warn", f"Не прочитаны топики: {', '.join(failed)} — путь может быть неполным.")
    tr.run()
    job["trace"] = tr
    for t in job["topics"]:
        t["matched"] = sum(1 for it in tr.items.values() if it["topic"] == t["topic"])
    job["summary"] = tr.path_summary()
    job["ai_summary"] = ""
    if ask and tr.items and not cancelled():
        try:
            job["ai_summary"] = ask(kafka_trace.summary_prompt(body.skill, body.query, tr.result_items()), 800).strip()
        except Exception as exc:  # noqa: BLE001
            tr.step("warn", f"ИИ-слой не смог описать путь: {str(exc)[:160]}")


def _seen_ranges(msgs: list[dict]) -> dict[int, tuple[int, int]]:
    out: dict[int, tuple[int, int]] = {}
    for m in msgs:
        p, o = int(m.get("partition") or 0), int(m.get("offset") or 0)
        lo, hi = out.get(p, (o, o))
        out[p] = (min(lo, o), max(hi, o))
    return out


def _run_more(job: dict) -> None:
    """«Дочитать»: по каждому топику — новые после прочитанного и порция более старых; затем цепочка заново."""
    body: TraceBody = job["body"]
    cancelled = lambda: job["cancel"]  # noqa: E731
    cache: dict[str, list[dict]] = job["cache"]
    added: dict[str, int] = {}

    def read(row: dict) -> None:
        if cancelled():
            return
        topic = row["topic"]
        row.update(status="reading", error="")
        try:
            have = cache.get(topic, [])
            seen = {(int(m.get("partition") or 0), int(m.get("offset") or 0)) for m in have}
            more = [m for m in KafkaClient.fetch_more(topic, _seen_ranges(have), body.depth, job["cfg"])
                    if (int(m.get("partition") or 0), int(m.get("offset") or 0)) not in seen]
            cache[topic] = have + more
            added[topic] = len(more)
            row.update(status="done", scanned=len(cache[topic]))
        except Exception as exc:  # noqa: BLE001 — ошибка одного топика не скрывает остальные
            row.update(status="error", error=str(exc)[:300])

    try:
        before = len(job["trace"].items) if job.get("trace") else 0
        with ThreadPoolExecutor(max_workers=_READ_WORKERS) as pool:
            list(pool.map(read, job["topics"]))
        if cancelled():
            job["status"] = "cancelled"
            return
        job["more_rounds"] = job.get("more_rounds", 0) + 1
        got = ", ".join(f"{t} +{n}" for t, n in added.items())
        job.setdefault("pre_steps", []).append(
            {"kind": "info", "text": f"Дочитал ({job['more_rounds']}): {got or 'нового нет'}." if sum(added.values())
             else f"Дочитал ({job['more_rounds']}): новых сообщений в топиках нет — прочитано всё доступное."})
        _trace_cache(job, body, cancelled, live=False)
        diff = len(job["trace"].items) - before
        job["trace"].step("info", f"После дочитывания в пути {'+' if diff >= 0 else ''}{diff} сообщ."
                                  f" (всего {len(job['trace'].items)}).")
        job["status"] = "cancelled" if cancelled() else "done"
    except Exception as exc:  # noqa: BLE001
        job.update(status="error", error=str(exc)[:500])
    finally:
        job["finished_at"] = time.time()


def _run_trace(job: dict, body: TraceBody, cfg: dict) -> None:
    cancelled = lambda: job["cancel"]  # noqa: E731
    cache: dict[str, list[dict]] = {}

    def read(topic_row: dict) -> None:
        if cancelled():
            topic_row["status"] = "cancelled"
            return
        topic_row["status"] = "reading"
        try:
            msgs = KafkaClient.fetch_recent(topic_row["topic"], body.depth, cfg)
            cache[topic_row["topic"]] = msgs
            topic_row.update(status="done", scanned=len(msgs))
        except Exception as exc:  # noqa: BLE001 — ошибка одного топика не скрывает остальные
            topic_row.update(status="error", error=str(exc)[:300])

    try:
        with ThreadPoolExecutor(max_workers=_READ_WORKERS) as pool:
            list(pool.map(read, job["topics"]))
        if cancelled():
            job["status"] = "cancelled"
            return
        # порядок топиков — как выбрал пользователь (от него зависит цвет в чате)
        job["cache"] = cache
        job["body"] = body
        job["cfg"] = cfg
        _trace_cache(job, body, cancelled)
        job["status"] = "cancelled" if cancelled() else "done"
    except Exception as exc:  # noqa: BLE001
        job.update(status="error", error=str(exc)[:500])
    finally:
        job["finished_at"] = time.time()


@router.post("/api/kafka/trace")
def start_trace(body: TraceBody) -> dict:
    conn = _require_conn(body.connection_id)
    topics = list(dict.fromkeys(t.strip() for t in body.topics if t and t.strip()))
    if not topics:
        raise HTTPException(status_code=400, detail="Выберите хотя бы один топик")
    if len(body.query.strip()) < 3:
        raise HTTPException(status_code=400, detail="Параметр поиска — от 3 символов")
    body.depth = max(10, min(int(body.depth or 500), MAX_FETCH))
    job = {
        "id": uuid.uuid4().hex[:12], "status": "running", "query": body.query.strip(), "cancel": False,
        "started_at": time.time(),
        "topics": [{"topic": t, "status": "pending", "scanned": 0, "matched": 0, "error": ""} for t in topics],
        "pre_steps": [{"kind": "info", "text": f"Читаю последние {body.depth} сообщений в {len(topics)} топиках"
                                              f"{' · ИИ-слой включён' if body.use_llm else ''}."}],
    }
    with _JOBS_LOCK:
        _JOBS[job["id"]] = job
        for old in sorted(_JOBS.values(), key=lambda j: j["started_at"])[:-_JOBS_KEEP]:
            if old["status"] != "running":
                _JOBS.pop(old["id"], None)
    cfg = KafkaExplorerStore.to_kafka_cfg(conn)
    threading.Thread(target=_run_trace, args=(job, body, cfg), daemon=True, name=f"kafka-trace-{job['id']}").start()
    return {"job_id": job["id"]}


def _require_job(job_id: str) -> dict:
    job = _JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Трассировка не найдена (бэкенд перезапускался?)")
    return job


@router.get("/api/kafka/trace/{job_id}")
def get_trace(job_id: str) -> dict:
    return _job_view(_require_job(job_id))


@router.post("/api/kafka/trace/{job_id}/more")
def more_trace(job_id: str) -> dict:
    """Дочитать топики трассировки и пройти цепочку заново — та же задача, прежние сообщения остаются."""
    job = _require_job(job_id)
    if job["status"] == "running":
        raise HTTPException(status_code=409, detail="Трассировка ещё идёт")
    if "cache" not in job:
        raise HTTPException(status_code=409, detail="Дочитывать нечего: топики не были прочитаны")
    job.update(status="running", cancel=False, error="", finished_at=None)
    threading.Thread(target=_run_more, args=(job,), daemon=True, name=f"kafka-trace-more-{job_id}").start()
    return {"status": "running"}


@router.post("/api/kafka/trace/{job_id}/cancel")
def cancel_trace(job_id: str) -> dict:
    job = _require_job(job_id)
    job["cancel"] = True
    return {"status": "cancelling"}
