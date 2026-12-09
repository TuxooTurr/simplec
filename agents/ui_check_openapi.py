"""Сценарии «Проверки UI» из документа OpenAPI 3.x / Swagger 2.0 (JSON или YAML).

Каждая операция (метод + путь) → шаг «Запрос к API»: адрес с примерами path-параметров, обязательные query и заголовки,
тело JSON по примеру или схеме, ожидаемый статус (наименьший 2xx из responses) и обязательные поля ответа.
Генерация детерминированная, без LLM: структура метода уже описана в документе, а прогон должен быть повторяемым.
Модель здесь только угадывала бы то, что в документе записано точно.

Безопасность стенда: по умолчанию берутся только читающие методы (GET, HEAD). POST/PUT/PATCH/DELETE — по явной
галочке: они меняют данные стенда. Негативные проверки (без обязательных параметров → 4xx) — тоже по галочке.
"""
from __future__ import annotations

import json
import re
import threading
from typing import Any, Callable
from urllib.parse import quote, urlencode, urlsplit

from agents.ui_check_scenario import DEFAULT_IGNORE, MAX_STEPS, Scenario, Source, Step

METHODS = ("get", "head", "post", "put", "patch", "delete", "options")
SAFE = {"GET", "HEAD", "OPTIONS"}
MAX_OPERATIONS = 2000
MAX_SPEC_BYTES = 5 * 1024 * 1024
_DEPTH = 5


class SpecError(ValueError):
    """Документ не разобран как OpenAPI — текст для пользователя."""


def load(text: str) -> dict:
    if len(text.encode("utf-8", "ignore")) > MAX_SPEC_BYTES:
        raise SpecError("Документ больше 5 МБ — разделите его или удалите лишние схемы.")
    text = text.lstrip("﻿")
    try:
        spec = json.loads(text)
    except ValueError:
        import yaml
        try:
            spec = yaml.safe_load(text)
        except yaml.YAMLError as exc:
            mark = getattr(exc, "problem_mark", None)
            where = f" (строка {mark.line + 1})" if mark else ""
            raise SpecError(f"Файл не читается ни как JSON, ни как YAML{where}.") from exc
    if not isinstance(spec, dict) or not (str(spec.get("openapi", "")).startswith("3") or str(spec.get("swagger", "")) == "2.0"):
        raise SpecError("Это не OpenAPI: нет поля «openapi: 3.x» или «swagger: 2.0».")
    if not isinstance(spec.get("paths"), dict) or not spec["paths"]:
        raise SpecError("В документе нет методов (раздел paths пуст).")
    return spec


# ── Ссылки и примеры ─────────────────────────────────────────────────────────

def _ref(spec: dict, obj: Any, seen: frozenset = frozenset()) -> Any:
    """Разворачивает локальный $ref (#/components/…, #/definitions/…). Циклы и внешние ссылки — пустой объект."""
    while isinstance(obj, dict) and "$ref" in obj:
        ref = str(obj["$ref"])
        if not ref.startswith("#/") or ref in seen:
            return {}
        seen = seen | {ref}
        cur: Any = spec
        for part in ref[2:].split("/"):
            part = part.replace("~1", "/").replace("~0", "~")
            cur = cur.get(part) if isinstance(cur, dict) else None
        obj = cur if cur is not None else {}
    return obj


