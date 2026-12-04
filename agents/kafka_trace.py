"""
Трассировка параметра по нескольким топикам Kafka — режим «Агент» в «Просмотре Kafka».

Задача: по одному параметру (номер МПР, телефон…) восстановить весь путь обработки, даже когда
дальше по цепочке сообщения связаны уже другим идентификатором. Пример: номер МПР приходит в
`mpr-in`, один раз появляется в `agent-in` вместе с `contextId`, а дальше `agent-in`/`agent-out`
обмениваются сообщениями только по `contextId` — поиск по номеру МПР их не найдёт.

Как работает:
  1. Каждый выбранный топик читается ОДИН раз (последние `depth` сообщений) — дальше всё в памяти.
  2. Прыжок 0: ищем исходный параметр во всех топиках (value, key, заголовки; без учёта регистра).
  3. Из найденных сообщений достаём ключи связи (поля contextId, correlationId… и поля из шаблона)
     и ищем уже их — прыжок 1, 2, … пока появляются новые идентификаторы или не исчерпан лимит.
  4. ИИ-слой (необязателен): по «навыку» шаблона подсказывает, какие ещё значения связывают
     сообщения. Подсказки только ДОБАВЛЯЮТСЯ к правилам — цепочка по ключам связи не обрывается,
     даже если модель недоступна или ответила мусором. Значение принимается, только если оно
     буквально есть в найденном сообщении (защита от выдуманных идентификаторов).

Защита от «расползания»: значение, которое совпадает с большой долей сообщений топика (статус,
регион, имя сервиса), считается шумом и не используется как ключ связи.
"""

from __future__ import annotations

import json
import re
from typing import Callable, Iterable, Optional

# Поля, которые по умолчанию связывают сообщения одного процесса. Сравнение — без регистра,
# подчёркиваний и дефисов: contextId = context_id = CONTEXT-ID.
DEFAULT_LINK_KEYS = [
    "contextId", "correlationId", "requestId", "traceId", "sessionId", "conversationId", "processId",
]
DEFAULT_MAX_HOPS = 4
MAX_HOPS_LIMIT = 8
MAX_ITEMS = 1000
MIN_TERM_LEN = 4
NOISE_RATIO = 0.3      # значение совпало с >30% сообщений топика — шум
NOISE_MIN_TOPIC = 20   # …но только если в топике достаточно сообщений, чтобы судить

Chooser = Callable[[dict], dict]


def norm_key(name: str) -> str:
    return re.sub(r"[^0-9a-zа-яё]", "", str(name or "").lower())


def msg_id(topic: str, m: dict) -> str:
    return f"{topic}::{m.get('partition')}-{m.get('offset')}"


def matches(msg: dict, needle: str) -> bool:
    """Подстрока без учёта регистра в value, key и заголовках — как обычный фильтр раздела."""
    if not needle:
        return True
    n = needle.lower()
    if n in (msg.get("value") or "").lower():
        return True
    if n in str(msg.get("key") or "").lower():
        return True
    for h in msg.get("headers") or []:
        try:
            if n in f"{h[0]}{h[1]}".lower():
                return True
        except (IndexError, TypeError):
            continue
    return False


def _walk(obj, name: str = "") -> Iterable[tuple[str, str]]:
    if isinstance(obj, dict):
        for k, v in obj.items():
            yield from _walk(v, str(k))
    elif isinstance(obj, list):
        for v in obj:
            yield from _walk(v, name)
    elif isinstance(obj, bool) or obj is None:
        return
    elif isinstance(obj, (str, int, float)):
        yield name, str(obj)


def fields(msg: dict) -> list[tuple[str, str]]:
    """Плоский список (имя поля, значение): листья JSON-тела, ключ сообщения и заголовки."""
    out: list[tuple[str, str]] = []
    raw = msg.get("value") or ""
    try:
        out.extend(_walk(json.loads(raw)))
    except (ValueError, TypeError):
        pass
    if msg.get("key"):
        out.append(("key", str(msg["key"])))
    for h in msg.get("headers") or []:
        try:
            if h[1] is not None:
                out.append((str(h[0]), str(h[1])))
        except (IndexError, TypeError):
            continue
    return out


