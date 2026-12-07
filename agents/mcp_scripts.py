"""
Папка «MCP-серверы» в «Генераторах событий»: один MCP-сервер = один мультискрипт, инструмент = ветка, аргументы = поля.

Скрипты строятся из каталога agents/mcp_catalog.py и кладутся в обычное хранилище алертов (AlertsStore), поэтому
запускаются как любой скрипт папки: ядро Jupyter, ветка в переключателе, поля ветки в форме запуска, ответ из
mcp-out дочитывается автоматически (frontend/lib/mcpReply.ts — по строке «Ответ в mcp-out по id»).

Как поле попадает в запрос. В блоке ветки у каждого аргумента своя строка-образец вида «‹CI01245836›» — она же
серая подсказка в поле. При запуске Shark подставляет вместо образца введённое значение. Необязательное поле
(optional) можно оставить пустым: образец остаётся в коде, call_tool узнаёт его по скобкам ‹ › и аргумент не
отправляет. Тип значения (число, список, JSON, Unix-мс) приводит call_tool по kind из каталога.

Подключение Kafka — как у MCP-скриптов ИФТ из папки «MCP/шаблон»: те же брокеры, mcp-in, заголовки и MessageToken.

Установка: seed() при старте бэкенда. Папка и скрипты имеют постоянные id и пересобираются, только когда
CATALOG_VERSION больше записанной в mcp_scripts_seeded.json: правки внутри этих скриптов при обновлении каталога
перезаписываются (свои варианты держите в копии). Удалённая папка сама не возвращается до следующей версии каталога.
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path

from agents.mcp_catalog import CATALOG_VERSION, IFT, SERVERS

FOLDER_ID = "fld-mcp-servers"
FOLDER_NAME = "MCP-серверы"
TOOLS_LIST = "tools-list"
MARK_OPEN, MARK_CLOSE = "‹", "›"

# Тип поля формы по kind аргумента.
_FIELD = {"json": "json", "jsontext": "json"}


def script_id(server: dict) -> str:
    return f"mcp-{server['id']}"


def _marker(text: str) -> str:
    return f"{MARK_OPEN}{text}{MARK_CLOSE}"


def _py(text: str) -> str:
    """Строка Python для образца: тройные кавычки, сырой режим — значение подставляется внутрь как есть."""
    return 'r"""' + text + '"""'


def _uniq_markers(tool: dict) -> dict[str, str]:
    """Образец каждого поля ветки: пример в скобках ‹ ›; повтор внутри ветки различаем именем аргумента."""
    seen: set[str] = set()
    out: dict[str, str] = {}
    for p in tool["params"]:
        base = (p["ex"] or p["desc"] or p["name"]).replace('"""', "'''").strip()
        mark = _marker(base)
        if mark in seen:
            mark = _marker(f"{base} · {p['name']}")
        seen.add(mark)
        out[p["name"]] = mark
    return out


def _example_args(tool: dict) -> str:
    """Подсказка для «arguments целиком»: обязательные аргументы с примерами."""
    args: dict = {}
    for p in tool["params"]:
        if not p["req"] or p["kind"] in ("uuid", "uuid7"):
            continue
        val: object = p["ex"]
        if p["kind"] in ("integer", "number", "ms") and re.fullmatch(r"-?\d+(\.\d+)?", p["ex"] or ""):
            val = float(p["ex"]) if "." in p["ex"] else int(p["ex"])
        elif p["kind"].startswith("array:"):
            val = [x.strip() for x in (p["ex"] or "").split(",") if x.strip()]
        elif p["kind"] == "json":
            try:
                val = json.loads(p["ex"])
            except ValueError:
                pass
        node = args
        *path, leaf = p["name"].split(".")
        for k in path:
            node = node.setdefault(k, {})
        node[leaf] = val
    return json.dumps(args, ensure_ascii=False)


def _param_id(tool: str, name: str) -> str:
    return "p-" + re.sub(r"[^A-Za-z0-9_-]", "_", f"{tool}-{name}")


