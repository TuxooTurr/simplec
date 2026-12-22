"""
REST-эндпоинты настройки метрики: значения, базовая линия, пороги, здоровье; ручная отправка, лог, предпросмотр.

Проверка (check_*) отделена от записи (apply_*): форма сохраняет метрику одним запросом (metrics_systems.py), и неверный
раздел не должен оставить метрику сохранённой наполовину.
"""

import asyncio
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from db.postgres import get_db
from db.metrics_models import (
    TestMetric, TestMetricValuesConfig, TestMetricBaselineConfig,
    TestMetricThresholdsConfig, TestMetricThresholdRow,
    TestMetricHealthConfig, GenerationLog,
)

router = APIRouter()

# ── Pydantic schemas ──────────────────────────────────────────────────────────

class ValuesConfigUpdate(BaseModel):
    pattern:            str   = "random"
    value_min:          float = 0.0
    value_max:          float = 100.0
    sine_period_min:    Optional[int] = None
    spike_interval_min: Optional[int] = None


class BaselineConfigUpdate(BaseModel):
    enabled:      bool            = False
    calc_method:  str             = "offset"
    fixed_value:  Optional[float] = None
    offset_value: Optional[float] = 0.0


class ThresholdRowInput(BaseModel):
    health_type: int
    min_value:   Optional[float] = None
    max_value:   Optional[float] = None
    is_percent:  bool = False


class ThresholdsConfigUpdate(BaseModel):
    enabled:              bool  = False
    combination_selector: str   = "worst"
    threshold_type:       str   = "threshold"
    exceed_enabled:       bool  = False
    exceed_level:         Optional[int] = None
    exceed_mode:          Optional[str] = None
    exceed_interval_min:  Optional[int] = None
    rows:                 list[ThresholdRowInput] = []


class HealthConfigUpdate(BaseModel):
    enabled:           bool            = False
    calc_method:       str             = "auto"
    fixed_status:      Optional[int]   = None
    health_pattern:    Optional[str]   = None
    flap_interval_min: Optional[int]   = 5
    degrade_hours:     Optional[int]   = 4


# ── Helpers ───────────────────────────────────────────────────────────────────

def iso_utc(d) -> Optional[str]:
    """Дата из БД (UTC без зоны) → ISO с «Z»: без него браузер считал время местным и показывал его со сдвигом."""
    return d.replace(tzinfo=None).isoformat() + "Z" if d else None


def _get_metric_or_404(metric_id: int, db: Session) -> TestMetric:
    m = db.query(TestMetric).filter(TestMetric.id == metric_id).first()
    if not m:
        raise HTTPException(404, "Метрика не найдена")
    return m


def _ser_values(vc: Optional[TestMetricValuesConfig]) -> dict:
    if not vc:
        return {"pattern": "random", "value_min": 0.0, "value_max": 100.0,
                "sine_period_min": 60, "spike_interval_min": 15}
    return {
        "pattern":            vc.pattern,
        "value_min":          float(vc.value_min),
        "value_max":          float(vc.value_max),
        "sine_period_min":    vc.sine_period_min,
        "spike_interval_min": vc.spike_interval_min,
    }


def _ser_baseline(bc: Optional[TestMetricBaselineConfig]) -> dict:
    if not bc:
        return {"enabled": False, "calc_method": "offset", "fixed_value": None, "offset_value": 0.0}
    return {
        "enabled":      bc.enabled,
        "calc_method":  bc.calc_method,
        "fixed_value":  float(bc.fixed_value) if bc.fixed_value is not None else None,
        "offset_value": float(bc.offset_value) if bc.offset_value is not None else None,
    }


def _ser_thresholds(tc: Optional[TestMetricThresholdsConfig]) -> dict:
    if not tc:
        return {"enabled": False, "combination_selector": "worst", "threshold_type": "threshold",
                "exceed_enabled": False, "exceed_level": None, "exceed_mode": None,
                "exceed_interval_min": None, "rows": []}
    return {
        "enabled":              tc.enabled,
        "combination_selector": tc.combination_selector,
        "threshold_type":       tc.threshold_type,
        "exceed_enabled":       tc.exceed_enabled,
        "exceed_level":         tc.exceed_level,
        "exceed_mode":          tc.exceed_mode,
        "exceed_interval_min":  tc.exceed_interval_min,
        "rows": [
            {
                "id":          r.id,
                "health_type": r.health_type,
                "min_value":   float(r.min_value) if r.min_value is not None else None,
                "max_value":   float(r.max_value) if r.max_value is not None else None,
                "is_percent":  r.is_percent,
            }
            for r in tc.threshold_rows
        ],
    }


