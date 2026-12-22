"""
Генератор значений метрик и построитель Kafka-сообщений для Sber911.
Чистые функции без доступа к БД.

Sber911 — 3 раздельных потока (формат — по образцам реальных сообщений топиков SNSDELTA.KSHU_*_EVENT.V1):
  METADATA   — описание метрики (при старте + каждые 24 ч)
  THRESHOLDS — пороги (при старте + каждые 24 ч, если включены)
  DATA       — текущее значение, базовая линия и здоровье (каждый period_sec)

compose() — единственное место, где собираются сообщения: расписание, «Отправить сейчас» и предпросмотр зовут её.
"""

import math
import random
import time
from datetime import datetime, timezone
from typing import Optional


# ── Health int → Sber911 status string ───────────────────────────────────────

HEALTH_TO_STATUS: dict[int, str] = {
    1: "normal",
    2: "warning",
    3: "high",
    4: "critical",
    5: "wide_ranging",
}


# ── Value generation ──────────────────────────────────────────────────────────

def generate_value(
    pattern: str,
    value_min: float,
    value_max: float,
    sine_period_min: Optional[int] = None,
    spike_interval_min: Optional[int] = None,
    period_sec: int = 0,
    at: Optional[float] = None,
) -> float:
    """
    Генерирует числовое значение метрики по паттерну.

    Patterns:
        constant — всегда value_min
        random   — равномерное случайное в [min, max]
        sine     — синусоида min..max с периодом sine_period_min минут
        spike    — обычно value_min, в конце каждого интервала — value_max. Всплеск длится 5% интервала, но не
                   короче периода отправки: иначе он попадал бы между отправками и в Kafka его не было бы.
    at — момент времени (unix), по умолчанию сейчас.
    """
    t = time.time() if at is None else at
    vmin = float(value_min)
    vmax = float(value_max)

    if pattern == "constant":
        return vmin

    if pattern == "random":
        return round(random.uniform(vmin, vmax), 4)

    if pattern == "sine":
        period_sec = (sine_period_min or 60) * 60
        phase = (t % period_sec) / period_sec           # 0..1
        sine_val = math.sin(2 * math.pi * phase)        # -1..1
        amplitude = (vmax - vmin) / 2
        midpoint  = (vmax + vmin) / 2
        return round(midpoint + amplitude * sine_val, 4)

    if pattern == "spike":
        interval_sec = (spike_interval_min or 15) * 60
        pos = t % interval_sec
        width = min(max(interval_sec * 0.05, period_sec * 1.2), interval_sec / 2)
        if pos >= interval_sec - width:
            return vmax
        return vmin

    # fallback → random
    return round(random.uniform(vmin, vmax), 4)


# ── Baseline calculation ──────────────────────────────────────────────────────

def calculate_baseline(
    enabled: bool,
    calc_method: str,
    current_value: float,
    fixed_value: Optional[float] = None,
    offset_value: Optional[float] = None,
) -> Optional[float]:
    """Рассчитывает значение базовой линии или None если baseline отключён."""
    if not enabled:
        return None
    if calc_method == "fixed":
        return float(fixed_value) if fixed_value is not None else 0.0
    if calc_method == "offset":
        return round(current_value + float(offset_value or 0), 4)
    return None


# ── Health calculation ────────────────────────────────────────────────────────

def _evaluate_thresholds(
    value: float,
    threshold_rows: list[dict],
    combination_selector: str,
) -> int:
    """
    Оценивает value по threshold_rows.
    combination_selector: "best" (min health_type) | "worst" (max health_type).
    Возвращает 1 (OK) если ни одна строка не совпала.
    """
    matching = []
    for row in threshold_rows:
        min_v = row.get("min_value")
        max_v = row.get("max_value")
        lo = float(min_v) if min_v is not None else float("-inf")
        hi = float(max_v) if max_v is not None else float("inf")
        if lo <= value <= hi:
            matching.append(int(row["health_type"]))
    if not matching:
        return 1
    return min(matching) if combination_selector == "best" else max(matching)


