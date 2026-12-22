"""
Настройки Kafka для Генератора метрик.
Хранятся в БД — переопределяют переменные окружения.
При переезде на Сбер-инфраструктуру достаточно обновить настройки через UI.

Подключение КШУ (ИФТ): SSL с клиентским сертификатом (mTLS), без SASL; топики SNSDELTA.KSHU_*_EVENT.V1.
Значения по умолчанию берутся из окружения (SHARK_ENV_FILE, пример — config/corporate.env.example).

Эндпоинты:
  GET  /api/metrics/settings, PUT /api/metrics/settings
  POST /api/metrics/kafka/check        — пошаговая проверка (файлы → DNS/TCP/TLS по брокерам → топики);
                                         можно передать несохранённые значения формы
  POST /api/metrics/kafka/cert-info    — что за клиентский сертификат и подходит ли ключ (без секретов)
  POST /api/metrics/kafka/ca-from-cert — скачать цепочку CA по AIA клиентского сертификата и сохранить как CA-файл
"""

import os
from datetime import datetime, timezone
from typing import Dict, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.orm import Session

from db.postgres import get_db
from db.metrics_models import MetricsSettings

router = APIRouter()

# Брокеры Kafka КШУ (ИФТ) — рабочее подключение «Метрик ОД» (решение владельца 22.12.2026: не вводить на каждой установке).
KSHU_BROKERS = "tvlsq-csmbo0002.delta.sbrf.ru:9093,tvlsq-csmbo0003.delta.sbrf.ru:9093,tvlsq-csmbo0004.delta.sbrf.ru:9093"
# Заглушка из .env репозитория: адресом брокера не считается, иначе она перекрывает рабочее значение.
_PLACEHOLDER = "localhost:9092"


def _env_brokers() -> str:
    v = os.getenv("KAFKA_BOOTSTRAP_SERVERS", "").strip()
    return v if v and v != _PLACEHOLDER else KSHU_BROKERS


# Дефолтные значения — берём из .env, чтобы при первом запуске уже были заполнены
_DEFAULTS: Dict[str, Dict[str, str]] = {
    "kafka_bootstrap_servers": {
        "value":       _env_brokers(),
        "description": "Адрес Kafka-брокера (host:port или host1:port1,host2:port2)",
    },
    "kafka_topic_data": {
        "value":       os.getenv("KAFKA_TOPIC_DATA", "SNSDELTA.KSHU_METRIC_EVENT.V1"),
        "description": "Kafka-топик DATA — значения метрик (каждый period_sec)",
    },
    "kafka_topic_metadata": {
        "value":       os.getenv("KAFKA_TOPIC_METADATA", "SNSDELTA.KSHU_METADATA_EVENT.V1"),
        "description": "Kafka-топик METADATA — описание метрики (при старте + каждые 24 ч)",
    },
    "kafka_topic_thresholds": {
        "value":       os.getenv("KAFKA_TOPIC_THRESHOLDS", "SNSDELTA.KSHU_THRESHOLDS_EVENT.V1"),
        "description": "Kafka-топик THRESHOLDS — пороги (при старте + каждые 24 ч, если включены)",
    },
    "kafka_security_protocol": {
        "value":       os.getenv("KAFKA_SECURITY_PROTOCOL", "SSL"),
        "description": "Протокол: PLAINTEXT · SASL_PLAINTEXT · SASL_SSL · SSL",
    },
    "kafka_sasl_mechanism": {
        "value":       os.getenv("KAFKA_SASL_MECHANISM", ""),
        "description": "SASL механизм: PLAIN · SCRAM-SHA-256 · SCRAM-SHA-512 · GSSAPI",
    },
    "kafka_sasl_username": {
        "value":       os.getenv("KAFKA_SASL_USERNAME", ""),
        "description": "SASL логин",
    },
    "kafka_sasl_password": {
        "value":       os.getenv("KAFKA_SASL_PASSWORD", ""),
        "description": "SASL пароль",
    },
    "kafka_ssl_cafile": {
        "value":       os.getenv("KAFKA_SSL_CAFILE", ""),
        "description": "Путь к CA-сертификату (для SSL/SASL_SSL)",
    },
    "kafka_ssl_certfile": {
        "value":       os.getenv("KAFKA_SSL_CERTFILE", ""),
        "description": "Путь к клиентскому сертификату Kafka (для mTLS)",
    },
    "kafka_ssl_keyfile": {
        "value":       os.getenv("KAFKA_SSL_KEYFILE", ""),
        "description": "Путь к приватному ключу клиентского сертификата Kafka",
    },
    "kafka_ssl_password": {
        "value":       os.getenv("KAFKA_SSL_PASSWORD", ""),
        "description": "Пароль приватного ключа Kafka, если ключ зашифрован",
    },
    "metric_send_timeout_sec": {
        "value":       "10",
        "description": "Таймаут отправки одного сообщения в Kafka (секунды)",
    },
}