def _ser_health(hc: Optional[TestMetricHealthConfig]) -> dict:
    if not hc:
        return {"enabled": False, "calc_method": "auto", "fixed_status": None,
                "health_pattern": None, "flap_interval_min": 5, "degrade_hours": 4}
    return {
        "enabled":           hc.enabled,
        "calc_method":       hc.calc_method,
        "fixed_status":      hc.fixed_status,
        "health_pattern":    hc.health_pattern,
        "flap_interval_min": hc.flap_interval_min,
        "degrade_hours":     hc.degrade_hours,
    }


def _ser_log(log: GenerationLog) -> dict:
    return {
        "id":             log.id,
        "sentAt":         iso_utc(log.sent_at),
        "valueSent":      float(log.value_sent) if log.value_sent is not None else None,
        "baselineSent":   float(log.baseline_sent) if log.baseline_sent is not None else None,
        "healthSent":     log.health_sent,
        "thresholdsSent": log.thresholds_sent,
        "kafkaOffset":    log.kafka_offset,
        "status":         log.status,
        "errorMessage":   log.error_message,
        "messageJson":    log.message_json,
    }


def check_values(b: ValuesConfigUpdate) -> None:
    if b.pattern not in {"constant", "random", "sine", "spike"}:
        raise HTTPException(400, "pattern должен быть одним из: constant, random, sine, spike")
    if b.value_min > b.value_max:
        raise HTTPException(400, "Значение «от» не может быть больше «до» (value_min > value_max)")
    if b.pattern == "sine" and b.sine_period_min is not None and b.sine_period_min < 1:
        raise HTTPException(400, "Период волны — не меньше 1 минуты")
    if b.pattern == "spike" and b.spike_interval_min is not None and b.spike_interval_min < 1:
        raise HTTPException(400, "Интервал всплесков — не меньше 1 минуты")


def check_baseline(b: BaselineConfigUpdate) -> None:
    if b.calc_method not in {"fixed", "offset"}:
        raise HTTPException(400, "calc_method должен быть fixed или offset")
    if b.enabled and (b.fixed_value if b.calc_method == "fixed" else b.offset_value) is None:
        raise HTTPException(400, "Укажите число базовой линии")


def check_thresholds(b: ThresholdsConfigUpdate) -> None:
    if len(b.rows) > 5:
        raise HTTPException(400, "Максимум 5 строк порогов")
    if b.combination_selector not in {"best", "worst"}:
        raise HTTPException(400, "combination_selector должен быть best или worst")
    if b.enabled and not b.rows:
        raise HTTPException(400, "Пороги включены, но не заданы — добавьте хотя бы один")
    for row in b.rows:
        if row.health_type not in range(1, 6):
            raise HTTPException(400, "health_type должен быть от 1 до 5")
        if row.min_value is not None and row.max_value is not None and row.min_value > row.max_value:
            raise HTTPException(400, "Порог: «от» не может быть больше «до» (min_value > max_value)")


def check_health(b: HealthConfigUpdate) -> None:
    if b.calc_method not in {"auto", "fixed", "pattern"}:
        raise HTTPException(400, "calc_method должен быть auto, fixed или pattern")
    if b.calc_method == "fixed" and b.fixed_status not in range(1, 6):
        raise HTTPException(400, "fixed_status должен быть от 1 до 5")
    if b.calc_method == "pattern" and b.health_pattern not in {"stable_ok", "degrading", "flapping"}:
        raise HTTPException(400, "health_pattern должен быть stable_ok, degrading или flapping")


def apply_values(m: TestMetric, b: ValuesConfigUpdate) -> None:
    vc = m.values_config
    if not vc:
        vc = m.values_config = TestMetricValuesConfig()
    vc.pattern, vc.value_min, vc.value_max = b.pattern, b.value_min, b.value_max
    vc.sine_period_min, vc.spike_interval_min = b.sine_period_min, b.spike_interval_min


def apply_baseline(m: TestMetric, b: BaselineConfigUpdate) -> None:
    bc = m.baseline_config
    if not bc:
        bc = m.baseline_config = TestMetricBaselineConfig()
    bc.enabled, bc.calc_method, bc.fixed_value, bc.offset_value = b.enabled, b.calc_method, b.fixed_value, b.offset_value