def tool_params(server: dict, tool: dict) -> list[dict]:
    """Поля ветки: аргументы инструмента, «arguments целиком» и — если адресат не известен — сам адресат."""
    marks = _uniq_markers(tool)
    out: list[dict] = []
    for p in tool["params"]:
        auto = p["kind"] in ("uuid", "uuid7")
        field = _FIELD.get(p["kind"], "dropdown_multi" if p["enum"] and p["kind"].startswith("array:") else
                           "dropdown" if p["enum"] else "text")
        out.append({"id": _param_id(tool["name"], p["name"]), "label": p["desc"] or p["name"], "code_key": p["name"],
                    "placeholder": marks[p["name"]], "field_type": field, "options": list(p["enum"]),
                    "optional": (not p["req"]) or auto})
    if tool["params"]:
        out.append({"id": _param_id(tool["name"], "_arguments"), "label": "arguments целиком — заменяет поля выше",
                    "code_key": "arguments", "placeholder": _marker(_example_args(tool)), "field_type": "json",
                    "options": [], "optional": True})
    out.extend(recipient_param(server, tool["name"]))
    return out


def recipient_param(server: dict, branch: str) -> list[dict]:
    if server.get("recipient"):
        return []
    return [{"id": _param_id(branch, "_recipient"), "label": "Адресат MCP (имя сервера в реестре: карточка в требованиях — TBD)",
             "code_key": "RECIPIENT_AGENT", "placeholder": _marker("sber.support_platform.mcp_…"),
             "field_type": "text", "options": [], "optional": False}]


# ── Код блоков ───────────────────────────────────────────────────────────────

PIP = ("%pip install -q --trusted-host pypi.org --trusted-host pypi.python.org "
       "--trusted-host files.pythonhosted.org kafka-python")

