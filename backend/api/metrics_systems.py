"""
Услуги и метрики Генератора метрик: создание, правка, удаление, запуск и остановка, предпросмотр формы.
Форма метрики сохраняется одним запросом: описание + значения, базовая линия, пороги, здоровье (MetricConfigBody).
"""

import hashlib
import re
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.orm import Session

from db.postgres import get_db
from db.metrics_models import (
    TestSystem, TestMetric, GenerationLog,
)

from backend.api.metrics_builder import (
    BaselineConfigUpdate, HealthConfigUpdate, ThresholdsConfigUpdate, ValuesConfigUpdate,
    apply_baseline, apply_health, apply_thresholds, apply_values,
    check_baseline, check_health, check_thresholds, check_values, iso_utc,
)

router = APIRouter()

CI_RE = re.compile(r"^CI\d{8}$")


# ── Helpers ──────────────────────────────────────────────────────────────────

def _check_ci(ci: str, field: str):
    if not CI_RE.match(ci):
        raise HTTPException(400, f"{field} должен быть формата CI + 8 цифр (например CI05084264)")


def _compute_hash(it_service_ci: str, mon_system_ci: str, object_id: str, mon_system_metric_id: str) -> str:
    raw = it_service_ci + mon_system_ci + object_id + mon_system_metric_id
    return hashlib.sha256(raw.encode()).hexdigest()


def _system_row(s: TestSystem, db: Session) -> dict:
    total  = db.query(func.count(TestMetric.id)).filter(TestMetric.test_system_id == s.id).scalar() or 0
    active = db.query(func.count(TestMetric.id)).filter(
        TestMetric.test_system_id == s.id, TestMetric.is_active == True
    ).scalar() or 0
    last_sent = db.query(func.max(TestMetric.last_sent_at)).filter(
        TestMetric.test_system_id == s.id
    ).scalar()
    return {
        "id":            s.id,
        "itServiceCi":   s.it_service_ci,
        "name":          s.name,
        "monSystemCi":   s.mon_system_ci,
        "isActive":      s.is_active,
        "startedBy":     s.started_by,
        "startedAt":     iso_utc(s.started_at),
        "metricsTotal":  total,
        "metricsActive": active if s.is_active else 0,
        "lastSentAt":    iso_utc(last_sent),
        "createdAt":     iso_utc(s.created_at),
    }


def _running(m: TestMetric) -> bool:
    """Отправляется ли метрика на самом деле: у выключенной услуги не отправляется ни одна, что бы ни стояло у метрики."""
    return bool(m.is_active and m.system and m.system.is_active)


def _metric_row(m: TestMetric, last: GenerationLog | None = None) -> dict:
    """Метрика со всеми настройками и последней отправкой (значение, базовая линия, здоровье, ошибка)."""
    from agents.metrics_sender import metric_cfg
    num = lambda v: float(v) if v is not None else None  # noqa: E731
    return {
        "id":                 m.id,
        "testSystemId":       m.test_system_id,
        "metricHash":         m.metric_hash,
        "metricId":           m.mon_system_metric_id,
        "metricName":         m.metric_name,
        "metricDescription":  m.metric_description,
        "metricType":         m.metric_type,
        "metricGroup":        m.metric_group,
        "metricUnit":         m.metric_unit,
        "metricPeriodSec":    m.metric_period_sec,
        "objectCi":           m.object_ci,
        "objectId":           m.object_id,
        "objectName":         m.object_name,
        "objectType":         m.object_type or "service",
        "isActive":           _running(m),
        "createdAt":          iso_utc(m.created_at),
        "lastSentAt":         iso_utc(m.last_sent_at),
        "last": {
            "at":       iso_utc(last.sent_at),
            "ok":       last.status == "success",
            "error":    last.error_message,
            "value":    num(last.value_sent),
            "baseline": num(last.baseline_sent),
            "health":   last.health_sent,
        } if last else None,
        "config":             metric_cfg(m),
    }


def _last_log(metric_id: int, db: Session) -> GenerationLog | None:
    return db.query(GenerationLog).filter(GenerationLog.test_metric_id == metric_id).order_by(GenerationLog.id.desc()).first()


