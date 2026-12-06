"""
Генератор МПР (раздел «Генераторы событий») — тестовые мероприятия по риску в Sber911 через топики репликации ПКАП.

Повторяет ноутбук владельца «новый скрипт.ipynb» (отправка МПР из ПКАП), но с параметрами вместо констант.
Один запуск — цепочка сообщений в Kafka, строго по порядку (следующее — после подтверждения предыдущего):
  1. CMDB-топик: КЭ серверов (device2m1_911 / espd_receiver) — строка по шаблону на каждый связанный CI,
     tps_name = префикс сервера + 5-значный номер;
  2. CMDB-топик: связи сервер–ИР (t_sm_rdh_cirelationsm1_nrt / sberesm_receiver_nrt);
  3. МПР-топик: сама МПР (espd13_sbrisktaskm1 / espd_receiver) из выбранного примера — number = префикс + 8 цифр
     (на каждую строку data свой, по возрастанию), sb_service = CI тестируемой услуги;
  4. МПР-топик: связи МПР–КЭ (sbrelatedevicem1_cr / espd_receiver) — по сообщению на каждый номер МПР.
Тело каждого сообщения — JSON {table_name, table_schema, data:[…]}, ключ — случайный uuid, заголовков нет
(путь agent-in с JWT-заголовками генератору не нужен).

Примеры МПР (сценарии): встроенные SOWA и RHEL + загруженные пользователем (JSON-массив из файлов mpr_examples_*.json).
Корзины — сохранённые наборы: пример, услуга, ИР, связанные CI, префикс сервера; клик отправляет всю цепочку 1–4.
"""

from __future__ import annotations

import asyncio
import json
import random
import re
import uuid
from datetime import datetime
from typing import Any, Literal, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from backend.api.auth import require_superuser
from db import mpr_gen_store as store

router = APIRouter(dependencies=[Depends(require_superuser)])

MAX_CIS = 500                       # связанных CI за один запуск
MAX_ROWS = 50                       # строк МПР в одном примере
CI_RE = re.compile(r"^[A-Za-z0-9_.\-]{2,64}$")

MPR_TABLE = ("espd13_sbrisktaskm1", "espd_receiver")
SERVER_TABLE = ("device2m1_911", "espd_receiver")
RELATION_TABLE = ("t_sm_rdh_cirelationsm1_nrt", "sberesm_receiver_nrt")
MPR_RELATION_TABLE = ("sbrelatedevicem1_cr", "espd_receiver")

# КЭ сервера — как SERVER_TEMPLATE ноутбука; ФИО из групп убраны (в тестовых КЭ они не нужны).
SERVER_TEMPLATE: dict[str, Any] = {
    "logical_name": "CI08531315",
    "tps_comments1": None,
    "tps_name": "tslds-pprb00823",
    "display_name": "tslds-pprb00823 (CI08531315)",
    "hpc_device_type_rus": "Сервер",
    "type": "server",
    "sb_service_level": None,
    "itservice": False,
    "tps_service_description": "",
    "tps_information_category": "",
    "sb_service_man_name": "",
    "tps_own_coordinator_name": "",
    "tps_block": "",
    "tps_owner_name": "",
    "assignment": "Сопровождение и развитие АС Sber911",
    "subtype": "Виртуальный",
    "hpc_status": "Эксплуатируется",
    "environment": "Тестовый",
    "operating_system": "SberLinux 8",
    "tps_platform": "",
    "ip_address": "10.111.111.222",
    "tps_dns_name": "delta.sbrf.ru",
    "tps_cpu_count": None,
    "tps_ram_size": None,
    "tps_hdd_capacity": "",
    "operated_in_disb": True,
    "admin_group2_name": "SberInfra Группа администрирования Linux",
    "tps_placement": "ЦОД Сколково",
    "sb_servroom": "3.2",
    "sb_coord_rack": "Q59",
    "ctl_action": "I",
    "ctl_validfrom": "2025-11-19T05:39:40",
    "j_host_name": "",
    "j_purpose": "",
    "j_cluster_type": "",
    "j_network_security_area": "",
    "j_ alloc_infra_owner_ci": "",
    "sb_status": "",
    "j_parametrs": "",
    "sb_reliability_experts_wg_id": "ЭНРБ_СХ (00029952)",
    "group_id": "00029952",
}

