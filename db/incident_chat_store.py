"""
Генератор чата по инциденту: настройки, счётчик номеров чатов, корзины, история — файл DATA_DIR/incident_chat.json.

Услуги (КЭ) — общие с генератором инцидентов (backend/api/incident_catalog.py + свои в incident_gen.json).
Ключ подписи JWT здесь не хранится: A2A_JWT_SECRET из окружения (agents/a2a_builder.py).
"""

from __future__ import annotations

import json
import os
import tempfile
import threading
import uuid
from datetime import datetime, timezone
from typing import Any

from db.paths import DATA_DIR

FILE = DATA_DIR / "incident_chat.json"
_lock = threading.RLock()
HISTORY_MAX = 100

DEFAULT_SETTINGS: dict[str, Any] = {
    "kafka_connection_id": "ift-delta-default",                 # подключение из «Просмотра Kafka»
    "topic": "agent-in",
    "partition": 0,
    "sender": "incident-import-service",                        # кто пишет агентам (как в ноутбуке)
    "assistant_agent": "sber.support_platform.assistant_agent",  # создаёт чат
    "channel_agent": "sber.support_platform.channel_agent",      # принимает инцидент на обработку
    "sender_id_aef": "CI00213821",
    "event_object_id": 10310666,
    "chat_title": "ТЕСТОВЫЙ ИНЦИДЕНТ {chat}-{inc}",
    "chat_description": "#### ТЕСТОВЫЙ ИНЦИДЕНТ {chat}-{inc}\nЧто-то пошло не так...",
    "wait_sec": 10,                                             # пауза: чат должен появиться до передачи инцидента
}


def _empty() -> dict:
    return {"settings": dict(DEFAULT_SETTINGS), "next_chat": 1, "baskets": [], "history": []}


def _load() -> dict:
    try:
        data = json.loads(FILE.read_text("utf-8"))
    except (OSError, ValueError):
        return _empty()
    base = _empty()
    if isinstance(data, dict):
        base.update({k: v for k, v in data.items() if k in base})
        base["settings"] = {**DEFAULT_SETTINGS, **(data.get("settings") or {})}
    return base


def _save(data: dict) -> None:
    FILE.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=FILE.parent, prefix=".incident_chat.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, FILE)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read() -> dict:
    with _lock:
        return _load()


def update(fn) -> Any:
    """Прочитать, изменить функцией fn(data) → результат, сохранить — под одной блокировкой."""
    with _lock:
        data = _load()
        out = fn(data)
        _save(data)
        return out


def chat_number(n: int) -> str:
    """Номер чата как в ноутбуке (IM00000029), но без поломки после 99: IM + 8 цифр."""
    return f"IM{n:08d}"


def reserve_chats(count: int) -> list[str]:
    """Следующие count номеров чатов; счётчик сдвигается сразу — повторная отправка номера не повторит."""
    def fn(d: dict) -> list[str]:
        start = max(1, int(d.get("next_chat") or 1))
        d["next_chat"] = start + count
        return [chat_number(start + i) for i in range(count)]
    return update(fn)


def new_id() -> str:
    return uuid.uuid4().hex[:12]


def stamp() -> str:
    return datetime.now(timezone.utc).isoformat()