def _last_logs(metric_ids: list[int], db: Session) -> dict[int, GenerationLog]:
    """Последняя запись лога каждой метрики — одним запросом."""
    if not metric_ids:
        return {}
    sub = db.query(func.max(GenerationLog.id)).filter(GenerationLog.test_metric_id.in_(metric_ids)).group_by(GenerationLog.test_metric_id)
    return {x.test_metric_id: x for x in db.query(GenerationLog).filter(GenerationLog.id.in_(sub)).all()}


# ── Systems ───────────────────────────────────────────────────────────────────

class SystemCreate(BaseModel):
    itServiceCi: str
    name: str
    monSystemCi: str


class SystemUpdate(BaseModel):
    name: Optional[str] = None
    monSystemCi: Optional[str] = None


@router.get("/api/metrics/systems")
def get_systems(db: Session = Depends(get_db)):
    systems = db.query(TestSystem).order_by(TestSystem.created_at.desc()).all()
    total_metrics  = db.query(func.count(TestMetric.id)).scalar() or 0
    active_metrics = db.query(func.count(TestMetric.id)).filter(TestMetric.is_active == True).scalar() or 0
    return {
        "systems":       [_system_row(s, db) for s in systems],
        "totalSystems":  len(systems),
        "activeSystems": sum(1 for s in systems if s.is_active),
        "totalMetrics":  total_metrics,
        "activeMetrics": active_metrics,
    }


@router.post("/api/metrics/systems", status_code=201)
def create_system(body: SystemCreate, db: Session = Depends(get_db)):
    _check_ci(body.itServiceCi, "itServiceCi")
    _check_ci(body.monSystemCi, "monSystemCi")
    if not body.name.strip():
        raise HTTPException(400, "name обязательно")
    if db.query(TestSystem).filter(TestSystem.it_service_ci == body.itServiceCi).first():
        raise HTTPException(409, f"Услуга {body.itServiceCi} уже существует")
    if db.query(func.count(TestSystem.id)).scalar() >= 50:
        raise HTTPException(400, "Достигнут лимит в 50 услуг")

    s = TestSystem(
        it_service_ci=body.itServiceCi,
        name=body.name.strip(),
        mon_system_ci=body.monSystemCi,
        is_active=False,
    )
    db.add(s)
    db.commit()
    db.refresh(s)
    return _system_row(s, db)


@router.put("/api/metrics/systems/{system_id}")
def update_system(system_id: int, body: SystemUpdate, db: Session = Depends(get_db)):
    s = db.query(TestSystem).filter(TestSystem.id == system_id).first()
    if not s:
        raise HTTPException(404, "Услуга не найдена")
    if body.name is not None:
        s.name = body.name.strip()
    if body.monSystemCi is not None:
        _check_ci(body.monSystemCi, "monSystemCi")
        if s.mon_system_ci != body.monSystemCi:
            # КЭ мониторинга входит в хеш метрики: пересчитать и заново отправить описание и пороги.
            s.mon_system_ci = body.monSystemCi
            for m in s.metrics:
                _rehash(m, s)
    db.commit()
    db.refresh(s)
    return _system_row(s, db)


@router.delete("/api/metrics/systems/{system_id}")
async def delete_system(system_id: int, db: Session = Depends(get_db)):
    s = db.query(TestSystem).filter(TestSystem.id == system_id).first()
    if not s:
        raise HTTPException(404, "Услуга не найдена")
    # Метрики удаляются каскадом — их задачи в планировщике останавливаются сразу.
    from agents.metrics_scheduler import scheduler
    for m in s.metrics:
        await scheduler.stop_metric(m.id)
    db.delete(s)
    db.commit()
    return {"status": "deleted", "id": system_id}


@router.post("/api/metrics/systems/{system_id}/toggle")
async def toggle_system(
    system_id: int,
    db: Session = Depends(get_db),
):
    from agents.metrics_scheduler import scheduler
    s = db.query(TestSystem).filter(TestSystem.id == system_id).first()
    if not s:
        raise HTTPException(404, "Услуга не найдена")
    s.is_active = not s.is_active
    if s.is_active:
        s.started_by = None
        s.started_at = datetime.now(timezone.utc).replace(tzinfo=None)
    else:
        s.started_by = None
        s.started_at = None
    db.commit()
    all_metrics = db.query(TestMetric).filter(TestMetric.test_system_id == system_id).all()
    if s.is_active:
        db.query(TestMetric).filter(TestMetric.test_system_id == system_id).update({"is_active": True})
        db.commit()
        for m in all_metrics:
            await scheduler.start_metric(m.id)
    else:
        db.query(TestMetric).filter(TestMetric.test_system_id == system_id).update({"is_active": False})
        db.commit()
        for m in all_metrics:
            await scheduler.stop_metric(m.id)
    return {"id": system_id, "isActive": s.is_active, "startedBy": s.started_by, "startedAt": iso_utc(s.started_at)}