INIT = r'''# ════════════════════════════════════════════════════════════════════════
#  MCP __TITLE__ — ИФТ. Общий блок: Kafka, токен, отправка tools/call
#  MCP Server: __RECIPIENT_NAME__
#  Требования: __DOC__
#  Ветка = инструмент MCP, поля ветки = его аргументы. Ответ Shark дочитывает из mcp-out сам.
#  ⚠️ Скрипт собран из каталога Shark (agents/mcp_catalog.py, версия __VERSION__): при обновлении каталога
#     папка «MCP-серверы» пересобирается — свои правки держите в копии скрипта.
# ════════════════════════════════════════════════════════════════════════
import os
import re
import json
import uuid
import time
import base64
import secrets
from datetime import datetime, timezone, timedelta
from kafka import KafkaProducer

# ── Kafka ИФТ ───────────────────────────────────────────────────────────
BROKERS = __BROKERS__
MCP_IN_TOPIC = "__IN__"
MCP_OUT_TOPIC = "__OUT__"
MCP_LOG_PATH = os.path.abspath("./mcp___ID___log.json")

# ── Параметры агента ────────────────────────────────────────────────────
JWT_KID          = "__KID__"
SENDER_AGENT     = "__SENDER__"
RECIPIENT_AGENT  = __RECIPIENT__
SENDER_ID_AEF    = "__SENDER_AEF__"
RECIPIENT_ID_AEF = "__RECIPIENT_AEF__"
SYSTEM_CI        = "__SYSTEM_CI__"
AGENT_MODEL_VER  = "__MODEL__"

producer = KafkaProducer(bootstrap_servers=BROKERS, security_protocol="PLAINTEXT")


def get_byte_string(obj):
    if isinstance(obj, str):
        return obj.encode("utf-8")
    if isinstance(obj, (dict, list)):
        return json.dumps(obj, ensure_ascii=False).encode("utf-8")
    return str(obj).encode("utf-8")


def now_ts():
    """2026-08-02T18:19:59.951Z"""
    n = datetime.now(timezone.utc)
    return n.strftime("%Y-%m-%dT%H:%M:%S.") + f"{n.microsecond // 1000:03d}Z"


def _b64u(data):
    raw = data if isinstance(data, bytes) else json.dumps(data, separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def make_message_token(session_id):
    """JWT как у агента. Подпись = base64('dummy-signature-' + b64(payload))."""
    header = {"kid": JWT_KID, "typ": "JWT", "alg": "RS256"}
    payload = {
        "senderAgentName":    SENDER_AGENT,
        "recipientAgentName": RECIPIENT_AGENT,
        "senderIdAEF":        SENDER_ID_AEF,
        "recipientIdAEF":     RECIPIENT_ID_AEF,
        "systemCi":           SYSTEM_CI,
        "agentModelVersion":  AGENT_MODEL_VER,
        "a2aSessionId":       session_id,      # == id запроса == key == ContexId
        "gigaChatSessionId":  "none",
        "version":            "1.0",
    }
    h_b64 = _b64u(header)
    p_b64 = _b64u(payload)
    sig   = _b64u(("dummy-signature-" + p_b64).encode())
    return f"{h_b64}.{p_b64}.{sig}"


def make_headers(session_id):
    """Kafka headers: list[tuple[str, bytes]]. ⚠️ ContexId — без 't'."""
    return [
        ("Authorization",      b"MessageToken"),
        ("MessageToken",       make_message_token(session_id).encode()),
        ("SenderAgentName",    SENDER_AGENT.encode()),
        ("RecipientAgentName", RECIPIENT_AGENT.encode()),
        ("SystemCi",           SYSTEM_CI.encode()),
        ("Timestamp",          now_ts().encode()),
        ("ContexId",           session_id.encode()),
    ]


def _log(entries):
    log = []
    if os.path.exists(MCP_LOG_PATH):
        try:
            with open(MCP_LOG_PATH, encoding="utf-8") as f:
                log = json.load(f)
        except Exception:
            log = []
    log.extend(entries)
    with open(MCP_LOG_PATH, "w", encoding="utf-8") as f:
        json.dump(log[-500:], f, ensure_ascii=False, indent=2)


def send_raw(payload, req_id, show_token=False):
    """Отправка любого JSON-RPC с полным набором заголовков."""
    headers = make_headers(req_id)
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    print("\n   Заголовки:")
    for k, v in headers:
        s = v.decode()
        if k == "MessageToken" and not show_token:
            s = s[:40] + f"... ({len(s)} симв.)"
        print(f"     {k:<20} {s}")
    r = producer.send(MCP_IN_TOPIC, value=get_byte_string(payload),
                      key=req_id.encode(), headers=headers).get(timeout=15)
    producer.flush()
    print(f"\n   ✅ → {r.topic}  partition={r.partition}  offset={r.offset}")
    return r


# ── Поля формы → arguments ──────────────────────────────────────────────
# Незаполненное необязательное поле остаётся образцом «‹…›» — такой аргумент не отправляется.

def _given(raw):
    s = str(raw).strip()
    return bool(s) and not (s.startswith("‹") and s.endswith("›"))


def _ms(raw):
    """Unix-время в мс: число, now, -3h / -30m / -2d / -45s, 2026-12-07 10:00, 07.12.2026 10:00 (время МСК)."""
    s = raw.strip()
    compact = s.lower().replace(" ", "")
    if re.fullmatch(r"-?\d{10,}", s):
        return int(s)
    if compact == "now":
        return int(time.time() * 1000)
    m = re.fullmatch(r"([+-]?\d+)([smhd])", compact)
    if m:
        sec = int(m.group(1)) * {"s": 1, "m": 60, "h": 3600, "d": 86400}[m.group(2)]
        return int((time.time() + sec) * 1000)
    msk = timezone(timedelta(hours=3))
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M", "%d.%m.%Y %H:%M:%S", "%d.%m.%Y %H:%M", "%Y-%m-%d"):
        try:
            return int(datetime.strptime(s, fmt).replace(tzinfo=msk).timestamp() * 1000)
        except ValueError:
            pass
    raise ValueError("ожидалось Unix-время в мс, now, -3h или дата «2026-12-07 10:00»")


def _list(raw):
    s = raw.strip()
    if s.startswith("["):
        val = json.loads(s)
        if not isinstance(val, list):
            raise ValueError("ожидался JSON-массив")
        return val
    return [x.strip().strip("'\"") for x in re.split(r"[,;\n]+", s) if x.strip().strip("'\"")]


def _num(x):
    x = str(x).strip()
    return int(x) if re.fullmatch(r"-?\d+", x) else float(x)


def _uuid7():
    ms = int(time.time() * 1000)
    raw = ms.to_bytes(6, "big") + secrets.token_bytes(10)
    b = bytearray(raw)
    b[6] = (b[6] & 0x0F) | 0x70
    b[8] = (b[8] & 0x3F) | 0x80
    return str(uuid.UUID(bytes=bytes(b)))


def _conv(kind, raw):
    s = raw.strip()
    if kind == "string":
        return raw
    if kind == "integer":
        if not re.fullmatch(r"-?\d+", s):
            raise ValueError("ожидалось целое число")
        return int(s)
    if kind == "number":
        return _num(s)
    if kind == "boolean":
        if s.lower() in ("true", "1", "да", "yes"):
            return True
        if s.lower() in ("false", "0", "нет", "no"):
            return False
        raise ValueError("ожидалось true или false")
    if kind == "ms":
        return _ms(s)
    if kind == "array:string":
        return [str(x) for x in _list(s)]
    if kind in ("array:integer", "array:number"):
        return [_num(x) for x in _list(s)]
    if kind == "json":
        return json.loads(s)
    if kind == "jsontext":
        return json.dumps(json.loads(s), ensure_ascii=False)
    if kind in ("uuid", "uuid7"):
        return s
    raise ValueError(f"неизвестный тип {kind}")


def _put(args, path, value):
    node = args
    *parents, leaf = path.split(".")
    for k in parents:
        node = node.setdefault(k, {})
    node[leaf] = value


def call_tool(tool, fields=(), arguments=""):
    """tools/call в mcp-in. fields — (аргумент, тип, обязательный, значение поля); arguments — JSON целиком."""
    if not _given(RECIPIENT_AGENT):
        print("⛔ Не задан адресат MCP (RECIPIENT_AGENT) — запрос не отправлен")
        return None
    if _given(arguments):
        try:
            args = json.loads(arguments)
        except ValueError as e:
            print(f"⛔ arguments целиком: это не JSON ({e}) — запрос не отправлен")
            return None
        print("ℹ️ Отправляю arguments целиком, поля формы не используются")
    else:
        args, problems = {}, []
        for name, kind, required, raw in fields:
            if not _given(raw):
                if kind == "uuid":
                    _put(args, name, str(uuid.uuid4()))
                elif kind == "uuid7":
                    _put(args, name, _uuid7())
                elif required:
                    problems.append(f"{name}: обязательное поле не заполнено")
                continue
            try:
                _put(args, name, _conv(kind, raw))
            except Exception as e:
                problems.append(f"{name}: {e}")
        if problems:
            print("⛔ Запрос не отправлен:")
            for p in problems:
                print(f"   • {p}")
            return None
    req_id = str(uuid.uuid4())
    payload = {"jsonrpc": "2.0", "id": req_id, "method": "tools/call",
               "params": {"name": tool, "arguments": args}}
    print(f"🎯 TOOL: {tool}")
    print(f"   MCP Server: {RECIPIENT_AGENT}")
    print("=" * 78)
    r = send_raw(payload, req_id)
    _log([{"ts": now_ts(), "tool": tool, "arguments": args, "req_id": req_id,
           "partition": r.partition, "offset": r.offset}])
    print("\n" + "=" * 78)
    print(f"🔎 Ответ в mcp-out по id: {req_id}")
    return req_id


print("✅ INIT выполнен")
print(f"   Брокеры:  {BROKERS}")
print(f"   Топик:    {MCP_IN_TOPIC}")
print(f"   Адресат:  {RECIPIENT_AGENT}")
'''