def sample(spec: dict, schema: Any, depth: int = 0, seen: frozenset = frozenset()) -> Any:
    """Пример значения по схеме: example → default → enum → по типу и формату."""
    if isinstance(schema, dict) and "$ref" in schema:
        ref = schema["$ref"]
        if ref in seen or depth > _DEPTH:
            return {}
        return sample(spec, _ref(spec, schema), depth, seen | {ref})
    if not isinstance(schema, dict):
        return "string"
    for key in ("example", "default"):
        if key in schema:
            return schema[key]
    if isinstance(schema.get("examples"), list) and schema["examples"]:
        return schema["examples"][0]
    if schema.get("enum"):
        return schema["enum"][0]
    if "allOf" in schema:
        out: dict = {}
        for part in schema["allOf"]:
            val = sample(spec, part, depth + 1, seen)
            if isinstance(val, dict):
                out.update(val)
        return out
    for key in ("oneOf", "anyOf"):
        if schema.get(key):
            return sample(spec, schema[key][0], depth + 1, seen)
    typ = schema.get("type")
    if isinstance(typ, list):
        typ = next((t for t in typ if t != "null"), "string")
    if typ == "object" or (not typ and "properties" in schema):
        if depth > _DEPTH:
            return {}
        return {name: sample(spec, sub, depth + 1, seen) for name, sub in (schema.get("properties") or {}).items()}
    if typ == "array":
        return [] if depth > _DEPTH else [sample(spec, schema.get("items") or {}, depth + 1, seen)]
    if typ in ("integer", "number"):
        low = schema.get("minimum")
        return low if isinstance(low, (int, float)) else 1
    if typ == "boolean":
        return True
    fmt = schema.get("format", "")
    return {"date": "2026-01-01", "date-time": "2026-01-01T00:00:00Z", "uuid": "00000000-0000-0000-0000-000000000001",
            "email": "qa@example.ru", "uri": "https://example.ru", "byte": "c3RyaW5n", "ipv4": "127.0.0.1"}.get(fmt, "string")


def _param_value(spec: dict, p: dict) -> str:
    for key in ("example", "default"):
        if key in p:
            return str(p[key])
    if isinstance(p.get("examples"), dict) and p["examples"]:
        first = _ref(spec, next(iter(p["examples"].values())))
        if isinstance(first, dict) and "value" in first:
            return str(first["value"])
    val = sample(spec, p.get("schema") or {k: p[k] for k in ("type", "format", "enum", "items", "default") if k in p})
    return val if isinstance(val, str) else json.dumps(val, ensure_ascii=False)


# ── Сервер и операции ────────────────────────────────────────────────────────

def servers(spec: dict) -> list[str]:
    if str(spec.get("swagger")) == "2.0":
        host = spec.get("host", "")
        if not host:
            return []
        schemes = spec.get("schemes") or ["https"]
        return [f"{s}://{host}{spec.get('basePath', '')}".rstrip("/") for s in schemes]
    out = []
    for s in spec.get("servers") or []:
        if not isinstance(s, dict) or not s.get("url"):
            continue
        url = str(s["url"])
        for name, var in (s.get("variables") or {}).items():
            url = url.replace("{" + name + "}", str((var or {}).get("default", "")))
        out.append(url.rstrip("/"))
    return out


def operations(spec: dict) -> list[dict]:
    """Все операции документа: метод, путь, тег, описание, параметры (с учётом общих параметров пути)."""
    out = []
    for path, item in (spec.get("paths") or {}).items():
        item = _ref(spec, item)
        if not isinstance(item, dict):
            continue
        common = [_ref(spec, p) for p in item.get("parameters") or []]
        for m in METHODS:
            op = item.get(m)
            if not isinstance(op, dict):
                continue
            params = {(p.get("in"), p.get("name")): p for p in common if isinstance(p, dict)}
            params.update({(p.get("in"), p.get("name")): p for p in (_ref(spec, x) for x in op.get("parameters") or []) if isinstance(p, dict)})
            tags = op.get("tags") or ["Без тега"]
            out.append({"id": op.get("operationId") or f"{m.upper()} {path}", "method": m.upper(), "path": str(path),
                        "tag": str(tags[0]), "summary": str(op.get("summary") or op.get("description") or "")[:300],
                        "deprecated": bool(op.get("deprecated")), "op": op, "params": list(params.values())})
            if len(out) >= MAX_OPERATIONS:
                return out
    return out