@router.post("/api/metrics/toggle-all")
async def toggle_all(
    action: str = "start",
    db: Session = Depends(get_db),
):
    """action: 'start' | 'stop'"""
    from agents.metrics_scheduler import scheduler
    new_state = (action == "start")
    if new_state:
        now = datetime.now(timezone.utc).replace(tzinfo=None)
        db.query(TestSystem).update({"is_active": True, "started_by": None, "started_at": now})
    else:
        db.query(TestSystem).update({"is_active": False, "started_by": None, "started_at": None})
    db.query(TestMetric).update({"is_active": new_state})
    db.commit()
    if new_state:
        await scheduler.start_all()
    else:
        await scheduler.stop_all()
    return {"action": action, "ok": True}


# ── Metrics ───────────────────────────────────────────────────────────────────

class MetricConfigBody(BaseModel):
    """Настройки метрики разделами; раздела нет — остаётся как был (у новой — по умолчанию)."""
    values:     Optional[ValuesConfigUpdate]     = None
    baseline:   Optional[BaselineConfigUpdate]   = None
    thresholds: Optional[ThresholdsConfigUpdate] = None
    health:     Optional[HealthConfigUpdate]     = None


class MetricCreate(MetricConfigBody):
    metricName:        str
    metricType:        str           # Availability | Errors | Latency | Traffic | Saturation | Other
    metricDescription: str = ""
    metricGroup:       str = "App"
    metricUnit:        str = ""
    metricPeriodSec:   int = 60
    objectName:        str = ""      # что измеряем (сервис, хост); пусто — сама услуга
    objectCi:          str = ""      # КЭ объекта; пусто — КЭ услуги
    objectType:        str = "service"
    start:             Optional[bool] = None   # запустить сразу (вместе с услугой); не задано — как услуга
    # Короткая запись значений без раздела values
    valueMin:          float = 0.0
    valueMax:          float = 100.0
    valuePattern:      str = "random"


class MetricUpdate(MetricConfigBody):
    metricName:        Optional[str]   = None
    metricType:        Optional[str]   = None
    metricDescription: Optional[str]   = None
    metricGroup:       Optional[str]   = None
    metricUnit:        Optional[str]   = None
    metricPeriodSec:   Optional[int]   = None
    objectName:        Optional[str]   = None
    objectCi:          Optional[str]   = None
    objectType:        Optional[str]   = None
    valueMin:          Optional[float] = None
    valueMax:          Optional[float] = None
    valuePattern:      Optional[str]   = None


VALID_TYPES    = {"Availability", "Errors", "Latency", "Traffic", "Saturation", "Other"}
VALID_GROUPS   = {"App", "Infra"}
_META_FIELDS   = ("metric_name", "metric_description", "metric_type", "metric_group", "metric_unit", "metric_period_sec",
                  "object_ci", "object_id", "object_name", "object_type")


def _check_meta(b: MetricCreate | MetricUpdate) -> None:
    if b.metricName is not None and not b.metricName.strip():
        raise HTTPException(400, "Укажите название метрики (metricName)")
    if b.metricType is not None and b.metricType not in VALID_TYPES:
        raise HTTPException(400, f"metricType должен быть одним из: {', '.join(sorted(VALID_TYPES))}")
    if b.metricGroup is not None and b.metricGroup not in VALID_GROUPS:
        raise HTTPException(400, "metricGroup должен быть App или Infra")
    if b.metricPeriodSec is not None and b.metricPeriodSec < 10:
        raise HTTPException(400, "Минимальный период отправки — 10 секунд")
    if b.objectCi and b.objectCi.strip():
        _check_ci(b.objectCi.strip(), "КЭ объекта (objectCi)")
    for value, limit, label in ((b.metricName, 255, "Название"), (b.metricDescription, 255, "Описание"),
                                (b.objectName, 255, "Объект"), (b.metricUnit, 32, "Единица")):
        if value and len(value.strip()) > limit:
            raise HTTPException(400, f"{label}: не длиннее {limit} символов")


