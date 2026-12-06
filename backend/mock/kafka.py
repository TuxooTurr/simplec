"""
Мок Kafka для «Просмотра Kafka» (`SHARK_MOCK=1`): брокер не нужен.

kafka-python ходит по TCP, а не по HTTP, поэтому перехват requests/httpx его не ловит — подменяем
`KafkaClient.list_topics`, `KafkaClient.fetch_recent` и `KafkaClient.fetch_more`.

Сценарий — как у настоящей цепочки МПР: номер МПР приходит в `mpr-in`, ОДИН раз появляется в
`agent-in` вместе с `contextId`, а дальше `agent-in` и `agent-out` обмениваются сообщениями только
по `contextId`. Поиск по номеру МПР находит 2 сообщения; режим «Агент» по ключу связи — весь путь.

Отправка (генераторы инцидентов и МПР) тоже без брокера: `KafkaClient._build_producer` отдаёт MockProducer —
сообщения копятся в памяти процесса (SENT) и видны в «Просмотре Kafka» в своих топиках.
"""
from __future__ import annotations

import json
import uuid
from datetime import datetime, timedelta, timezone

CHAIN_TOPICS = ["mpr-in", "agent-in", "agent-out"]
NOISE_TOPICS = ["agent-heartbeat", "mpr-audit"]
CONTEXTS = 40
_START = datetime(2026, 12, 4, 9, 0, tzinfo=timezone.utc)


def mpr(n: int) -> str:
    return f"MPR-{100120 + n}"


def context_id(n: int) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"shark-mock-ctx-{n}"))


def _ms(dt: datetime) -> int:
    return int(dt.timestamp() * 1000)


# Отправленное через MockProducer: топик → сообщения в формате fetch_recent. Живёт до перезапуска бэкенда.
SENT: dict[str, list[dict]] = {}


class _Meta:
    def __init__(self, topic: str, partition: int, offset: int, timestamp: int):
        self.topic, self.partition, self.offset, self.timestamp = topic, partition, offset, timestamp


class _Future:
    def __init__(self, meta: _Meta):
        self._meta = meta

    def get(self, timeout=None) -> _Meta:
        return self._meta


class MockProducer:
    """Как KafkaProducer: send → future с partition/offset. Значение должно быть bytes, иначе ошибка, как у настоящего."""

    def send(self, topic: str, value=None, key=None, partition=None, headers=None):
        if value is not None and not isinstance(value, (bytes, bytearray)):
            raise TypeError("value must be bytes")
        box = SENT.setdefault(topic, [])
        msg = {"offset": len(box), "partition": int(partition or 0), "timestamp": _ms(datetime.now(timezone.utc)),
               "key": key.decode("utf-8") if isinstance(key, (bytes, bytearray)) else key,
               "value": value.decode("utf-8") if value is not None else None,
               "headers": [[k, v.decode("utf-8", "replace") if isinstance(v, (bytes, bytearray)) else v] for k, v in headers or []]}
        box.append(msg)
        return _Future(_Meta(topic, msg["partition"], msg["offset"], msg["timestamp"]))

    def flush(self, timeout=None) -> None:
        pass

    def close(self, timeout=None) -> None:
        pass


def topics() -> list[str]:
    return sorted(set(CHAIN_TOPICS + NOISE_TOPICS) | set(SENT))