SERVER_PREFIXES = [
    {"value": "tvlds-pprb", "label": "АС (tvlds-pprb)"},
    {"value": "tvldd-pprb", "label": "Инфраструктурная ИТ-услуга (tvldd-pprb)"},
]


# Сценарий МПР Change или Run. В сообщении ПКАП переключателя нет: сценарий задаёт сам пример МПР (решение владельца
# 06.12.2026), поэтому он хранится у примера и переназначается в UI. Встроенные SOWA → Change и RHEL → Run — условно.
SCENARIOS = ("change", "run")
Scenario = Literal["change", "run"]


def _mpr_row(**kw: Any) -> dict:
    """Строка espd13_sbrisktaskm1 — поля как во фрагменте mpr_examples_corax_sowa_2026-04-20.json."""
    row = {
        "number": "TEST_RSKT00000001",
        "sb_service": "CI00641491",
        "sb_service_name": "Тестируемая услуга",
        "status": "Открыто",
        "description": "",
        "action": "",
        "sb_phase": "Исполнение",
        "assignment": "Сопровождение и развитие АС Sber911",
        "risk_number": "",
        "category": "Уязвимость",
        "ci_stand": "CI06332747",
        "open_time": "2026-05-12 10:00:00.000",
        "plan_start": "2026-05-12 10:00:00.000",
        "plan_finish": "2026-06-30 18:00:00.000",
        "update_time": "2026-05-12 10:00:00.000",
        "close_time": None,
        "ctl_action": "I",
        "ctl_validfrom": "2026-05-12 10:00:00.000",
    }
    row.update(kw)
    return row


BUILTIN_EXAMPLES: list[dict] = [
    {
        "id": "builtin-sowa",
        "icon": "shield-alert",
        "scenario": "change",
        "message": {"table_name": MPR_TABLE[0], "table_schema": MPR_TABLE[1], "data": [_mpr_row(
            description="#Vulns Множественные уязвимости в SOWA (05.2026)",
            action=("Обновить SOWA до версии, закрывающей уязвимости из бюллетеня 05.2026, на всех серверах услуги.\n"
                    "1. Проверить текущую версию SOWA на серверах из списка связанных КЭ.\n"
                    "2. Согласовать окно работ с владельцем услуги и дежурной сменой.\n"
                    "3. Установить обновление из корпоративного репозитория, перезапустить службы SOWA.\n"
                    "4. Убедиться, что сканер уязвимостей больше не находит CVE из бюллетеня.\n"
                    "5. Приложить отчёт сканирования к МПР и перевести её в статус «Выполнено»."),
            risk_number="TEST_RSK_SOWA001")]},
    },
    {
        "id": "builtin-rhel",
        "icon": "server",
        "scenario": "run",
        "message": {"table_name": MPR_TABLE[0], "table_schema": MPR_TABLE[1], "data": [_mpr_row(
            description="#Vulns Уязвимости ядра и пакетов RHEL/Linux (05.2026)",
            action=("Установить обновления безопасности ОС (ядро, glibc, openssl) на серверах услуги.\n"
                    "1. Сверить версии пакетов с бюллетенем безопасности Linux 05.2026.\n"
                    "2. Обновить пакеты из корпоративного зеркала, при обновлении ядра — перезагрузить сервер в согласованное окно.\n"
                    "3. Проверить работоспособность приложений после перезагрузки.\n"
                    "4. Повторить сканирование и приложить результат к МПР."),
            risk_number="TEST_RSK_LINUX001")]},
    },
]


# ── Модели ───────────────────────────────────────────────────────────────────