def _check_config(b: MetricConfigBody) -> None:
    for part, check in ((b.values, check_values), (b.baseline, check_baseline), (b.thresholds, check_thresholds), (b.health, check_health)):
        if part is not None:
            check(part)


def _check_health_source(m: TestMetric) -> None:
    """Здоровье «по порогам» без порогов всегда было бы normal — это не то, чего ждёт пользователь."""
    h, t = m.health_config, m.thresholds_config
    if h and h.enabled and h.calc_method == "auto" and not (t and t.enabled and t.threshold_rows):
        raise HTTPException(400, "Здоровье «по порогам» — задайте пороги или выберите другой способ")


def _apply_config(m: TestMetric, b: MetricConfigBody) -> None:
    for part, apply in ((b.values, apply_values), (b.baseline, apply_baseline), (b.thresholds, apply_thresholds), (b.health, apply_health)):
        if part is not None:
            apply(m, part)


def _rehash(m: TestMetric, s: TestSystem) -> None:
    m.metric_hash = _compute_hash(s.it_service_ci, s.mon_system_ci, m.object_id, m.mon_system_metric_id)
    m.last_metadata_sent_at = m.last_thresholds_sent_at = None


def _start_system_only(s: TestSystem, db: Session, keep: TestMetric | None = None) -> None:
    """Включить услугу ради одной метрики: метрика выключенной услуги не отправляется. Остальные остаются выключенными —
    даже те, у которых осталась отметка «включена» с прошлого раза."""
    db.query(TestMetric).filter(TestMetric.test_system_id == s.id, TestMetric.id != (keep.id if keep else -1)).update({"is_active": False})
    s.is_active = True
    s.started_at = datetime.now(timezone.utc).replace(tzinfo=None)


def _check_unique(m: TestMetric, db: Session) -> None:
    with db.no_autoflush:
        q = db.query(TestMetric.id).filter(TestMetric.metric_hash == m.metric_hash)
        if m.id is not None:
            q = q.filter(TestMetric.id != m.id)
        if q.first():
            raise HTTPException(409, f"Метрика «{m.metric_name}» для объекта «{m.object_name}» уже есть")


def _new_metric(s: TestSystem, b: MetricCreate) -> TestMetric:
    """Проверенная метрика со всеми настройками; в БД не добавлена (её же показывает предпросмотр формы)."""
    values = b.values or ValuesConfigUpdate(pattern=b.valuePattern, value_min=b.valueMin, value_max=b.valueMax,
                                            sine_period_min=60, spike_interval_min=15)
    _check_meta(b)
    if b.values is None:                     # короткая запись — ошибки именами её полей
        if values.pattern not in {"constant", "random", "sine", "spike"}:
            raise HTTPException(400, "valuePattern должен быть одним из: constant, random, sine, spike")
        if values.value_min > values.value_max:
            raise HTTPException(400, "valueMin не может быть больше valueMax")
    b = b.model_copy(update={"values": values, "baseline": b.baseline or BaselineConfigUpdate(),
                             "thresholds": b.thresholds or ThresholdsConfigUpdate(), "health": b.health or HealthConfigUpdate()})
    _check_config(b)
    name, obj = b.metricName.strip(), b.objectName.strip() or s.name
    m = TestMetric(
        metric_hash=_compute_hash(s.it_service_ci, s.mon_system_ci, obj, name),
        metric_name=name, metric_description=b.metricDescription.strip(), metric_type=b.metricType, metric_group=b.metricGroup,
        metric_unit=b.metricUnit.strip(), metric_period_sec=b.metricPeriodSec, object_ci=b.objectCi.strip() or s.it_service_ci,
        object_id=obj, object_name=obj, object_type=b.objectType.strip() or "service",
        mon_system_metric_id=name,           # как в образце: metric_id = metric_name; при переименовании не меняется
        spec_version="1.0", is_active=False,
    )
    _apply_config(m, b)
    _check_health_source(m)
    return m