def _events(n: int) -> list[tuple[str, int, dict, list]]:
    """(топик, задержка мс, тело, заголовки) одного МПР."""
    num, ctx = mpr(n), context_id(n)
    region = ["Москва", "Казань", "Самара"][n % 3]
    ev = [
        ("mpr-in", 0, {"mprNumber": num, "type": "MPR_CREATED", "region": region, "phone": f"+7900{n:07d}"},
         [["from", "mpr-gateway"], ["to", "mpr-router"]]),
        ("agent-in", 700, {"mprNumber": num, "contextId": ctx, "command": "START_PROCESSING", "region": region},
         [["from", "mpr-router"], ["to", "agent"]]),
        ("agent-out", 1500, {"contextId": ctx, "status": "ACCEPTED", "agent": f"agent-{n % 4}"},
         [["from", "agent"], ["to", "mpr-router"]]),
        ("agent-in", 2600, {"contextId": ctx, "command": "ENRICH", "fields": ["address", "category"]},
         [["from", "mpr-router"], ["to", "agent"]]),
        ("agent-out", 4100, {"contextId": ctx, "status": "ENRICHED", "category": ["ДТП", "Пожар", "Медпомощь"][n % 3]},
         [["from", "agent"], ["to", "mpr-router"]]),
    ]
    if n % 6 == 5:  # каждый 6-й МПР падает на агенте — видно ошибку в конце пути
        ev.append(("agent-out", 5200, {"contextId": ctx, "status": "ERROR", "error": "timeout geo-service"},
                   [["from", "agent"], ["to", "mpr-router"]]))
    else:
        ev.append(("agent-out", 5200, {"contextId": ctx, "status": "DONE", "result": "dispatched"},
                   [["from", "agent"], ["to", "mpr-router"]]))
    ev.append(("mpr-audit", 6000, {"audit": "closed", "contextRef": ctx}, [["from", "audit"]]))
    return ev


def _messages(topic: str) -> list[dict]:
    if topic in SENT:
        return list(SENT[topic])
    raw: list[dict] = []
    for n in range(CONTEXTS):
        base = _START + timedelta(minutes=2 * n)
        for t, delay, body, headers in _events(n):
            if t == topic:
                raw.append({"ts": base + timedelta(milliseconds=delay), "key": body.get("contextId") or body.get("mprNumber"),
                            "value": body, "headers": headers})
        if topic == "agent-heartbeat":
            raw.append({"ts": base + timedelta(seconds=30), "key": None,
                        "value": {"alive": True, "node": f"agent-{n % 4}"}, "headers": []})
    raw.sort(key=lambda m: m["ts"])
    return [
        {"offset": i, "partition": 0, "timestamp": _ms(m["ts"]), "key": m["key"],
         "value": json.dumps(m["value"], ensure_ascii=False), "headers": m["headers"]}
        for i, m in enumerate(raw)
    ]


def fetch_recent(topic: str, limit: int = 50) -> list[dict]:
    msgs = _messages(topic)
    msgs.sort(key=lambda m: m["timestamp"], reverse=True)
    return msgs[:max(1, int(limit or 50))]


def fetch_more(topic: str, seen: dict, limit: int = 500) -> list[dict]:
    """Как KafkaClient.fetch_more: новые после прочитанного и порция более старых (одна партиция 0)."""
    msgs = _messages(topic)
    r = (seen or {}).get(0) or (seen or {}).get("0")
    if not r:
        out = msgs[-limit:]
    else:
        lo, hi = int(r[0]), int(r[1])
        out = [m for m in msgs if m["offset"] > hi][-limit:] + [m for m in msgs if lo - limit <= m["offset"] < lo]
    return sorted(out, key=lambda m: m["timestamp"], reverse=True)


def install() -> None:
    from agents.kafka_client import KafkaClient

    KafkaClient.list_topics = classmethod(lambda cls, kafka_cfg=None: topics())  # type: ignore[method-assign]
    KafkaClient.fetch_recent = classmethod(  # type: ignore[method-assign]
        lambda cls, topic, limit=50, kafka_cfg=None: fetch_recent(topic, limit))
    KafkaClient.fetch_more = classmethod(  # type: ignore[method-assign]
        lambda cls, topic, seen, limit=500, kafka_cfg=None: fetch_more(topic, seen, limit))
    KafkaClient._build_producer = staticmethod(lambda kafka_cfg=None: MockProducer())  # type: ignore[method-assign]
