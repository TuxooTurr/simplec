"""
Генератор чата по инциденту (раздел «Генераторы событий», после генератора инцидентов).

Повторяет шаги 0 и 1 ноутбука test_agent_incident_request.ipynb, без его ошибок:
  0. ассистенту платформы (assistant_agent) — «Создай чат по инциденту»: заголовок чата с номером INC_NUM_FOR_CHAT;
  1. после паузы — канальному агенту (channel_agent) тот же contextId и инцидент с номером, который ввёл человек:
     агент берёт его на обработку и пишет в созданный чат.
Номер чата и номер инцидента на обработку — разные: первый выдаёт счётчик генератора (IM + 8 цифр, не ломается
после 99, как в ноутбуке), второй вводят в форме или берут из корзины. Чат и обработку связывает contextId —
у каждой КЭ свой (в ноутбуке шаг 2 уходил в общий CONTEXT_ID, а не в чат из цикла).

Сообщения — JSON-RPC A2A в топик agent-in с JWT-заголовками (agents/a2a_builder.a2a_headers). В данные инцидента не
попадают люди и телефоны из примера ноутбука. Услуги (КЭ) — общие с генератором инцидентов.
"""

from __future__ import annotations

import asyncio
import json
import random
import re
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from backend.api.auth import require_superuser
from db import incident_chat_store as store

router = APIRouter(dependencies=[Depends(require_superuser)])

MAX_CIS = 50
INC_RE = re.compile(r"^[A-Za-z]{2,5}\d{3,15}$")
DEFAULT_DESCRIPTION = "Тестовый инцидент для проверки агента обработки инцидентов"


# ── Модели ───────────────────────────────────────────────────────────────────

class SettingsBody(BaseModel):
    kafka_connection_id: str = ""
    topic: str = Field(..., min_length=1, max_length=200)
    partition: Optional[int] = Field(0, ge=0, le=1000)
    sender: str = Field(..., min_length=1, max_length=200)
    assistant_agent: str = Field(..., min_length=1, max_length=200)
    channel_agent: str = Field(..., min_length=1, max_length=200)
    sender_id_aef: str = Field("", max_length=64)
    event_object_id: int = Field(10310666, ge=0)
    chat_title: str = Field(..., min_length=1, max_length=255)
    chat_description: str = Field("", max_length=4000)
    wait_sec: int = Field(10, ge=0, le=300)
    next_chat: int = Field(1, ge=1, le=99_999_999)


class SendBody(BaseModel):
    cis: list[str] = Field(..., min_length=1, max_length=MAX_CIS)
    inc: str = Field("", max_length=32)
    description: str = Field("", max_length=20_000)
    process: bool = True              # False — только чат, без передачи инцидента агенту