class RunParams(BaseModel):
    """Что отправить: пример МПР и параметры цепочки (у корзины — свои)."""
    example_id: str = Field(..., min_length=1)
    service_ci: str = Field(..., min_length=2, max_length=64)
    ir_ci: str = Field(..., min_length=2, max_length=64)
    related_cis: list[str] = Field(..., min_length=1, max_length=MAX_CIS)
    server_prefix: str = Field(..., min_length=1, max_length=40)


class SettingsBody(BaseModel):
    kafka_connection_id: str = ""
    cmdb_topic: str = Field(..., min_length=1)
    mpr_topic: str = Field(..., min_length=1)
    partition: Optional[int] = Field(0, ge=0, le=1000)
    number_prefix: str = Field("TEST_RSKT", min_length=1, max_length=40)
    service_ci: str = ""
    ir_ci: str = ""
    server_prefix: str = "tvlds-pprb"
    related_cis: list[str] = Field(default_factory=list, max_length=MAX_CIS)
    server_template: dict[str, Any] = Field(default_factory=dict)


class ExamplesBody(BaseModel):
    """Примеры МПР: массив сообщений {table_name, table_schema, data:[…]} (как в mpr_examples_*.json) или одно сообщение."""
    examples: Any
    scenario: Scenario = "change"


class ExampleScenarioBody(BaseModel):
    scenario: Scenario