def link_candidates(msg: dict, link_keys: Iterable[str]) -> list[tuple[str, str]]:
    wanted = {norm_key(k) for k in link_keys if norm_key(k)}
    seen: set[str] = set()
    out: list[tuple[str, str]] = []
    for name, value in fields(msg):
        v = value.strip()
        if norm_key(name) in wanted and len(v) >= MIN_TERM_LEN and v not in seen:
            seen.add(v)
            out.append((name, v))
    return out


def _msg_text(m: dict) -> str:
    return " ".join([m.get("value") or "", str(m.get("key") or "")] +
                    [f"{h[0]} {h[1]}" for h in (m.get("headers") or []) if len(h) > 1])


LINK_LOOKBACK = 300     # насколько назад искать «родителя» сообщения


def link_items(items: list[dict], link_keys: Iterable[str]) -> list[dict]:
    """
    Связи между найденными сообщениями (уже по времени): у сообщения «родитель» — ближайшее более раннее
    сообщение, в котором есть то же значение ключа связи (contextId…) или значение, по которому оно найдено.
    Так видно, что запрос ушёл в agent-in, а ответ на него пришёл в agent-out. Возвращает копии с полями
    parent (id или ""), link_field, link_value.
    """
    keys = list(link_keys)
    texts = [_msg_text(it).lower() for it in items]
    out: list[dict] = []
    for i, it in enumerate(items):
        cands: list[tuple[str, str]] = list(link_candidates(it, keys))
        via = str(it.get("via") or "").strip()
        if len(via) >= MIN_TERM_LEN and all(v != via for _, v in cands):
            cands.append((str(it.get("via_field") or "значение"), via))
        parent, field, value = "", "", ""
        for j in range(i - 1, max(-1, i - 1 - LINK_LOOKBACK), -1):
            hit = next(((f, v) for f, v in cands if v.lower() in texts[j]), None)
            if hit:
                parent, (field, value) = items[j]["id"], hit
                break
        out.append({**it, "parent": parent, "link_field": field, "link_value": value})
    return out