def calculate_health(
    metric_id: int,
    enabled: bool,
    calc_method: str,
    value: float,
    fixed_status: Optional[int] = None,
    health_pattern: Optional[str] = None,
    flap_interval_min: Optional[int] = None,
    degrade_hours: Optional[int] = None,
    metric_created_at: Optional[datetime] = None,
    thresholds_enabled: bool = False,
    combination_selector: str = "worst",
    threshold_rows: Optional[list[dict]] = None,
    at: Optional[float] = None,
) -> Optional[int]:
    """Статус здоровья 1..5 (HEALTH_TO_STATUS) или None, если не передаётся.
    metric_created_at — от какого момента считать ухудшение (запуск услуги или создание метрики)."""
    if not enabled:
        return None

    if calc_method == "fixed":
        return int(fixed_status or 1)

    if calc_method == "pattern":
        pat = health_pattern or "stable_ok"
        if pat == "stable_ok":
            return 1
        if pat == "degrading":
            hours = float(degrade_hours or 4)
            if metric_created_at:
                now = datetime.now(timezone.utc) if at is None else datetime.fromtimestamp(at, timezone.utc)
                created = metric_created_at
                if created.tzinfo is None:
                    created = created.replace(tzinfo=timezone.utc)
                elapsed_h = max(0.0, (now - created).total_seconds() / 3600)
                progress = min(elapsed_h / hours, 1.0)
            else:
                progress = 0.5
            return min(5, max(1, int(1 + progress * 4)))
        if pat == "flapping":
            # По часам, а не по числу вызовов: раньше счётчик считал период отправки равным 10 с, и при периоде
            # 60 с «раз в 5 минут» превращалось в «раз в 30 минут»; ещё и сбрасывался при перезапуске.
            interval_sec = max(1, int(flap_interval_min or 5)) * 60
            return 1 if int((time.time() if at is None else at) // interval_sec) % 2 == 0 else 3
        return 1

    if calc_method == "auto":
        if thresholds_enabled and threshold_rows:
            return _evaluate_thresholds(value, threshold_rows, combination_selector)
        return 1

    return 1


# ── DATA message ──────────────────────────────────────────────────────────────

def build_data_message(
    metric_hash: str,
    value: float,
    baseline: Optional[float],
    health: Optional[int],
    version: str = "1.0",
    at: Optional[float] = None,
) -> dict:
    """DATA-сообщение: одна текущая точка — как в образцах топика. История за сутки не повторяется: получатель копит её сам."""
    return {
        "version": version,
        "metrics": {
            "data": [{
                "metric_hash":    metric_hash,
                "metric_value":   float(value),
                "metric_ts":      int(time.time() if at is None else at),
                "baseline_value": baseline,
                "metric_status":  HEALTH_TO_STATUS.get(health) if health is not None else None,
            }]
        },
    }


# ── METADATA message ──────────────────────────────────────────────────────────

def build_metadata_message(
    metric_hash: str,
    mon_system_ci: str,
    it_service_ci: str,
    object_ci: Optional[str],
    object_id: str,
    object_name: str,
    object_type: Optional[str],
    metric_id: str,
    metric_name: str,
    metric_description: str,
    metric_type: str,
    metric_group: str,
    metric_unit: str,
    metric_period_sec: int,
    version: str = "1.0",
) -> dict:
    """METADATA-сообщение: описание метрики. При регистрации + каждые 24 ч."""
    return {
        "version":            version,
        "metric_hash":        metric_hash,
        "mon_system_ci":      mon_system_ci,
        "it_service_ci":      it_service_ci,
        "object_ci":          object_ci,
        "object_id":          object_id,
        "object_name":        object_name,
        "object_type":        object_type,
        "metric_id":          metric_id,
        "metric_name":        metric_name,
        "metric_description": metric_description,
        "metric_type":        metric_type,
        "metric_group":       metric_group,
        "metric_unit":        metric_unit,
        "metric_period_sec":  metric_period_sec,
    }


# ── THRESHOLDS message ────────────────────────────────────────────────────────

def build_thresholds_message(
    metric_hash: str,
    threshold_rows: list[dict],
    combination_selector: str = "worst",
    version: str = "1.0",
) -> dict:
    """THRESHOLDS-сообщение: пороги. baseline_deviation — null, как в образцах: базовая линия идёт в DATA (baseline_value),
    а число в этом поле получатель принял бы за порог отклонения."""
    thresholds = []
    for row in threshold_rows:
        ht = int(row["health_type"])
        thresholds.append({
            "max":    float(row["max_value"]) if row.get("max_value") is not None else None,
            "min":    float(row["min_value"]) if row.get("min_value") is not None else None,
            "status": HEALTH_TO_STATUS.get(ht, "normal"),
        })
    return {
        "version":             version,
        "metric_hash":         metric_hash,
        "threshold":           thresholds,
        "combination_selector": combination_selector,
        "baseline_deviation":  None,
        "threshold_ts":        int(time.time()),
    }


# ── Сборка всех сообщений метрики ─────────────────────────────────────────────

def point(cfg: dict, metric_id: int = 0, period_sec: int = 60, since: Optional[datetime] = None,
          at: Optional[float] = None) -> dict:
    """Значение, базовая линия и здоровье на момент at. cfg — {values, baseline, thresholds, health}, как их отдаёт API."""
    v, b, t, h = cfg["values"], cfg["baseline"], cfg["thresholds"], cfg["health"]
    value = generate_value(v["pattern"], v["value_min"], v["value_max"], v.get("sine_period_min"), v.get("spike_interval_min"),
                           period_sec=period_sec, at=at)
    return {
        "value": value,
        "baseline": calculate_baseline(b["enabled"], b["calc_method"], value, b.get("fixed_value"), b.get("offset_value")),
        "health": calculate_health(
            metric_id, h["enabled"], h["calc_method"], value, h.get("fixed_status"), h.get("health_pattern"),
            h.get("flap_interval_min"), h.get("degrade_hours"), since, t["enabled"], t["combination_selector"], t["rows"], at=at),
    }


def compose(meta: dict, cfg: dict, metric_id: int = 0, since: Optional[datetime] = None) -> dict:
    """Точка и три сообщения метрики. meta — аргументы build_metadata_message; thresholds — None, если пороги выключены."""
    p = point(cfg, metric_id, meta["metric_period_sec"], since)
    t = cfg["thresholds"]
    return {
        **p,
        "data": build_data_message(meta["metric_hash"], p["value"], p["baseline"], p["health"]),
        "metadata": build_metadata_message(**meta),
        "thresholds": build_thresholds_message(meta["metric_hash"], t["rows"], t["combination_selector"])
        if t["enabled"] and t["rows"] else None,
    }


def simulate(cfg: dict, period_sec: int, points: int = 60) -> list[dict]:
    """Как метрика поведёт себя дальше — точки для графика в форме; в Kafka ничего не уходит. Шаг — период отправки, а если
    за столько точек не видно полного цикла (волна, два всплеска, мигание, ухудшение) — кратный ему, чтобы цикл поместился."""
    v, h = cfg["values"], cfg["health"]
    cycle = {"sine": (v.get("sine_period_min") or 60) * 60, "spike": (v.get("spike_interval_min") or 15) * 120}.get(v["pattern"], 0)
    if h["enabled"] and h["calc_method"] == "pattern":
        cycle = max(cycle, {"flapping": (h.get("flap_interval_min") or 5) * 120,
                            "degrading": (h.get("degrade_hours") or 4) * 3600}.get(h.get("health_pattern"), 0))
    step = period_sec * max(1, math.ceil(cycle / (period_sec * (points - 1))))
    now = time.time()
    since = datetime.fromtimestamp(now, timezone.utc)
    return [{"ts": int(now + i * step), **point(cfg, 0, period_sec, since, now + i * step)} for i in range(points)]