class BasketBody(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    icon: str = Field("shopping-basket", max_length=40)
    params: RunParams


# ── Примеры МПР ──────────────────────────────────────────────────────────────

def check_example(msg: Any, i: int = 1) -> dict:
    """Пример — сообщение ПКАП с непустым data из объектов; таблица по умолчанию — espd13_sbrisktaskm1."""
    if not isinstance(msg, dict):
        raise HTTPException(422, f"Пример {i}: должен быть JSON-объектом {{table_name, table_schema, data}}")
    data = msg.get("data")
    if not isinstance(data, list) or not data or not all(isinstance(r, dict) for r in data):
        raise HTTPException(422, f"Пример {i}: нет строк МПР в data")
    if len(data) > MAX_ROWS:
        raise HTTPException(422, f"Пример {i}: строк МПР больше {MAX_ROWS}")
    return {"table_name": str(msg.get("table_name") or MPR_TABLE[0]), "table_schema": str(msg.get("table_schema") or MPR_TABLE[1]),
            "data": data}


def example_view(ex: dict, builtin: bool, scenario: Optional[str] = None) -> dict:
    """Пример для интерфейса: сценарий, название (описание первой строки), номер риска, категория, число строк."""
    rows = ex["message"]["data"]
    scenario = scenario or ex.get("scenario")
    first = rows[0]
    desc = str(first.get("description") or "").strip()
    return {"id": ex["id"], "builtin": builtin, "icon": ex.get("icon") or "file",
            "scenario": scenario if scenario in SCENARIOS else "change",
            "name": desc or str(first.get("risk_number") or ex["id"]),
            "risk_number": str(first.get("risk_number") or ""), "category": str(first.get("category") or ""),
            "rows": len(rows), "message": ex["message"]}


def all_examples(data: dict) -> list[dict]:
    """Встроенные (сценарий можно переназначить — хранится в builtin_scenarios) и загруженные примеры."""
    over = data.get("builtin_scenarios") or {}
    return [example_view(e, True, over.get(e["id"])) for e in BUILTIN_EXAMPLES] + [example_view(e, False) for e in data.get("examples") or []]


def find_example(data: dict, eid: str) -> dict:
    ex = next((e for e in all_examples(data) if e["id"] == eid), None)
    if ex is None:
        raise HTTPException(422, "Примера МПР уже нет — выберите другой")
    return ex


# ── Сборка цепочки ───────────────────────────────────────────────────────────

def clean_cis(cis: list[str]) -> list[str]:
    """Связанные CI: без пробелов и повторов, порядок сохраняется; кривой код — ошибка с его значением."""
    out: list[str] = []
    for c in cis:
        c = str(c).strip()
        if not c or c in out:
            continue
        if not CI_RE.match(c):
            raise HTTPException(422, f"Связанный CI «{c[:40]}»: латиница, цифры, «_», «-», «.»")
        out.append(c)
    if not out:
        raise HTTPException(422, "Нет связанных CI")
    if len(out) > MAX_CIS:
        raise HTTPException(422, f"Связанных CI — не больше {MAX_CIS}")
    return out


def _ci(value: str, what: str) -> str:
    v = value.strip()
    if not CI_RE.match(v):
        raise HTTPException(422, f"{what}: латиница, цифры, «_», «-», «.», например CI00641491")
    return v


def build_chain(example: dict, params: RunParams, settings: dict, *, number_start: Optional[int] = None,
                server_ind: Optional[int] = None, now: Optional[datetime] = None,
                rng: Optional[random.Random] = None) -> list[dict]:
    """Сообщения одного запуска в порядке отправки: [{step, topic, table, schema, value, numbers}]."""
    rng = rng or random.Random()
    now = now or datetime.now()
    cis = clean_cis(params.related_cis)
    ir = _ci(params.ir_ci, "CI ИР")
    service = _ci(params.service_ci, "CI услуги")
    prefix = params.server_prefix.strip()
    num_prefix = (settings.get("number_prefix") or "TEST_RSKT").strip()
    number = rng.randrange(0, 999_999) if number_start is None else number_start
    ind = int(1000 * rng.random()) if server_ind is None else server_ind
    cmdb, mpr = settings["cmdb_topic"].strip(), settings["mpr_topic"].strip()
    iso = now.strftime("%Y-%m-%dT%H:%M:%S")
    espd = now.strftime("%Y-%m-%d %H:%M:%S.000")
    template = settings.get("server_template") or SERVER_TEMPLATE

    def server(i: int, ci: str) -> dict:
        name = f"{prefix}{ind + i:05d}"
        return {**template, "logical_name": ci, "tps_name": name, "display_name": f"{name} ({ci})", "ctl_validfrom": iso}

    out: list[dict] = [
        {"step": 1, "topic": cmdb, "table": SERVER_TABLE[0], "schema": SERVER_TABLE[1],
         "value": {"table_name": SERVER_TABLE[0], "table_schema": SERVER_TABLE[1], "data": [server(i, c) for i, c in enumerate(cis)]}},
        {"step": 2, "topic": cmdb, "table": RELATION_TABLE[0], "schema": RELATION_TABLE[1],
         "value": {"table_name": RELATION_TABLE[0], "table_schema": RELATION_TABLE[1], "data": [
             {"tps_related_cis": c, "logical_name": ir, "relationship_type": "Physical", "ctl_action": "I",
              "ctl_validfrom": iso, "relationship_name": f"{ir}-{c}"} for c in cis]}},
    ]
    msg = json.loads(json.dumps(example["message"]))
    numbers: list[str] = []
    for row in msg["data"]:
        row["number"] = f"{num_prefix}{number:08d}"
        row["sb_service"] = service
        numbers.append(row["number"])
        number += 1
    out.append({"step": 3, "topic": mpr, "table": msg["table_name"], "schema": msg["table_schema"], "value": msg, "numbers": numbers})
    for n in numbers:
        out.append({"step": 4, "topic": mpr, "table": MPR_RELATION_TABLE[0], "schema": MPR_RELATION_TABLE[1], "numbers": [n],
                    "value": {"table_name": MPR_RELATION_TABLE[0], "table_schema": MPR_RELATION_TABLE[1], "data": [
                        {"logical_name": c, "record_id": n, "ctl_action": "I", "ctl_validfrom": espd} for c in cis]}})
    return out


STEP_TITLE = {1: "КЭ серверов", 2: "Связи сервер–ИР", 3: "МПР", 4: "Связи МПР–КЭ"}


# ── Отправка ─────────────────────────────────────────────────────────────────

def send_chain(chain: list[dict], settings: dict) -> list[dict]:
    """По порядку, каждое — после подтверждения предыдущего (как future.get() в ноутбуке). Ошибка останавливает цепочку:
    без КЭ и связей МПР уйдёт «пустой», поэтому оставшиеся сообщения помечаются как не отправленные."""
    from agents.kafka_client import KafkaClient
    from backend.api.incident_gen import kafka_cfg
    cfg = kafka_cfg(settings)
    try:
        producer = KafkaClient._build_producer(cfg)
    except Exception as e:
        raise HTTPException(502, f"Kafka недоступна: {type(e).__name__}: {str(e)[:300]}")
    part = settings.get("partition")
    out: list[dict] = []
    failed = ""
    try:
        for m in chain:
            res = {"step": m["step"], "title": STEP_TITLE[m["step"]], "topic": m["topic"], "table": m["table"],
                   "rows": len(m["value"]["data"]), "numbers": m.get("numbers") or []}
            if failed:
                res["error"] = f"не отправлено: {failed}"
                out.append(res)
                continue
            key = str(uuid.uuid4())
            res["key"] = key
            kw: dict = {"value": json.dumps(m["value"], ensure_ascii=False).encode("utf-8"), "key": key.encode("utf-8")}
            if part is not None:
                kw["partition"] = int(part)
            try:
                meta = producer.send(m["topic"], **kw).get(timeout=15)
                res.update(offset=meta.offset, partition=meta.partition)
            except Exception as e:
                res["error"] = f"{type(e).__name__}: {str(e)[:300]}"
                failed = f"шаг {m['step']} ({STEP_TITLE[m['step']]}) с ошибкой"
            out.append(res)
    finally:
        try:
            producer.close(timeout=5)
        except Exception:
            pass
    return out


async def run_chain(params: RunParams, name: str) -> dict:
    data = store.read()
    settings = data["settings"]
    example = find_example(data, params.example_id)
    chain = build_chain(example, params, settings)
    results = await asyncio.to_thread(send_chain, chain, settings)
    run = {"id": store.new_id(), "at": store.stamp(), "name": name, "example": example["name"], "scenario": example["scenario"],
           "service_ci": params.service_ci.strip(), "ir_ci": params.ir_ci.strip(), "cis": len(chain[0]["value"]["data"]),
           "numbers": [n for m in chain if m["step"] == 3 for n in m["numbers"]], "results": results}
    store.update(lambda d: d.update(history=([run] + d["history"])[:store.HISTORY_MAX]))
    return run


# ── API ──────────────────────────────────────────────────────────────────────

def _state(data: dict) -> dict:
    return {"settings": data["settings"], "examples": all_examples(data), "baskets": data["baskets"],
            "serverTemplate": SERVER_TEMPLATE, "serverPrefixes": SERVER_PREFIXES}


@router.get("/api/mpr-gen/state")
def get_state() -> dict:
    return _state(store.read())


@router.put("/api/mpr-gen/settings")
def put_settings(body: SettingsBody) -> dict:
    s = body.model_dump()
    s["related_cis"] = clean_cis(s["related_cis"]) if s["related_cis"] else []
    for k in ("cmdb_topic", "mpr_topic", "number_prefix", "service_ci", "ir_ci", "server_prefix"):
        s[k] = s[k].strip()

    def fn(data: dict) -> dict:
        data["settings"] = {**data["settings"], **s}
        return data["settings"]
    return {"settings": store.update(fn)}


@router.post("/api/mpr-gen/examples")
def add_examples(body: ExamplesBody) -> dict:
    """Загрузить свои примеры: массив сообщений или одно. Повторы (тот же JSON) не добавляются."""
    raw = body.examples if isinstance(body.examples, list) else [body.examples]
    if not raw:
        raise HTTPException(422, "Пустой массив примеров")
    msgs = [check_example(m, i) for i, m in enumerate(raw, 1)]

    def fn(d: dict) -> int:
        have = {json.dumps(e["message"], sort_keys=True, ensure_ascii=False) for e in d["examples"]}
        added = 0
        for m in msgs:
            sig = json.dumps(m, sort_keys=True, ensure_ascii=False)
            if sig in have:
                continue
            have.add(sig)
            d["examples"].append({"id": store.new_id(), "icon": "file", "scenario": body.scenario, "message": m,
                                  "added_at": store.stamp()})
            added += 1
        return added
    added = store.update(fn)
    return {"added": added, "skipped": len(msgs) - added, "examples": all_examples(store.read())}


@router.patch("/api/mpr-gen/examples/{eid}")
def set_example_scenario(eid: str, body: ExampleScenarioBody) -> dict:
    """Перенести пример в другой сценарий (Change ↔ Run); корзины с этим примером переходят вместе с ним."""
    def fn(d: dict) -> None:
        if any(e["id"] == eid for e in BUILTIN_EXAMPLES):
            d.setdefault("builtin_scenarios", {})[eid] = body.scenario
            return
        ex = next((e for e in d["examples"] if e["id"] == eid), None)
        if ex is None:
            raise HTTPException(404, "Примера МПР уже нет")
        ex["scenario"] = body.scenario
    store.update(fn)
    return {"examples": all_examples(store.read())}


@router.delete("/api/mpr-gen/examples/{eid}")
def delete_example(eid: str) -> dict:
    if any(e["id"] == eid for e in BUILTIN_EXAMPLES):
        raise HTTPException(403, "Встроенный пример не удаляют")
    store.update(lambda d: d.update(examples=[e for e in d["examples"] if e["id"] != eid]))
    return {"examples": all_examples(store.read())}


@router.post("/api/mpr-gen/preview")
def preview(params: RunParams) -> dict:
    """Цепочка сообщений как есть (номера и сервера — пример, при отправке выбираются заново)."""
    data = store.read()
    chain = build_chain(find_example(data, params.example_id), params, data["settings"])
    return {"items": [{**m, "title": STEP_TITLE[m["step"]]} for m in chain]}


class SendBody(BaseModel):
    params: RunParams
    name: str = ""


@router.post("/api/mpr-gen/send")
async def send(body: SendBody) -> dict:
    return await run_chain(body.params, body.name or "Сценарий")


@router.get("/api/mpr-gen/history")
def history() -> dict:
    return {"history": store.read()["history"]}


@router.delete("/api/mpr-gen/history")
def clear_history() -> dict:
    store.update(lambda d: d.update(history=[]))
    return {"history": []}


def _basket_record(body: BasketBody, bid: str) -> dict:
    p = body.params.model_dump()
    p["related_cis"] = clean_cis(p["related_cis"])
    _ci(p["service_ci"], "CI услуги")
    _ci(p["ir_ci"], "CI ИР")
    find_example(store.read(), p["example_id"])
    return {"id": bid, "name": body.name.strip(), "icon": body.icon.strip() or "shopping-basket", "params": p,
            "updated_at": store.stamp()}


@router.post("/api/mpr-gen/baskets")
def add_basket(body: BasketBody) -> dict:
    rec = _basket_record(body, store.new_id())

    def fn(d: dict) -> list:
        d["baskets"].append(rec)
        return d["baskets"]
    return {"baskets": store.update(fn), "id": rec["id"]}


@router.put("/api/mpr-gen/baskets/{bid}")
def edit_basket(bid: str, body: BasketBody) -> dict:
    rec = _basket_record(body, bid)

    def fn(d: dict) -> list:
        idx = next((i for i, b in enumerate(d["baskets"]) if b.get("id") == bid), None)
        if idx is None:
            raise HTTPException(404, "Корзины уже нет")
        d["baskets"][idx] = rec
        return d["baskets"]
    return {"baskets": store.update(fn), "id": bid}


@router.delete("/api/mpr-gen/baskets/{bid}")
def delete_basket(bid: str) -> dict:
    def fn(d: dict) -> list:
        d["baskets"] = [b for b in d["baskets"] if b.get("id") != bid]
        return d["baskets"]
    return {"baskets": store.update(fn)}


@router.post("/api/mpr-gen/baskets/{bid}/send")
async def send_basket(bid: str) -> dict:
    basket = next((b for b in store.read()["baskets"] if b.get("id") == bid), None)
    if basket is None:
        raise HTTPException(404, "Корзины уже нет")
    return await run_chain(RunParams(**basket["params"]), basket.get("name") or "Корзина")