TOOLS_LIST_CODE = '''# 0️⃣ tools/list — проверка связи: какие инструменты отдаёт MCP-сервер
req_id = str(uuid.uuid4())
send_raw({"jsonrpc": "2.0", "id": req_id, "method": "tools/list", "params": {}}, req_id)
print(f"\\n🔎 Ответ в mcp-out по id: {req_id}")
'''


def init_code(server: dict) -> str:
    recipient = server.get("recipient")
    repl = {
        "__TITLE__": server["title"],
        "__RECIPIENT_NAME__": recipient or "не указан в требованиях — поле «Адресат MCP»",
        "__RECIPIENT__": f'"{recipient}"' if recipient else _py(_marker("sber.support_platform.mcp_…")),
        "__DOC__": server["doc"] + (f". {server['note']}" if server.get("note") else ""),
        "__VERSION__": str(CATALOG_VERSION),
        "__BROKERS__": json.dumps(IFT["brokers"]),
        "__IN__": IFT["in_topic"], "__OUT__": IFT["out_topic"], "__ID__": server["id"],
        "__KID__": IFT["jwt_kid"], "__SENDER__": IFT["sender_agent"], "__SENDER_AEF__": IFT["sender_id_aef"],
        "__RECIPIENT_AEF__": IFT["recipient_id_aef"], "__SYSTEM_CI__": IFT["system_ci"], "__MODEL__": IFT["agent_model"],
    }
    code = INIT
    for k, v in repl.items():
        code = code.replace(k, v)
    return code