# Прежние имена топиков по умолчанию: если в базе осталось ровно такое значение (его не меняли руками),
# оно заменяется новым именем топика КШУ.
_OLD_TOPIC_DEFAULTS = {
    "kafka_topic_data": "sber911.data",
    "kafka_topic_metadata": "sber911.metadata",
    "kafka_topic_thresholds": "sber911.thresholds",
}


# Отметка «заглушка localhost уже заменена»: замена разовая, localhost, введённый позже вручную, остаётся.
_KSHU_MARK = "kafka_kshu_defaults"
_CERT_KEYS = ("kafka_ssl_certfile", "kafka_ssl_keyfile", "kafka_ssl_cafile")


def _fill_kshu(db: Session) -> None:
    """Рабочее подключение КШУ вместо заглушки и пути к сертификатам, которые уже лежат в папке данных."""
    rows = {r.key: r for r in db.query(MetricsSettings).filter(MetricsSettings.key.like("kafka_%")).all()}
    if _KSHU_MARK not in rows:
        servers, protocol = rows["kafka_bootstrap_servers"], rows["kafka_security_protocol"]
        if (servers.value or "").strip() in ("", _PLACEHOLDER) and (protocol.value or "").upper() in ("", "PLAINTEXT", "SSL"):
            servers.value = _DEFAULTS["kafka_bootstrap_servers"]["value"]
            protocol.value = _DEFAULTS["kafka_security_protocol"]["value"]
        db.add(MetricsSettings(key=_KSHU_MARK, value="1", description="Подключение КШУ подставлено по умолчанию"))

    # Файлы загружены или восстановлены из копии, а пути пустые либо ведут в прежнюю папку Shark.
    from backend.api.app_settings import _FILES_DIR
    fresh = not any((rows[k].value or "").strip() for k in _CERT_KEYS)
    for key in _CERT_KEYS:
        path = (rows[key].value or "").strip()
        if (path and not os.path.exists(path)) or (not path and fresh):
            found = sorted(_FILES_DIR.glob(f"{key}.*")) if _FILES_DIR.is_dir() else []
            if found:
                rows[key].value = str(found[0])


def _ensure_defaults(db: Session):
    """Заполнить дефолтные настройки при первом запуске (идемпотентно); старые топики по умолчанию — на новые."""
    for key, meta in _DEFAULTS.items():
        row = db.query(MetricsSettings).filter(MetricsSettings.key == key).first()
        if not row:
            db.add(MetricsSettings(key=key, value=meta["value"], description=meta["description"]))
        elif key in _OLD_TOPIC_DEFAULTS and (row.value or "").strip() == _OLD_TOPIC_DEFAULTS[key]:
            row.value = meta["value"]
            row.updated_at = datetime.now(timezone.utc).replace(tzinfo=None)
    db.flush()
    _fill_kshu(db)
    db.commit()