@router.get("/api/metrics/systems/{system_id}/metrics")
def get_system_metrics(system_id: int, db: Session = Depends(get_db)):
    if not db.query(TestSystem).filter(TestSystem.id == system_id).first():
        raise HTTPException(404, "Услуга не найдена")
    metrics = (
        db.query(TestMetric)
        .filter(TestMetric.test_system_id == system_id)
        .order_by(TestMetric.created_at.desc())
        .all()
    )
    last = _last_logs([m.id for m in metrics], db)
    return {"metrics": [_metric_row(m, last.get(m.id)) for m in metrics]}


@router.post("/api/metrics/systems/{system_id}/preview")
def preview_draft(system_id: int, body: MetricCreate, metric_id: Optional[int] = None, db: Session = Depends(get_db)):
    """Предпросмотр формы до сохранения: три сообщения и точки вперёд для графика. В БД и Kafka ничего не пишется.
    metric_id — правится сохранённая метрика: её идентификатор в сообщениях прежний, даже если название сменили."""
    from agents.metrics_message_builder import build_metadata_message, build_thresholds_message, build_data_message, simulate
    s = db.query(TestSystem).filter(TestSystem.id == system_id).first()
    if not s:
        raise HTTPException(404, "Услуга не найдена")
    from agents.metrics_sender import metric_cfg
    m = _new_metric(s, body)
    saved = db.query(TestMetric).filter(TestMetric.id == metric_id).first() if metric_id is not None else None
    if saved:
        m.mon_system_metric_id = saved.mon_system_metric_id
        m.metric_hash = _compute_hash(s.it_service_ci, s.mon_system_ci, m.object_id, m.mon_system_metric_id)
    cfg = metric_cfg(m)
    points = simulate(cfg, m.metric_period_sec)
    first, t = points[0], cfg["thresholds"]
    return {
        "points": points,
        "data": build_data_message(m.metric_hash, first["value"], first["baseline"], first["health"], at=first["ts"]),
        "metadata": build_metadata_message(
            metric_hash=m.metric_hash, mon_system_ci=s.mon_system_ci, it_service_ci=s.it_service_ci, object_ci=m.object_ci,
            object_id=m.object_id, object_name=m.object_name, object_type=m.object_type, metric_id=m.mon_system_metric_id,
            metric_name=m.metric_name, metric_description=m.metric_description or m.metric_name, metric_type=m.metric_type,
            metric_group=m.metric_group, metric_unit=m.metric_unit, metric_period_sec=m.metric_period_sec),
        "thresholds": build_thresholds_message(m.metric_hash, t["rows"], t["combination_selector"]) if t["enabled"] else None,
    }


@router.post("/api/metrics/systems/{system_id}/metrics", status_code=201)
async def create_metric(system_id: int, body: MetricCreate, db: Session = Depends(get_db)):
    s = db.query(TestSystem).filter(TestSystem.id == system_id).first()
    if not s:
        raise HTTPException(404, "Услуга не найдена")
    m = _new_metric(s, body)
    if (db.query(func.count(TestMetric.id)).filter(TestMetric.test_system_id == system_id).scalar() or 0) >= 100:
        raise HTTPException(400, "Достигнут лимит в 100 метрик на услугу")
    if (db.query(func.count(TestMetric.id)).scalar() or 0) >= 1000:
        raise HTTPException(400, "Достигнут глобальный лимит в 1000 метрик")
    _check_unique(m, db)
    m.test_system_id = system_id
    m.is_active = s.is_active if body.start is None else body.start
    if m.is_active and not s.is_active:
        _start_system_only(s, db)
    db.add(m)
    db.commit()
    db.refresh(m)
    if m.is_active:
        from agents.metrics_scheduler import scheduler
        await scheduler.start_metric(m.id)
    return _metric_row(m)


@router.get("/api/metrics/metrics/{metric_id}")
def get_metric(metric_id: int, db: Session = Depends(get_db)):
    m = db.query(TestMetric).filter(TestMetric.id == metric_id).first()
    if not m:
        raise HTTPException(404, "Метрика не найдена")
    return _metric_row(m, _last_log(m.id, db))