def summary(spec: dict) -> dict:
    """Что в документе — для формы до генерации: сервер, теги с числом методов, сколько изменяющих."""
    ops = operations(spec)
    tags: dict[str, dict] = {}
    for o in ops:
        t = tags.setdefault(o["tag"], {"name": o["tag"], "operations": 0, "unsafe": 0})
        t["operations"] += 1
        t["unsafe"] += o["method"] not in SAFE
    info = spec.get("info") or {}
    return {"title": str(info.get("title") or "OpenAPI")[:200], "version": str(info.get("version") or ""),
            "spec": f"OpenAPI {spec['openapi']}" if spec.get("openapi") else "Swagger 2.0", "servers": servers(spec),
            "operations": len(ops), "unsafe": sum(o["method"] not in SAFE for o in ops), "tags": list(tags.values()),
            "truncated": len(ops) >= MAX_OPERATIONS}


def _expected(spec: dict, op: dict) -> tuple[str, list[str]]:
    """Ожидаемый статус и обязательные поля JSON-ответа."""
    codes = [str(c) for c in (op.get("responses") or {})]
    ok = sorted(c for c in codes if re.fullmatch(r"2\d\d", c))
    status = ok[0] if ok else next((c for c in sorted(codes) if re.fullmatch(r"[1-5]\d\d", c)), "2xx")
    resp = _ref(spec, (op.get("responses") or {}).get(status) or {})
    schema = None
    if isinstance(resp, dict):
        if isinstance(resp.get("content"), dict):
            media = resp["content"].get("application/json") or next(
                (v for k, v in resp["content"].items() if "json" in k), None)
            schema = (media or {}).get("schema")
        else:
            schema = resp.get("schema")
    schema = _ref(spec, schema) if schema else None
    fields = []
    if isinstance(schema, dict):
        if "allOf" in schema:
            for part in schema["allOf"]:
                fields += list((_ref(spec, part) or {}).get("required") or [])
        fields += list(schema.get("required") or [])
    return status, [str(f) for f in dict.fromkeys(fields)][:10]


def _body(spec: dict, op: dict, params: list[dict]) -> tuple[str, str, bool]:
    """Тело запроса (JSON-текст), Content-Type и обязательно ли тело."""
    rb = _ref(spec, op.get("requestBody")) if op.get("requestBody") else None
    if isinstance(rb, dict) and isinstance(rb.get("content"), dict):
        ctype, media = next(((k, v) for k, v in rb["content"].items() if "json" in k), next(iter(rb["content"].items()), ("", {})))
        media = media or {}
        if "example" in media:
            val = media["example"]
        elif isinstance(media.get("examples"), dict) and media["examples"]:
            val = (_ref(spec, next(iter(media["examples"].values()))) or {}).get("value", {})
        else:
            val = sample(spec, media.get("schema") or {})
        text = val if isinstance(val, str) else json.dumps(val, ensure_ascii=False, indent=1)
        return text, ctype, bool(rb.get("required"))
    body_param = next((p for p in params if p.get("in") == "body"), None)       # Swagger 2.0
    if body_param:
        val = sample(spec, body_param.get("schema") or {})
        return json.dumps(val, ensure_ascii=False, indent=1), "application/json", bool(body_param.get("required"))
    return "", "", False


def operation_steps(spec: dict, o: dict, *, negative: bool) -> list[Step]:
    op, params = o["op"], o["params"]
    path = o["path"]
    for p in params:
        if p.get("in") == "path":
            path = path.replace("{" + str(p.get("name")) + "}", quote(_param_value(spec, p), safe=""))
    query = {p["name"]: _param_value(spec, p) for p in params if p.get("in") == "query" and p.get("required") and p.get("name")}
    headers = {str(p["name"]): _param_value(spec, p) for p in params
               if p.get("in") == "header" and p.get("required") and p.get("name") and str(p["name"]).lower() != "authorization"}
    body, ctype, body_required = _body(spec, op, params)
    if body and ctype and "json" not in ctype:
        headers.setdefault("Content-Type", ctype)
    status, fields = _expected(spec, op)
    url = path + (("?" + urlencode(query)) if query else "")
    title = o["summary"] or o["id"]
    note = f"{o['method']} {o['path']} — {title}"[:2000]
    if any(p.get("in") == "path" for p in params):
        note += " · path-параметры — примеры из документа, замените тестовыми данными или {{переменной}}"
    steps = [Step(action="api", method=o["method"], url=url, headers=headers, body=body, expect_status=status,
                  expect_json=fields, note=note[:2000], expected=f"HTTP {status}" + (f", поля {', '.join(fields)}" if fields else ""))]
    if negative and (query or body_required):
        steps.append(Step(action="api", method=o["method"], url=path, headers=headers, body="", expect_status="4xx",
                          note=f"Негатив: {o['method']} {o['path']} без обязательных параметров"[:2000],
                          expected="Ошибка клиента 4xx, а не 2xx и не 5xx"))
    return steps