class BasketBody(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    icon: str = Field("shopping-basket", max_length=40)
    cis: list[str] = Field(..., min_length=1, max_length=MAX_CIS)
    inc: str = Field("", max_length=32)            # пусто — номер из формы в момент отправки
    description: str = Field("", max_length=20_000)
    process: bool = True


class BasketSend(BaseModel):
    inc: str = Field("", max_length=32)            # номер из формы — если у корзины своего нет


# ── Проверки ─────────────────────────────────────────────────────────────────

def check_inc(inc: str, required: bool = True) -> str:
    inc = (inc or "").strip().upper()
    if not inc:
        if required:
            raise HTTPException(422, "Вставьте номер инцидента для обработки агентом, например IM0284587308")
        return ""
    if not INC_RE.match(inc):
        raise HTTPException(422, f"«{inc}» не похоже на номер инцидента: буквы и цифры, например IM0284587308 или INC0000905570")
    return inc


def services_for(cis: list[str]) -> list[dict]:
    """КЭ формы → услуги каталога генератора инцидентов, в порядке выбора, без повторов."""
    from backend.api import incident_catalog as cat
    known = {s["ci"]: s for s in cat.all_services()}
    out: list[dict] = []
    for ci in dict.fromkeys(c.strip() for c in cis if c and c.strip()):
        if ci not in known:
            raise HTTPException(422, f"КЭ {ci} нет в списке услуг — добавьте её в генераторе инцидентов")
        out.append(known[ci])
    if not out:
        raise HTTPException(422, "Выберите хотя бы одну услугу")
    return out


# ── Сборка сообщений ─────────────────────────────────────────────────────────

def render(template: str, values: dict[str, str]) -> str:
    return re.sub(r"\{(chat|inc|ci)\}", lambda m: values[m.group(1)], template)


def chat_message(settings: dict, ci: str, chat: str, inc: str, context_id: str) -> dict:
    """Шаг 0 ноутбука: ассистенту — «Создай чат по инциденту». Номер чата — в заголовке."""
    values = {"chat": chat, "inc": inc or "—", "ci": ci}
    event = {
        "configElement": ci,
        "messageText": "Создай чат по инциденту",
        "event": {
            "type": "incidentit",
            "title": render(settings["chat_title"], values)[:255],
            "status": "in_progress",
            "description": render(settings.get("chat_description") or "", values),
            "eventObjectId": int(settings.get("event_object_id") or 0),
        },
    }
    return {
        "jsonrpc": "2.0",
        "id": str(uuid.uuid4()),
        "method": "message/send",
        "params": {"message": {
            "role": "user",
            "parts": [{"text": json.dumps(event, ensure_ascii=False, indent=2), "kind": "text"}],
            "messageId": str(uuid.uuid4()),
            "contextId": context_id,
            "referenceTaskIds": [],
            "kind": "message",
        }},
    }


def process_message(service: dict, inc: str, context_id: str, description: str, now: Optional[datetime] = None) -> dict:
    """Шаг 1 ноутбука: канальному агенту — инцидент текстом и данными incidentit, тот же contextId, что у чата."""
    now = now or datetime.now(timezone.utc)
    stamp = now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"
    ci, name = service["ci"], service.get("name") or service["ci"]
    description = description.strip() or DEFAULT_DESCRIPTION
    text = (f"ИНЦИДЕНТ: {inc}\nПРИОРИТЕТ: Средний\nСТАТУС: В работе\nСОЗДАН: {stamp}\n"
            f"ИТ-УСЛУГА: ({ci}) {name}\nОПИСАНИЕ:\n{description}")
    data = {
        "id": random.randint(1000, 9_999_999),
        "smId": inc,
        "priority": "middle",
        "priorityName": "Средний",
        "priorityOrder": 2,
        "createDate": stamp,
        "updateDate": stamp,
        "configElement": {"smId": ci, "name": name},
        "status": "in_progress",
        "smStatus": "В работе",
        "priorityColor": "orange",
        "deadline": stamp,
        "incidentServiceLevel": True,
        "assignmentGroup": "DEVOPS-TEAM",
        "shortDescription": description,
        "technicalDescription": description,
        "fullDescription": description,
        "resolution": "",
        "incidentCause": "",
        "fullCause": "",
        "typeId": "TECHNICAL",
    }
    return {
        "jsonrpc": "2.0",
        "id": str(uuid.uuid4()),
        "method": "message/send",
        "params": {
            "message": {
                "contextId": context_id,
                "kind": "message",
                "role": "agent",
                "parts": [
                    {"kind": "text", "text": text},
                    {"kind": "data", "data": {"type": "incidentit", "value": json.dumps(data, ensure_ascii=False, indent=2)}},
                ],
                "messageId": str(uuid.uuid4()),
            },
            "metadata": {},
        },
    }


# ── Отправка ─────────────────────────────────────────────────────────────────

def _err(e: Exception) -> str:
    return f"{type(e).__name__}: {str(e)[:300]}"


def _send_phase(producer, settings: dict, items: list[tuple[dict, dict, list]]) -> list[dict]:
    """Отправить сообщения одним продюсером: [(строка результата, сообщение, заголовки)] → offset или ошибка."""
    topic, part = settings["topic"], settings.get("partition")
    futures: list[Any] = []
    for _, msg, headers in items:
        kw: dict = {"value": json.dumps(msg, ensure_ascii=False).encode("utf-8"),
                    "key": str(uuid.uuid4()).encode("utf-8"), "headers": headers}
        if part is not None:
            kw["partition"] = int(part)
        try:
            futures.append(producer.send(topic, **kw))
        except Exception as e:
            futures.append(e)
    try:
        producer.flush(timeout=30)
    except Exception:
        pass
    out = []
    for (row, _, _), fut in zip(items, futures):
        if isinstance(fut, Exception):
            out.append({"error": _err(fut)})
            continue
        try:
            meta = fut.get(timeout=15)
            out.append({"offset": meta.offset, "partition": meta.partition})
        except Exception as e:
            out.append({"error": _err(e)})
    return out


def run_send(settings: dict, services: list[dict], inc: str, description: str, process: bool,
             chats: list[str], sleep=time.sleep) -> list[dict]:
    """Чаты по всем КЭ → пауза wait_sec → инцидент на обработку в каждый успешно созданный чат."""
    from agents.a2a_builder import a2a_headers
    from agents.kafka_client import KafkaClient
    from backend.api.incident_gen import kafka_cfg

    cfg = kafka_cfg(settings)
    try:
        producer = KafkaClient._build_producer(cfg)
    except Exception as e:
        raise HTTPException(502, f"Kafka недоступна: {_err(e)}")
    aef = settings.get("sender_id_aef") or "CI00213821"
    rows = [{"ci": s["ci"], "name": s.get("name") or s["ci"], "chat": chat, "inc": inc if process else "",
             "context_id": f"{settings['sender']}#{uuid.uuid4()}"} for s, chat in zip(services, chats)]
    try:
        phase = [(r, chat_message(settings, r["ci"], r["chat"], inc, r["context_id"]),
                  a2a_headers(settings["sender"], settings["assistant_agent"], r["ci"], aef)) for r in rows]
        for r, res in zip(rows, _send_phase(producer, settings, phase)):
            r.update({f"chat_{k}": v for k, v in res.items()})
        ready = [(r, s) for r, s in zip(rows, services) if process and not r.get("chat_error")]
        if ready:
            sleep(max(0, int(settings.get("wait_sec") or 0)))
            phase = [(r, process_message(s, inc, r["context_id"], description),
                      a2a_headers(settings["sender"], settings["channel_agent"], r["ci"], aef)) for r, s in ready]
            for (r, _), res in zip(ready, _send_phase(producer, settings, phase)):
                r.update({f"process_{k}": v for k, v in res.items()})
        for r in rows:
            if process and r.get("chat_error"):
                r["process_error"] = "Не отправлен: чат не создан"
    finally:
        try:
            producer.close(timeout=5)
        except Exception:
            pass
    return rows


async def _send(services: list[dict], inc: str, description: str, process: bool, name: str) -> dict:
    settings = store.read()["settings"]
    chats = store.reserve_chats(len(services))
    rows = await asyncio.to_thread(run_send, settings, services, inc, description, process, chats)
    run = {"id": store.new_id(), "at": store.stamp(), "name": name, "topic": settings["topic"],
           "inc": inc if process else "", "process": process, "results": rows}
    store.update(lambda d: d.update(history=([run] + d["history"])[:store.HISTORY_MAX]))
    return run


# ── API ──────────────────────────────────────────────────────────────────────

def _state(d: dict) -> dict:
    return {"settings": {**d["settings"], "next_chat": d["next_chat"]}, "next_chat_number": store.chat_number(d["next_chat"]),
            "baskets": d["baskets"]}


@router.get("/api/incident-chat/state")
def get_state() -> dict:
    return _state(store.read())


@router.put("/api/incident-chat/settings")
def put_settings(body: SettingsBody) -> dict:
    def fn(d: dict) -> dict:
        values = body.model_dump()
        d["next_chat"] = values.pop("next_chat")
        d["settings"] = {**d["settings"], **values}
        return _state(d)
    return store.update(fn)


@router.post("/api/incident-chat/send")
async def send(body: SendBody) -> dict:
    inc = check_inc(body.inc, required=body.process)
    return await _send(services_for(body.cis), inc, body.description, body.process, "")


@router.get("/api/incident-chat/history")
def history() -> dict:
    return {"history": store.read()["history"]}


@router.delete("/api/incident-chat/history")
def clear_history() -> dict:
    store.update(lambda d: d.update(history=[]))
    return {"history": []}


def _basket(body: BasketBody, bid: str) -> dict:
    services_for(body.cis)
    return {"id": bid, "name": body.name.strip(), "icon": body.icon.strip() or "shopping-basket",
            "cis": list(dict.fromkeys(c.strip() for c in body.cis if c.strip())),
            "inc": check_inc(body.inc, required=False), "description": body.description, "process": body.process,
            "updated_at": store.stamp()}


@router.post("/api/incident-chat/baskets")
def add_basket(body: BasketBody) -> dict:
    rec = _basket(body, store.new_id())

    def fn(d: dict) -> list:
        d["baskets"].append(rec)
        return d["baskets"]
    return {"baskets": store.update(fn), "id": rec["id"]}


@router.put("/api/incident-chat/baskets/{bid}")
def edit_basket(bid: str, body: BasketBody) -> dict:
    rec = _basket(body, bid)

    def fn(d: dict) -> list:
        idx = next((i for i, b in enumerate(d["baskets"]) if b.get("id") == bid), None)
        if idx is None:
            raise HTTPException(404, "Корзины уже нет")
        d["baskets"][idx] = rec
        return d["baskets"]
    return {"baskets": store.update(fn), "id": bid}


@router.delete("/api/incident-chat/baskets/{bid}")
def delete_basket(bid: str) -> dict:
    def fn(d: dict) -> list:
        d["baskets"] = [b for b in d["baskets"] if b.get("id") != bid]
        return d["baskets"]
    return {"baskets": store.update(fn)}


@router.post("/api/incident-chat/baskets/{bid}/send")
async def send_basket(bid: str, body: BasketSend) -> dict:
    """Клик по корзине: её КЭ, номер инцидента — свой у корзины, иначе из формы. Номера чатов — новые."""
    basket = next((b for b in store.read()["baskets"] if b.get("id") == bid), None)
    if basket is None:
        raise HTTPException(404, "Корзины уже нет")
    process = bool(basket.get("process", True))
    inc = check_inc(basket.get("inc") or body.inc, required=process)
    return await _send(services_for(basket["cis"]), inc, basket.get("description") or "", process,
                       basket.get("name") or "Корзина")