def apply_thresholds(m: TestMetric, b: ThresholdsConfigUpdate) -> None:
    tc = m.thresholds_config
    if not tc:
        tc = m.thresholds_config = TestMetricThresholdsConfig()
    tc.enabled, tc.combination_selector, tc.threshold_type = b.enabled, b.combination_selector, b.threshold_type
    tc.exceed_enabled, tc.exceed_level = b.exceed_enabled, b.exceed_level
    tc.exceed_mode, tc.exceed_interval_min = b.exceed_mode, b.exceed_interval_min
    tc.threshold_rows = [TestMetricThresholdRow(health_type=r.health_type, min_value=r.min_value, max_value=r.max_value,
                                                is_percent=r.is_percent) for r in b.rows]
    # Пороги изменились — THRESHOLDS уйдёт с ближайшей отправкой, а не через 24 часа.
    m.last_thresholds_sent_at = None


def apply_health(m: TestMetric, b: HealthConfigUpdate) -> None:
    hc = m.health_config
    if not hc:
        hc = m.health_config = TestMetricHealthConfig()
    hc.enabled, hc.calc_method, hc.fixed_status = b.enabled, b.calc_method, b.fixed_status
    hc.health_pattern, hc.flap_interval_min, hc.degrade_hours = b.health_pattern, b.flap_interval_min, b.degrade_hours


# ── Routes ────────────────────────────────────────────────────────────────────

@router.get("/api/metrics/metrics/{metric_id}/builder")
def get_builder(metric_id: int, db: Session = Depends(get_db)):
    """Все 4 конфига метрики одним запросом."""
    m = _get_metric_or_404(metric_id, db)
    return {
        "metricId":        m.id,
        "metricName":      m.metric_name,
        "metricPeriodSec": m.metric_period_sec,
        "isActive":        m.is_active,
        "valuesConfig":    _ser_values(m.values_config),
        "baselineConfig":  _ser_baseline(m.baseline_config),
        "thresholdsConfig": _ser_thresholds(m.thresholds_config),
        "healthConfig":    _ser_health(m.health_config),
    }


@router.put("/api/metrics/metrics/{metric_id}/values-config")
def update_values(metric_id: int, body: ValuesConfigUpdate, db: Session = Depends(get_db)):
    m = _get_metric_or_404(metric_id, db)
    check_values(body)
    apply_values(m, body)
    db.commit()
    db.refresh(m)
    return _ser_values(m.values_config)


@router.put("/api/metrics/metrics/{metric_id}/baseline-config")
def update_baseline(metric_id: int, body: BaselineConfigUpdate, db: Session = Depends(get_db)):
    m = _get_metric_or_404(metric_id, db)
    check_baseline(body)
    apply_baseline(m, body)
    db.commit()
    db.refresh(m)
    return _ser_baseline(m.baseline_config)


@router.put("/api/metrics/metrics/{metric_id}/thresholds-config")
def update_thresholds(metric_id: int, body: ThresholdsConfigUpdate, db: Session = Depends(get_db)):
    m = _get_metric_or_404(metric_id, db)
    check_thresholds(body)
    apply_thresholds(m, body)
    db.commit()
    db.refresh(m)
    return _ser_thresholds(m.thresholds_config)


@router.put("/api/metrics/metrics/{metric_id}/health-config")
def update_health(metric_id: int, body: HealthConfigUpdate, db: Session = Depends(get_db)):
    m = _get_metric_or_404(metric_id, db)
    check_health(body)
    apply_health(m, body)
    db.commit()
    db.refresh(m)
    return _ser_health(m.health_config)


@router.post("/api/metrics/metrics/{metric_id}/send-now")
async def send_now(metric_id: int, db: Session = Depends(get_db)):
    """Немедленная отправка: METADATA, THRESHOLDS (если пороги включены) и DATA."""
    from agents.metrics_sender import send_metric
    m = _get_metric_or_404(metric_id, db)
    if not m.system:
        raise HTTPException(400, "Метрика не привязана к услуге")
    return await asyncio.to_thread(send_metric, m, db, True)


@router.get("/api/metrics/metrics/{metric_id}/logs")
def get_logs(metric_id: int, limit: int = 20, db: Session = Depends(get_db)):
    _get_metric_or_404(metric_id, db)
    logs = (
        db.query(GenerationLog)
        .filter(GenerationLog.test_metric_id == metric_id)
        .order_by(GenerationLog.sent_at.desc())
        .limit(min(limit, 100))
        .all()
    )
    return {"logs": [_ser_log(log) for log in logs]}


@router.get("/api/metrics/metrics/{metric_id}/preview")
def preview_message(metric_id: int, db: Session = Depends(get_db)):
    """Сообщения сохранённой метрики без отправки."""
    from agents.metrics_message_builder import compose
    from agents.metrics_sender import metric_cfg, metric_meta, metric_since
    m = _get_metric_or_404(metric_id, db)
    if not m.system:
        raise HTTPException(400, "Метрика не привязана к услуге")
    return compose(metric_meta(m), metric_cfg(m), m.id, metric_since(m))
