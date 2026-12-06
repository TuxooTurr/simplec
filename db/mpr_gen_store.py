"""
Генератор МПР: настройки, свои примеры МПР, корзины, история отправок.

Файл: data/mpr_gen.json (DATA_DIR, попадает в резервную копию). Встроенные примеры — в backend/api/mpr_gen.py,
здесь только загруженные пользователем. Персональных данных по умолчанию нет.
"""

import json
import os
import threading
from pathlib import Path
from typing import Any

from db.incident_gen_store import new_id, stamp  # noqa: F401 — общие id и время записи с генератором инцидентов
from db.paths import DATA_DIR

_FILE: Path = DATA_DIR / "mpr_gen.json"
_lock = threading.Lock()
HISTORY_MAX = 100

DEFAULT_SETTINGS: dict[str, Any] = {
    "kafka_connection_id": "ift-delta-default",     # подключение из «Просмотра Kafka» (брокеры ИФТ ПКАП delta)
    "cmdb_topic": "REPL.PKAP1173.911_CMDB",         # КЭ серверов и связи сервер–ИР
    "mpr_topic": "REPL.PKAP1173.911_MPR",           # МПР и связи МПР–КЭ
    "partition": 0,
    "number_prefix": "TEST_RSKT",                   # номер МПР = префикс + 8 цифр
    # Значения по умолчанию для формы и новых корзин — у каждой корзины свои.
    "service_ci": "CI00641491",                     # тестируемая услуга (sb_service)
    "ir_ci": "CI06332747",                          # ИР, к которому привязываются серверы
    "server_prefix": "tvlds-pprb",                  # tvlds-pprb — АС, tvldd-pprb — инфраструктурные ИТ-услуги
    "related_cis": [f"CI01{i}0666" for i in range(10, 50)],
    "server_template": {},                          # пусто — встроенный шаблон КЭ сервера
}


def _empty() -> dict:
    # builtin_scenarios: {id встроенного примера: "change" | "run"} — переназначенный сценарий.
    return {"settings": json.loads(json.dumps(DEFAULT_SETTINGS)), "examples": [], "baskets": [], "history": [],
            "builtin_scenarios": {}}


def _load() -> dict:
    if not _FILE.exists():
        return _empty()
    try:
        with open(_FILE, encoding="utf-8") as f:
            data = json.load(f)
    except (json.JSONDecodeError, OSError):
        return _empty()
    base = _empty()
    base.update({k: v for k, v in data.items() if k in base})
    base["settings"] = {**base["settings"], **(data.get("settings") or {})}
    return base


def _save(data: dict) -> None:
    _FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = _FILE.with_suffix(".json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, _FILE)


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
