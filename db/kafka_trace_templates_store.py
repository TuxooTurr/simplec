"""
Шаблоны режима «Агент» в «Просмотре Kafka»: подключение + набор топиков + глубина поиска
+ правила трассировки (ключи связи, число прыжков, навык для ИИ-слоя).

Пользователь один раз собирает нужный набор топиков, сохраняет шаблоном и дальше только вводит
параметр (contextId, номер заявки…) в строку чата. Шаблоны общие для всех пользователей Shark —
как и сами Kafka-подключения. Файл: DATA_DIR/kafka_trace_templates.json (входит в резервную копию
раздела «Просмотр Kafka» по префиксу `kafka_`).
"""

from __future__ import annotations

import json
import threading
import uuid
from datetime import datetime, timezone
from typing import Optional

from db.paths import DATA_DIR

_FILE = DATA_DIR / "kafka_trace_templates.json"
_LOCK = threading.Lock()

MAX_TOPICS = 20
DEPTH_MIN, DEPTH_MAX, DEPTH_DEFAULT = 10, 5000, 500
HOPS_MAX, HOPS_DEFAULT = 8, 4
SKILL_MAX = 4000


def _clean_topics(raw) -> list[str]:
    """Уникальные непустые имена в исходном порядке — порядок задаёт цвет топика в чате."""
    out: list[str] = []
    for t in raw or []:
        name = str(t or "").strip()
        if name and name not in out:
            out.append(name)
    return out[:MAX_TOPICS]


def _clean_keys(raw) -> list[str]:
    out: list[str] = []
    for k in raw or []:
        name = str(k or "").strip()
        if name and name not in out:
            out.append(name)
    return out[:30]


def _clean_hops(raw) -> int:
    try:
        return max(0, min(int(raw), HOPS_MAX))
    except (TypeError, ValueError):
        return HOPS_DEFAULT


def _clean_depth(raw) -> int:
    try:
        return max(DEPTH_MIN, min(int(raw), DEPTH_MAX))
    except (TypeError, ValueError):
        return DEPTH_DEFAULT


class KafkaTraceTemplatesStore:

    @staticmethod
    def _load() -> list[dict]:
        if not _FILE.exists():
            return []
        try:
            with open(_FILE, encoding="utf-8") as f:
                data = json.load(f)
            return data if isinstance(data, list) else []
        except (json.JSONDecodeError, OSError):
            return []

    @staticmethod
    def _save(items: list[dict]) -> None:
        _FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp = _FILE.with_suffix(".json.tmp")
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(items, f, ensure_ascii=False, indent=2)
        tmp.replace(_FILE)

    @classmethod
    def list(cls) -> list[dict]:
        return cls._load()

    @classmethod
    def create(cls, data: dict, author: str = "") -> dict:
        now = datetime.now(timezone.utc).isoformat()
        item = {
            "id": uuid.uuid4().hex[:12],
            "name": str(data.get("name", "")).strip() or "Шаблон",
            "connection_id": str(data.get("connection_id", "")).strip(),
            "topics": _clean_topics(data.get("topics")),
            "depth": _clean_depth(data.get("depth", DEPTH_DEFAULT)),
            "link_keys": _clean_keys(data.get("link_keys")),
            "max_hops": _clean_hops(data.get("max_hops", HOPS_DEFAULT)),
            "use_llm": bool(data.get("use_llm", True)),
            "skill": str(data.get("skill") or "")[:SKILL_MAX],
            "created_by": author,
            "created_at": now,
            "updated_at": now,
        }
        with _LOCK:
            items = cls._load()
            items.append(item)
            cls._save(items)
        return item

    @classmethod
    def update(cls, tpl_id: str, data: dict) -> Optional[dict]:
        with _LOCK:
            items = cls._load()
            for it in items:
                if it.get("id") != tpl_id:
                    continue
                if data.get("name") is not None:
                    it["name"] = str(data["name"]).strip() or it.get("name") or "Шаблон"
                if data.get("connection_id") is not None:
                    it["connection_id"] = str(data["connection_id"]).strip()
                if data.get("topics") is not None:
                    it["topics"] = _clean_topics(data["topics"])
                if data.get("depth") is not None:
                    it["depth"] = _clean_depth(data["depth"])
                if data.get("link_keys") is not None:
                    it["link_keys"] = _clean_keys(data["link_keys"])
                if data.get("max_hops") is not None:
                    it["max_hops"] = _clean_hops(data["max_hops"])
                if data.get("use_llm") is not None:
                    it["use_llm"] = bool(data["use_llm"])
                if data.get("skill") is not None:
                    it["skill"] = str(data["skill"])[:SKILL_MAX]
                it["updated_at"] = datetime.now(timezone.utc).isoformat()
                cls._save(items)
                return it
        return None

    @classmethod
    def delete(cls, tpl_id: str) -> bool:
        with _LOCK:
            items = cls._load()
            rest = [it for it in items if it.get("id") != tpl_id]
            if len(rest) == len(items):
                return False
            cls._save(rest)
        return True