def build(spec: dict, *, base_url: str = "", tags: list[str] | None = None, include_unsafe: bool = False,
          negative: bool = False, split_by_tag: bool = False, name: str = "",
          progress: Callable[[int, int], None] | None = None, stop: threading.Event | None = None) -> dict:
    """Документ → сценарии. Синхронно (вызывать в потоке); stop — отмена между операциями."""
    info = summary(spec)
    base = (base_url or next(iter(info["servers"]), "")).strip().rstrip("/")
    warnings: list[str] = []
    if not base:
        warnings.append("В документе нет адреса сервера (servers/host) — задайте базовый адрес в сценарии.")
    elif not urlsplit(base).scheme:
        warnings.append(f"Адрес сервера «{base}» относительный — задайте полный базовый адрес стенда в сценарии.")
        base = ""
    wanted = set(tags or [])
    ops = [o for o in operations(spec) if not wanted or o["tag"] in wanted]
    skipped = [o for o in ops if o["method"] not in SAFE and not include_unsafe]
    ops = [o for o in ops if include_unsafe or o["method"] in SAFE]
    if skipped:
        warnings.append(f"Пропущено изменяющих методов (POST/PUT/PATCH/DELETE): {len(skipped)}. "
                        "Включите их отдельно — они меняют данные стенда.")
    if not ops:
        raise SpecError("Под выбранные теги и методы не попал ни один метод.")
    if any(o["op"].get("security") or spec.get("security") for o in ops):
        warnings.append("Методы требуют авторизацию из документа (security). Клиентский сертификат и Basic берутся из "
                        "подключения «Проверки UI»; токен — заголовком Authorization в шагах.")
    groups: dict[str, list[Step]] = {}
    for i, o in enumerate(ops, 1):
        if stop and stop.is_set():
            raise InterruptedError
        groups.setdefault(o["tag"] if split_by_tag else "", []).extend(operation_steps(spec, o, negative=negative))
        if progress:
            progress(i, len(ops))
    title = name.strip() or info["title"]
    scenarios: list[Scenario] = []
    for tag, steps in groups.items():
        chunks = [steps[k:k + MAX_STEPS] for k in range(0, len(steps), MAX_STEPS)]
        for n, chunk in enumerate(chunks, 1):
            label = " · ".join(x for x in (title, tag, f"часть {n}" if len(chunks) > 1 else "") if x)
            scenarios.append(Scenario(
                name=label[:200], description=f"Из {info['spec']} «{info['title']}» {info['version']}".strip()[:4000],
                folder=title[:120], base_url=base, steps=chunk, ignore=list(DEFAULT_IGNORE), on_fail="continue",
                source=Source(kind="openapi", ref=f"{info['title']} {info['version']}".strip()[:200], title=tag[:500]),
            ))
    if len(scenarios) > 1 and not split_by_tag:
        warnings.append(f"Шагов больше {MAX_STEPS} — сценарий разбит на {len(scenarios)} части.")
    return {"scenarios": [s.model_dump() for s in scenarios], "warnings": warnings,
            "operations": len(ops), "steps": sum(len(s.steps) for s in scenarios)}