@router.patch("/api/metrics/metrics/{metric_id}")
async def update_metric(metric_id: int, body: MetricUpdate, db: Session = Depends(get_db)):
    m = db.query(TestMetric).filter(TestMetric.id == metric_id).first()
    if not m:
        raise HTTPException(404, "Метрика не найдена")
    from backend.api.metrics_builder import _ser_values
    if body.values is None and (body.valueMin, body.valueMax, body.valuePattern) != (None, None, None):
        v = _ser_values(m.values_config)
        body = body.model_copy(update={"values": ValuesConfigUpdate(**{
            **v, **({"value_min": body.valueMin} if body.valueMin is not None else {}),
            **({"value_max": body.valueMax} if body.valueMax is not None else {}),
            **({"pattern": body.valuePattern} if body.valuePattern is not None else {})})})
    _check_meta(body)
    _check_config(body)

    s = m.system
    before, old_period, old_object = [getattr(m, f) for f in _META_FIELDS], m.metric_period_sec, m.object_id
    for field, value in (("metric_name", body.metricName), ("metric_description", body.metricDescription),
                         ("metric_type", body.metricType), ("metric_group", body.metricGroup), ("metric_unit", body.metricUnit)):
        if value is not None:
            setattr(m, field, value.strip())
    if body.metricPeriodSec is not None:
        m.metric_period_sec = body.metricPeriodSec
    if body.objectName is not None and (body.objectName.strip() or s.name) != m.object_name:
        m.object_name = m.object_id = body.objectName.strip() or s.name
    if body.objectCi is not None:
        m.object_ci = body.objectCi.strip() or s.it_service_ci
    if body.objectType is not None:
        m.object_type = body.objectType.strip() or "service"
    _apply_config(m, body)
    _check_health_source(m)
    # Другой объект — для получателя это другая метрика: новый хеш. Изменилось описание — METADATA уйдёт с ближайшей отправкой.
    if m.object_id != old_object:
        _rehash(m, s)
        _check_unique(m, db)
    elif before != [getattr(m, f) for f in _META_FIELDS]:
        m.last_metadata_sent_at = None
    db.commit()
    db.refresh(m)
    if m.metric_period_sec != old_period and m.is_active:
        from agents.metrics_scheduler import scheduler
        await scheduler.stop_metric(metric_id)
        await scheduler.start_metric(metric_id)
    return _metric_row(m, _last_log(m.id, db))


@router.delete("/api/metrics/metrics/{metric_id}")
async def delete_metric(metric_id: int, db: Session = Depends(get_db)):
    m = db.query(TestMetric).filter(TestMetric.id == metric_id).first()
    if not m:
        raise HTTPException(404, "Метрика не найдена")
    # Задача планировщика удалённой метрики останавливается сразу, а не на следующем круге.
    from agents.metrics_scheduler import scheduler
    await scheduler.stop_metric(metric_id)
    db.delete(m)
    db.commit()
    return {"status": "deleted", "id": metric_id}


@router.post("/api/metrics/metrics/{metric_id}/toggle")
async def toggle_metric(metric_id: int, db: Session = Depends(get_db)):
    from agents.metrics_scheduler import scheduler
    m = db.query(TestMetric).filter(TestMetric.id == metric_id).first()
    if not m:
        raise HTTPException(404, "Метрика не найдена")
    m.is_active = not _running(m)
    if m.is_active and not m.system.is_active:
        _start_system_only(m.system, db, keep=m)
    db.commit()
    if m.is_active:
        await scheduler.start_metric(metric_id)
    else:
        await scheduler.stop_metric(metric_id)
    return {"id": metric_id, "isActive": m.is_active, "systemActive": m.system.is_active}


# ── Dashboard stats ───────────────────────────────────────────────────────────

@router.get("/api/metrics/status")
def get_status(db: Session = Depends(get_db)):
    """Быстрый дашборд: счётчики для шапки."""
    total_systems  = db.query(func.count(TestSystem.id)).scalar() or 0
    active_systems = db.query(func.count(TestSystem.id)).filter(TestSystem.is_active == True).scalar() or 0
    total_metrics  = db.query(func.count(TestMetric.id)).scalar() or 0
    active_metrics = db.query(func.count(TestMetric.id)).filter(TestMetric.is_active == True).scalar() or 0
    return {
        "totalSystems":  total_systems,
        "activeSystems": active_systems,
        "totalMetrics":  total_metrics,
        "activeMetrics": active_metrics,
    }
