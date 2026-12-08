"""
Свои строки справочника «КЭ — сервисы» для генерации тестовой модели — файл DATA_DIR/ke_services.json.

Базовая таблица — agents/tm_rules/ke-services.md (рабочий вход генератора, в репозитории, здесь не правится).
Строка отсюда с тем же кодом КЭ заменяет строку файла, остальные дописываются (agents/tm_pipeline.ke_table).
Справочник КЭ брони стендов (db/ke_store.py) — другой: там только имена КЭ, без сервисов.

Запись — целиком, через временный файл: оборванная запись не оставит битый JSON.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
import threading

from db.ke_store import ke_key
from db.paths import DATA_DIR

FILE = DATA_DIR / "ke_services.json"
_lock = threading.RLock()

_SERVICE_RE = re.compile(r"^[a-z][a-z\d]*(?:-[a-z\d]+)+$")


def normalize(title: str, services: list[str] | str) -> dict:
    """{title, services}; title с кодом CI, сервисы — kebab-case без повторов. Ошибка — ValueError с текстом для человека."""
    title = " ".join(str(title or "").split())
    if not ke_key(title).startswith("ci"):
        raise ValueError("Укажите КЭ с кодом, например «Чат [CI04510531]»")
    m = re.search(r"\bCI\d+\b", title, re.I)
    if m and f"[{m.group(0).upper()}]" not in title:
        title = (title[:m.start()].rstrip(" ([") + f" [{m.group(0).upper()}]").strip()
    raw = services if isinstance(services, list) else re.split(r"[\s,;]+", str(services or ""))
    out: list[str] = []
    for s in raw:
        s = str(s).strip().strip(",;").lower()
        if not s:
            continue
        if not _SERVICE_RE.match(s):
            raise ValueError(f"«{s}» не похоже на имя сервиса (латиница через дефис, например chat-web-gate)")
        if s not in out:
            out.append(s)
    if not out:
        raise ValueError("Укажите хотя бы один сервис")
    return {"title": title, "services": out}


def load() -> list[dict]:
    with _lock:
        try:
            data = json.loads(FILE.read_text("utf-8"))
        except (OSError, ValueError):
            return []
        rows = []
        for r in data if isinstance(data, list) else []:
            try:
                rows.append(normalize(r.get("title", ""), r.get("services") or []))
            except (ValueError, AttributeError):
                continue
        return rows


def _save(rows: list[dict]) -> None:
    FILE.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=FILE.parent, prefix=".ke_services.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(rows, f, ensure_ascii=False, indent=2)
        os.replace(tmp, FILE)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def upsert(title: str, services: list[str] | str) -> list[dict]:
    """Добавить строку; строка с тем же кодом КЭ заменяется."""
    row = normalize(title, services)
    with _lock:
        rows = [r for r in load() if ke_key(r["title"]) != ke_key(row["title"])]
        rows.append(row)
        _save(rows)
        return rows


def remove(title_or_code: str) -> list[dict]:
    key = ke_key(title_or_code if re.search(r"ci", title_or_code, re.I) else f"CI{title_or_code}")
    with _lock:
        rows = [r for r in load() if ke_key(r["title"]) != key]
        _save(rows)
        return rows