class Trace:
    """Состояние одной трассировки. Пишет шаги в `steps` — их показывает чат как реплики агента."""

    def __init__(self, cache: dict[str, list[dict]], query: str, link_keys: Optional[list[str]] = None,
                 max_hops: int = DEFAULT_MAX_HOPS, chooser: Optional[Chooser] = None,
                 on_change: Optional[Callable[[], None]] = None,
                 cancelled: Callable[[], bool] = lambda: False):
        self.cache = cache
        self.query = query.strip()
        self.link_keys = list(dict.fromkeys([*DEFAULT_LINK_KEYS, *(link_keys or [])]))
        self.max_hops = max(0, min(int(max_hops), MAX_HOPS_LIMIT))
        self.chooser = chooser
        self.on_change = on_change or (lambda: None)
        self.cancelled = cancelled
        self.items: dict[str, dict] = {}
        self.terms: list[dict] = []          # по каким значениям шли: {value, field, topic, hop, source}
        self.steps: list[dict] = []
        self.truncated = False

    def step(self, kind: str, text: str, **extra) -> None:
        self.steps.append({"kind": kind, "text": text, **extra})
        self.on_change()

    def _search(self, term: dict, hop: int) -> list[dict]:
        value = term["value"]
        new: list[dict] = []
        per_topic: dict[str, int] = {}
        for topic, msgs in self.cache.items():
            hits = [m for m in msgs if matches(m, value)]
            # Шум: значение, совпавшее с заметной долей топика, не связывает конкретный процесс
            if term["source"] != "query" and len(msgs) >= NOISE_MIN_TOPIC and len(hits) > len(msgs) * NOISE_RATIO:
                self.step("warn", f"«{value}» встречается в {len(hits)} из {len(msgs)} сообщений {topic} — "
                                  "похоже на общее значение, по нему в этом топике не иду.", topic=topic)
                continue
            for m in hits:
                mid = msg_id(topic, m)
                if mid in self.items:
                    continue
                if len(self.items) >= MAX_ITEMS:
                    self.truncated = True
                    break
                item = {**m, "id": mid, "topic": topic, "hop": hop, "via": value, "via_field": term["field"]}
                self.items[mid] = item
                new.append(item)
                per_topic[topic] = per_topic.get(topic, 0) + 1
        if per_topic:
            where = ", ".join(f"{t} — {n}" for t, n in per_topic.items())
            self.step("found", f"По «{value}» найдено {len(new)}: {where}.", term=value, hop=hop)
        elif hop == 0:
            self.step("empty", f"«{value}» не найден ни в одном выбранном топике в пределах глубины поиска.")
        return new

    def _next_terms(self, new_items: list[dict], hop: int) -> list[dict]:
        known = {t["value"].lower() for t in self.terms}
        rule: list[dict] = []
        for it in new_items:
            for name, value in link_candidates(it, self.link_keys):
                if value.lower() in known:
                    continue
                known.add(value.lower())
                rule.append({"value": value, "field": name, "topic": it["topic"], "hop": hop + 1, "source": "rule"})
        for t in rule:
            self.step("link", f"В {t['topic']} нашёл {t['field']} = {t['value']} — ищу дальше по нему.",
                      term=t["value"], field=t["field"], topic=t["topic"])

        if self.chooser and new_items and not self.cancelled():
            extra = self._ask_chooser(new_items, rule, known, hop)
            rule.extend(extra)
        return rule

    def _ask_chooser(self, new_items: list[dict], rule: list[dict], known: set[str], hop: int) -> list[dict]:
        try:
            answer = self.chooser({
                "query": self.query, "hop": hop, "items": new_items,
                "already": [t["value"] for t in self.terms] + [t["value"] for t in rule],
            }) or {}
        except Exception as e:  # noqa: BLE001 — ИИ не обязателен: цепочка идёт по правилам
            self.step("warn", f"ИИ-слой не ответил ({str(e)[:160]}) — продолжаю по ключам связи.")
            return []
        if answer.get("comment"):
            self.step("agent", str(answer["comment"])[:600])
        texts = {it["id"]: _msg_text(it) for it in new_items}
        out: list[dict] = []
        for f in answer.get("follow") or []:
            value = str(f.get("value") if isinstance(f, dict) else f).strip()
            field = str(f.get("field") or "ИИ") if isinstance(f, dict) else "ИИ"
            if len(value) < MIN_TERM_LEN or value.lower() in known:
                continue
            src = next((it for it in new_items if value in texts[it["id"]]), None)
            if not src:  # выдуманное значение — в найденных сообщениях его нет
                continue
            known.add(value.lower())
            out.append({"value": value, "field": field, "topic": src["topic"], "hop": hop + 1, "source": "llm"})
            self.step("link", f"ИИ: в {src['topic']} связь {field} = {value} — ищу дальше по нему.",
                      term=value, field=field, topic=src["topic"], source="llm")
        return out

    def run(self) -> None:
        frontier = [{"value": self.query, "field": "запрос", "topic": "", "hop": 0, "source": "query"}]
        for hop in range(self.max_hops + 1):
            if self.cancelled() or not frontier:
                break
            self.terms.extend(frontier)
            new_items: list[dict] = []
            for term in frontier:
                if self.cancelled():
                    break
                new_items.extend(self._search(term, hop))
            if self.truncated:
                self.step("warn", f"Найдено больше {MAX_ITEMS} сообщений — дальше не ищу, показаны первые.")
                break
            if hop == self.max_hops:
                if new_items and self._next_terms_preview(new_items):
                    self.step("warn", f"Достигнут предел прыжков ({self.max_hops}) — в найденном есть ещё "
                                      "ключи связи. Увеличьте число прыжков, если путь не полный.")
                break
            frontier = self._next_terms(new_items, hop)

    def _next_terms_preview(self, new_items: list[dict]) -> bool:
        known = {t["value"].lower() for t in self.terms}
        return any(v.lower() not in known for it in new_items for _, v in link_candidates(it, self.link_keys))

    def result_items(self) -> list[dict]:
        """Сверху вниз от самого раннего; у каждого — связь с предыдущим сообщением того же процесса."""
        items = sorted(self.items.values(), key=lambda m: (m.get("timestamp") or 0, m["topic"], m.get("offset") or 0))
        return link_items(items, self.link_keys)

    def path_summary(self) -> str:
        items = self.result_items()
        if not items:
            return f"Путь по «{self.query}» не найден."
        order: list[str] = []
        counts: dict[str, int] = {}
        for it in items:
            if it["topic"] not in counts:
                order.append(it["topic"])
            counts[it["topic"]] = counts.get(it["topic"], 0) + 1
        chain = " → ".join(f"{t} ({counts[t]})" for t in order)
        links = [f"{t['field']}={t['value']}" for t in self.terms if t["source"] != "query"]
        tail = f" Связи: {', '.join(links[:8])}{'…' if len(links) > 8 else ''}." if links else ""
        return f"Найдено {len(items)} сообщ. в {len(order)} топиках: {chain}.{tail}"