def get_kafka_config(db: Session) -> dict:
    """Вернуть текущую Kafka-конфигурацию из БД (для планировщика)."""
    _ensure_defaults(db)
    rows = {r.key: r.value or "" for r in db.query(MetricsSettings).all()}
    return {k: rows.get(k, meta["value"]) for k, meta in _DEFAULTS.items()}


@router.get("/api/metrics/settings")
def get_settings(db: Session = Depends(get_db)):
    _ensure_defaults(db)
    rows = db.query(MetricsSettings).order_by(MetricsSettings.key).all()
    return {
        r.key: {
            "value":       r.value or "",
            "description": r.description or "",
            "updatedAt":   r.updated_at.isoformat() if r.updated_at else None,
        }
        for r in rows
    }


class SettingsUpdate(BaseModel):
    settings: Dict[str, str]


@router.put("/api/metrics/settings")
def update_settings(body: SettingsUpdate, db: Session = Depends(get_db)):
    _ensure_defaults(db)
    for key, value in body.settings.items():
        row = db.query(MetricsSettings).filter(MetricsSettings.key == key).first()
        if row:
            row.value = value
            row.updated_at = datetime.utcnow()
    db.commit()
    return {"ok": True}


# ── Проверка подключения и сертификаты ────────────────────────────────────────

_MASK = "●●●●●●●●●●●●"
_KAFKA_KEYS = [k for k in _DEFAULTS if k.startswith("kafka_")]


class KafkaCheckBody(BaseModel):
    """Несохранённые значения формы (необязательно). Маска секрета — взять сохранённое значение."""
    settings: Optional[Dict[str, str]] = None


def _effective(db: Session, override: Optional[Dict[str, str]]) -> dict:
    cfg = get_kafka_config(db)
    for k, v in (override or {}).items():
        if k in _KAFKA_KEYS and v != _MASK:
            cfg[k] = v
    return cfg


@router.post("/api/metrics/kafka/check")
def kafka_check(body: KafkaCheckBody, db: Session = Depends(get_db)):
    from agents.kafka_diag import diagnose, steps_json
    cfg = _effective(db, body.settings)
    topics = [cfg.get(k, "") for k in ("kafka_topic_data", "kafka_topic_metadata", "kafka_topic_thresholds")]
    steps = diagnose(cfg, [t for t in topics if t])
    return {"ok": bool(steps) and all(s.ok for s in steps), "steps": steps_json(steps)}


@router.post("/api/metrics/kafka/cert-info")
def kafka_cert_info(body: KafkaCheckBody, db: Session = Depends(get_db)):
    from dataclasses import asdict
    from agents.kafka_diag import cert_info
    cfg = _effective(db, body.settings)
    return asdict(cert_info(cfg.get("kafka_ssl_certfile", ""), cfg.get("kafka_ssl_keyfile", ""), cfg.get("kafka_ssl_password", "")))


@router.post("/api/metrics/kafka/ca-from-cert")
def kafka_ca_from_cert(body: KafkaCheckBody, db: Session = Depends(get_db)):
    """Цепочка CA по адресам AIA клиентского сертификата → файл рядом с остальными сертификатами настроек."""
    from agents.kafka_diag import build_ca_chain
    from backend.api.app_settings import _FILES_DIR
    cfg = _effective(db, body.settings)
    certfile = cfg.get("kafka_ssl_certfile", "")
    if not certfile:
        raise HTTPException(400, "Сначала загрузите клиентский сертификат")
    try:
        pem, names = build_ca_chain(certfile)
    except FileNotFoundError:
        raise HTTPException(400, f"Файл сертификата не найден: {certfile}")
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, str(e)[:400])
    _FILES_DIR.mkdir(parents=True, exist_ok=True)
    dest = _FILES_DIR / "kafka_ssl_cafile.pem"
    dest.write_text(pem, encoding="utf-8")
    row = db.query(MetricsSettings).filter(MetricsSettings.key == "kafka_ssl_cafile").first()
    if row:
        row.value = str(dest)
        row.updated_at = datetime.utcnow()
        db.commit()
    return {"path": str(dest), "chain": names}
