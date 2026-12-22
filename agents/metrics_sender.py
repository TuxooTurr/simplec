"""
Отправка одной метрики в Kafka КШУ: METADATA → THRESHOLDS → DATA одним соединением и запись в лог.

Одна функция на расписание и на «Отправить сейчас» — сообщения не расходятся. Описание и пороги идут раньше значения:
получатель узнаёт метрику до первой точки.
"""
import json
import logging
from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy.orm import Session

from db.metrics_models import GenerationLog, TestMetric
from db.paths import MOCK

logger = logging.getLogger(__name__)

RESEND_INTERVAL = timedelta(hours=24)
LOG_KEEP = timedelta(days=7)


def utcnow() -> datetime:
    """UTC без зоны — так даты лежат в БД. Дату с зоной нельзя вычесть из прочитанной: на этом падала каждая вторая отправка."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _due(sent_at: Optional[datetime], now: datetime) -> bool:
    return sent_at is None or now - sent_at.replace(tzinfo=None) >= RESEND_INTERVAL


def metric_cfg(m: TestMetric) -> dict:
    from backend.api.metrics_builder import _ser_baseline, _ser_health, _ser_thresholds, _ser_values
    return {"values": _ser_values(m.values_config), "baseline": _ser_baseline(m.baseline_config),
            "thresholds": _ser_thresholds(m.thresholds_config), "health": _ser_health(m.health_config)}


def metric_meta(m: TestMetric) -> dict:
    s = m.system
    return {
        "metric_hash": m.metric_hash, "mon_system_ci": s.mon_system_ci, "it_service_ci": s.it_service_ci,
        "object_ci": m.object_ci or s.it_service_ci, "object_id": m.object_id, "object_name": m.object_name,
        "object_type": m.object_type or "service", "metric_id": m.mon_system_metric_id, "metric_name": m.metric_name,
        "metric_description": m.metric_description or m.metric_name, "metric_type": m.metric_type,
        "metric_group": m.metric_group, "metric_unit": m.metric_unit, "metric_period_sec": m.metric_period_sec,
    }


def metric_since(m: TestMetric) -> Optional[datetime]:
    """От какого момента считать «ухудшение»: запуск услуги, если он позже создания метрики."""
    return max((d.replace(tzinfo=None) for d in (m.created_at, m.system.started_at) if d), default=None)


def send_metric(m: TestMetric, db: Session, force_all: bool = False) -> dict:
    """
    Отправить метрику и записать результат в лог. force_all — METADATA и THRESHOLDS независимо от срока.
    Возвращает {ok, value, baseline, health, sent: [{kind, topic, offset, partition}]} или {ok: False, error}.
    """
    from agents.kafka_client import KafkaClient
    from agents.metrics_message_builder import compose
    from backend.api.metrics_settings import get_kafka_config

    now = utcnow()
    msg: dict = {}
    data_str: Optional[str] = None
    try:
        cfg = get_kafka_config(db)
        if not (cfg.get("kafka_bootstrap_servers") or "").strip() and not MOCK:
            raise RuntimeError("Не указан адрес Kafka — откройте «Kafka» в шапке раздела")
        msg = compose(metric_meta(m), metric_cfg(m), m.id, metric_since(m))
        data_str = json.dumps(msg["data"], ensure_ascii=False)
        queue = []
        if force_all or _due(m.last_metadata_sent_at, now):
            queue.append(("METADATA", cfg["kafka_topic_metadata"], json.dumps(msg["metadata"], ensure_ascii=False)))
        if msg["thresholds"] and (force_all or _due(m.last_thresholds_sent_at, now)):
            queue.append(("THRESHOLDS", cfg["kafka_topic_thresholds"], json.dumps(msg["thresholds"], ensure_ascii=False)))
        queue.append(("DATA", cfg["kafka_topic_data"], data_str))
        res = KafkaClient.send_many([(topic, body, m.metric_hash) for _, topic, body in queue], kafka_cfg=cfg)
        sent = [{"kind": kind, **r} for (kind, *_), r in zip(queue, res)]
        kinds = {x["kind"] for x in sent}
        m.last_sent_at = now
        if "METADATA" in kinds:
            m.last_metadata_sent_at = now
        if "THRESHOLDS" in kinds:
            m.last_thresholds_sent_at = now
        db.add(GenerationLog(test_metric_id=m.id, value_sent=msg["value"], baseline_sent=msg["baseline"], health_sent=msg["health"],
                             thresholds_sent="THRESHOLDS" in kinds, kafka_offset=sent[-1]["offset"], status="success",
                             message_json=data_str))
        if "METADATA" in kinds:          # раз в сутки на метрику — заодно чистка старого лога
            db.query(GenerationLog).filter(GenerationLog.test_metric_id == m.id, GenerationLog.sent_at < now - LOG_KEEP).delete()
        db.commit()
        return {"ok": True, "value": msg["value"], "baseline": msg["baseline"], "health": msg["health"], "sent": sent}
    except Exception as e:  # noqa: BLE001 — причина нужна пользователю в логе, расписание продолжается
        db.rollback()
        error = str(e)[:2000] or type(e).__name__
        db.add(GenerationLog(test_metric_id=m.id, value_sent=msg.get("value"), baseline_sent=msg.get("baseline"),
                             health_sent=msg.get("health"), status="error", error_message=error, message_json=data_str))
        db.commit()
        return {"ok": False, "error": error}