# ── ИИ-слой ────────────────────────────────────────────────────────────────────

def _compact(it: dict, limit: int = 700) -> str:
    v = (it.get("value") or "").replace("\n", " ")
    return f"[{it['topic']}] key={it.get('key') or '—'} value={v[:limit]}{'…' if len(v) > limit else ''}"


def chooser_prompt(skill: str, ctx: dict) -> str:
    items = "\n".join(_compact(it) for it in ctx["items"][:25])
    already = ", ".join(ctx["already"][:40]) or "—"
    return (
        "Ты — агент трассировки сообщений Kafka. Цель: восстановить ВЕСЬ путь обработки по исходному "
        "параметру через все топики, не обрывая цепочку, когда дальше сообщения связаны другим идентификатором.\n"
        f"Навык (правила этой цепочки от пользователя):\n{skill.strip() or '— не задан —'}\n\n"
        f"Исходный параметр: {ctx['query']}\n"
        f"Уже ищем по значениям: {already}\n\n"
        f"Новые найденные сообщения:\n{items}\n\n"
        "Какие ЕЩЁ значения из этих сообщений связывают их с продолжением процесса в других сообщениях "
        "(идентификаторы контекста, заявки, корреляции)? Не предлагай общие значения (статусы, регионы, "
        "имена сервисов, даты) и значения из списка «уже ищем». Бери значения дословно из сообщений.\n"
        'Ответ — только JSON: {"follow": [{"field": "имя поля", "value": "значение"}], '
        '"comment": "одна-две фразы, что видно в пути"}'
    )


def summary_prompt(skill: str, query: str, items: list[dict]) -> str:
    lines = "\n".join(_compact(it, 300) for it in items[:40])
    return (
        "Кратко (3–5 предложений, по-русски) опиши путь обработки по сообщениям Kafka ниже: где появился "
        f"параметр «{query}», куда передан, чем закончилось, есть ли признаки обрыва или ошибки. "
        "Не выдумывай того, чего нет в сообщениях.\n"
        f"Навык пользователя:\n{skill.strip() or '—'}\n\nСообщения по времени:\n{lines}"
    )


def parse_json_answer(text: str) -> dict:
    """Достаёт JSON-объект из ответа модели (в т.ч. обёрнутый в ```json)."""
    m = re.search(r"\{.*\}", text or "", re.S)
    if not m:
        raise ValueError("в ответе нет JSON")
    data = json.loads(m.group(0))
    if not isinstance(data, dict):
        raise ValueError("ответ не объект")
    return data