def tool_code(tool: dict) -> str:
    marks = _uniq_markers(tool)
    head = [f"# ════════════════════════════════════════════════════════════════════════",
            f"# TOOL: {tool['name']} — {tool['title']}"]
    if tool.get("note"):
        head.append(f"# ⚠️ {tool['note']}")
    head.append("# Значения — из полей ветки слева; пустое необязательное поле не отправляется.")
    head.append("# ════════════════════════════════════════════════════════════════════════")
    if not tool["params"]:
        return "\n".join(head + [f'call_tool("{tool["name"]}")', ""])
    rows = [f'    ("{p["name"]}", "{p["kind"]}", {p["req"]}, {_py(marks[p["name"]])}),' for p in tool["params"]]
    arguments = _py(_marker(_example_args(tool)))
    return "\n".join(head + [f'call_tool("{tool["name"]}", [', *rows, f"], arguments={arguments})", ""])


def build_script(server: dict) -> dict:
    sid = script_id(server)
    branches = [{"id": TOOLS_LIST, "name": "tools/list — проверка связи"}]
    branch_params: dict[str, list[dict]] = {TOOLS_LIST: recipient_param(server, TOOLS_LIST)}
    cells = [{"id": f"{sid}-pip", "type": "init", "source": PIP},
             {"id": f"{sid}-init", "type": "init", "source": init_code(server)},
             {"id": f"{sid}-{TOOLS_LIST}", "type": "loop", "source": TOOLS_LIST_CODE, "lane": TOOLS_LIST}]
    for tool in server["tools"]:
        branches.append({"id": tool["name"], "name": tool["name"]})
        branch_params[tool["name"]] = tool_params(server, tool)
        cells.append({"id": f"{sid}-{tool['name']}", "type": "loop", "source": tool_code(tool), "lane": tool["name"]})
    return {
        "id": sid,
        "name": f"MCP {server['title']} ({server['recipient'].rsplit('.', 1)[-1] if server.get('recipient') else 'адресат TBD'})",
        "topic": IFT["in_topic"],
        "notebook": cells,
        "branches": branches,
        "branch_params": branch_params,
        # Старые клиенты без веток видят поля первой ветки — как после нормализации в backend/api/alerts.py.
        "dynamic_params": branch_params[TOOLS_LIST],
        "visible_to_monitoring": False,
        "folder_id": FOLDER_ID,
    }


def build_all() -> list[dict]:
    return [build_script(s) for s in SERVERS]


# ── Установка в хранилище алертов ────────────────────────────────────────────

def _marker_file() -> Path:
    from db.paths import DATA_DIR
    return DATA_DIR / "mcp_scripts_seeded.json"


def install() -> list[dict]:
    """Создать папку и записать (перезаписать) все MCP-скрипты каталога."""
    from db.alerts_store import AlertsStore
    AlertsStore.save_folder({"id": FOLDER_ID, "name": FOLDER_NAME})
    return AlertsStore.save_scripts(build_all())


def seed() -> bool:
    """При старте: установить папку, если каталог новее записанной версии. True — установка была."""
    mark = _marker_file()
    try:
        done = int(json.loads(mark.read_text("utf-8")).get("version", 0))
    except (OSError, ValueError, AttributeError):
        done = 0
    if done >= CATALOG_VERSION:
        return False
    install()
    tmp = mark.with_suffix(".json.tmp")
    tmp.write_text(json.dumps({"version": CATALOG_VERSION}), encoding="utf-8")
    os.replace(tmp, mark)
    return True
