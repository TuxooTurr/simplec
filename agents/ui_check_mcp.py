"""Драйвер «Проверки UI»: SberBrowser через локальный MCP-сервер sberbro-devtools (вендор chrome-devtools-mcp@1.9.0).

Что здесь:
  * настройки и health (раздел доступен, если найден стартовый скрипт MCP, Node.js подходящей версии и браузер);
  * запуск MCP как subprocess stdio с минимальным окружением (секреты Shark дочернему процессу не передаются);
  * DevtoolsSession — вызов инструмента по имени с подстановкой аргументов по фактическому `inputSchema` из
    `tools/list`: имена аргументов не зашиты намертво, изменение вендора даёт понятную ошибку, а не тихий сбой;
  * разбор текстовых ответов DevTools MCP (снапшот, сеть, консоль) — в одном месте, с тестами;
  * MockBrowser — фиктивный браузер для SHARK_MOCK=1 и тестов: отвечает в том же текстовом формате.

Формат ответов chrome-devtools-mcp (сверить на корп-машине, см. docs/ui-check.md → «Приёмка»):
  take_snapshot          uid=1_3 button "Сборки" …           (по строке на узел, вложенность — отступом)
  list_network_requests  reqid=5 GET http://… [failed - 500]  (или [success - 200], [net::ERR_…], [pending])
  list_console_messages  msgid=2 [error] Текст сообщения (0 args)
"""
from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Protocol

import anyio

from db.paths import MOCK

# ── Настройки ────────────────────────────────────────────────────────────────

DEFAULT_ENTRY = "~/.gigacode/extensions/sberbro-devtools/mcp/sberbro-devtools-mcp/run-sberbro-devtools-mcp.mjs"
DEFAULT_BROWSER = {
    "darwin": "/Applications/SberBrowser.app",
    "linux": "/usr/bin/sberbrowser-browser",
    "win32": r"C:\Program Files\SberBrowser\Application\sberbrowser.exe",
}
MODES = ("headless", "visible", "attach")
MIN_NODE = (20, 19)
# Переменные, которые получает дочерний процесс. Остальное окружение Shark (ключи, пароли, токены) — не наследуется.
CHILD_ENV = ("PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SYSTEMROOT", "DISPLAY",
             "XAUTHORITY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS")
CHILD_ENV_PREFIXES = ("NODE_", "CHROME_DEVTOOLS_BROWSER_PATH")


def _int_env(name: str, default: int, lo: int, hi: int) -> int:
    try:
        return max(lo, min(hi, int(os.getenv(name, str(default)))))
    except ValueError:
        return default


def call_timeout() -> int:
    """Таймаут ОДНОГО вызова MCP. Весь прогон ограничен отдельно — run_timeout()."""
    return _int_env("UI_CHECK_CALL_TIMEOUT", 90, 10, 600)


def run_timeout() -> int:
    return _int_env("UI_CHECK_TIMEOUT", 600, 30, 7200)


def keep_runs() -> int:
    return _int_env("UI_CHECK_KEEP_RUNS", 50, 5, 1000)


@dataclass
class Settings:
    entry: Path
    node: str
    browser: str
    mode: str
    attach_url: str
    extra_args: list[str]

    def args(self) -> list[str]:
        """Флаги запуска. Сверены со справочником расширения (§3); перед сменой — `node <entry> --help`."""
        out = [str(self.entry)]
        if self.mode == "attach":
            out.append(f"--browser-url={self.attach_url}")
        else:
            out.append("--isolated")                 # чистый временный профиль на каждый прогон
            if self.mode == "headless":
                out.append("--headless")
        return out + self.extra_args


def settings() -> Settings:
    mode = os.getenv("UI_CHECK_MODE", "headless").strip().lower()
    try:
        extra = json.loads(os.getenv("UI_CHECK_EXTRA_ARGS") or "[]")
        if not isinstance(extra, list) or not all(isinstance(x, str) for x in extra):
            extra = []
    except ValueError:
        extra = []
    return Settings(
        entry=Path(os.getenv("UI_CHECK_MCP_ENTRY") or DEFAULT_ENTRY).expanduser(),
        node=os.getenv("UI_CHECK_NODE", "").strip() or shutil.which("node") or "node",
        browser=os.getenv("UI_CHECK_BROWSER_PATH", "").strip() or DEFAULT_BROWSER.get(_platform(), ""),
        mode=mode if mode in MODES else "headless",
        attach_url=os.getenv("UI_CHECK_ATTACH_URL", "").strip(),
        extra_args=[x for x in extra if x.strip() and "acceptInsecureCerts" not in x],   # проверку TLS не отключаем
    )


def _platform() -> str:
    import sys
    return sys.platform


_node_cache: dict[str, tuple[int, int, int] | None] = {}


def node_version(node: str) -> tuple[int, int, int] | None:
    if node in _node_cache:
        return _node_cache[node]
    try:
        out = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=10).stdout.strip()
        m = re.match(r"v?(\d+)\.(\d+)\.(\d+)", out)
        ver = (int(m[1]), int(m[2]), int(m[3])) if m else None
    except (OSError, subprocess.SubprocessError):
        ver = None
    _node_cache[node] = ver
    return ver


def node_ok(ver: tuple[int, int, int] | None) -> bool:
    """Требование вендора: ^20.19 / ^22.12 / >=23."""
    if not ver:
        return False
    major, minor, _ = ver
    return (major == 20 and minor >= 19) or (major == 22 and minor >= 12) or major >= 23


def health() -> dict:
    """Доступность раздела. Причина — человеческим языком: UI показывает её вместо пустоты."""
    s = settings()
    base = {"mode": "mock" if MOCK else s.mode, "entry_exists": False, "node": "", "browser": "", "demo": MOCK,
            "call_timeout": call_timeout(), "run_timeout": run_timeout()}
    flag = os.getenv("UI_CHECK_ENABLED", "").strip().lower()
    if flag in ("0", "false", "no", "off"):
        return {**base, "enabled": False, "reason": "Раздел выключен на сервере Shark (UI_CHECK_ENABLED=0)."}
    if MOCK:
        return {**base, "enabled": True, "reason": "Демо-режим: прогоны идут на фиктивном браузере без SberBrowser."}
    base["entry_exists"] = s.entry.is_file()
    if not base["entry_exists"]:
        return {**base, "enabled": False,
                "reason": "Не найден MCP-сервер sberbro-devtools. Установите расширение GigaCode «sberbro-devtools» "
                          "или укажите путь к run-sberbro-devtools-mcp.mjs в UI_CHECK_MCP_ENTRY."}
    ver = node_version(s.node)
    base["node"] = ".".join(map(str, ver)) if ver else ""
    if not node_ok(ver):
        return {**base, "enabled": False,
                "reason": f"Нужен Node.js ^20.19, ^22.12 или 23+; найден {base['node'] or 'никакой'} ({s.node})."}
    if s.mode == "attach":
        if not re.match(r"^http://(127\.0\.0\.1|localhost):\d{2,5}/?$", s.attach_url):
            return {**base, "enabled": False,
                    "reason": "Режим attach: укажите UI_CHECK_ATTACH_URL вида http://127.0.0.1:9222."}
    else:
        base["browser"] = s.browser
        if not s.browser or not Path(s.browser).exists():
            return {**base, "enabled": False,
                    "reason": f"Не найден браузер {s.browser or '(путь не задан)'}. Укажите UI_CHECK_BROWSER_PATH."}
        if s.mode == "visible" and _platform() == "linux" and not (os.getenv("DISPLAY") or os.getenv("WAYLAND_DISPLAY")):
            return {**base, "enabled": False, "reason": "Режим visible требует графический рабочий стол."}
    return {**base, "enabled": True, "reason": ""}


def child_env(s: Settings) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k in CHILD_ENV or k.startswith(CHILD_ENV_PREFIXES)}
    if s.browser and s.mode != "attach":
        env["CHROME_DEVTOOLS_BROWSER_PATH"] = s.browser
    return env


# ── Ошибки ───────────────────────────────────────────────────────────────────

class UiCheckError(Exception):
    """Сообщение, которое можно показать пользователю (без секретов и сырых ответов)."""


class BrowserUnavailable(UiCheckError):
    """Браузер/MCP не поднялись — прогон BLOCKED."""


class ToolFailed(UiCheckError):
    """Инструмент MCP вернул ошибку на конкретном шаге."""


_PORT_HINTS = re.compile(r"9222|EADDRINUSE|address already in use|already running|SingletonLock|ProcessSingleton", re.I)


def explain_start_failure(stderr_tail: str) -> str:
    if _PORT_HINTS.search(stderr_tail):
        return ("Браузер DevTools уже запущен другим процессом (порт 9222 или профиль заняты) — например, сессией "
                "GigaCode с расширением devtools. Закройте второй экземпляр и повторите прогон.")
    return "Не удалось запустить MCP-сервер sberbro-devtools или браузер. Подробности — в журнале прогона (mcp-stderr.log)."


# ── Разбор ответов DevTools MCP ──────────────────────────────────────────────

@dataclass
class Node:
    uid: str
    role: str
    name: str
    depth: int
    attrs: str = ""


_NODE = re.compile(r'^(?P<indent>\s*)uid=(?P<uid>\S+)\s+(?P<role>[^\s"]+)(?:\s+"(?P<name>(?:[^"\\]|\\.)*)")?(?P<rest>.*)$')


def parse_snapshot(text: str) -> list[Node]:
    nodes: list[Node] = []
    for line in text.splitlines():
        m = _NODE.match(line)
        if not m:
            continue
        name = (m["name"] or "").replace('\\"', '"')
        nodes.append(Node(m["uid"], m["role"], " ".join(name.split()), len(m["indent"]), m["rest"].strip()))
    return nodes


def snapshot_url(nodes: list[Node]) -> str:
    for n in nodes[:3]:
        m = re.search(r'url="([^"]+)"', n.attrs)
        if m:
            return m[1]
    return ""


@dataclass
class NetRequest:
    reqid: str
    method: str
    url: str
    raw_status: str
    status: int | None
    failed: bool          # нет HTTP-ответа (соединение, TLS, CORS, отмена)
    pending: bool


_REQ = re.compile(r"reqid=(?P<id>\S+)\s+(?P<method>[A-Z]+)\s+(?P<url>\S+)\s*(?:\[(?P<status>[^\]]*)\])?")


def parse_network(text: str) -> tuple[list[NetRequest], bool]:
    """(запросы, список обрезан). Обрезанный список — ограничение отчёта, а не отсутствие ошибок."""
    out: list[NetRequest] = []
    for line in text.splitlines():
        m = _REQ.search(line)
        if not m:
            continue
        raw = (m["status"] or "").strip()
        code = re.search(r"\b([1-5]\d\d)\b", raw)
        pending = "pending" in raw.lower()
        failed = not code and not pending and bool(re.search(r"fail|err|net::|cancel|block", raw, re.I))
        out.append(NetRequest(m["id"], m["method"], m["url"], raw, int(code[1]) if code else None, failed, pending))
    return out, _truncated(text)


@dataclass
class ConsoleMsg:
    msgid: str
    level: str
    text: str


_MSG = re.compile(r"msgid=(?P<id>\S+)\s+\[(?P<level>[^\]]+)\]\s*(?P<text>.*)$")


def parse_console(text: str) -> tuple[list[ConsoleMsg], bool]:
    out: list[ConsoleMsg] = []
    for line in text.splitlines():
        m = _MSG.search(line)
        if m:
            body = re.sub(r"\s*\(\d+ args?\)\s*$", "", m["text"]).strip()
            out.append(ConsoleMsg(m["id"], m["level"].strip().lower(), body))
    return out, _truncated(text)


def _truncated(text: str) -> bool:
    m = re.search(r"Showing\s+(\d+)\s*-\s*(\d+)\s+of\s+(\d+)", text)
    return bool(m and int(m[2]) < int(m[3]))


def parse_script_result(text: str) -> Any:
    """evaluate_script отвечает текстом с JSON внутри (часто в ```json …```)."""
    fence = re.search(r"```(?:json)?\s*(.*?)```", text, re.S)
    body = fence[1] if fence else text
    for opener, closer in (("{", "}"), ("[", "]")):
        a, b = body.find(opener), body.rfind(closer)
        if a != -1 and b > a:
            try:
                return json.loads(body[a:b + 1])
            except ValueError:
                continue
    raise ToolFailed("Скрипт поиска элемента вернул ответ, который не удалось разобрать.")


_HEADER_SECRET = re.compile(r"(?im)^(\s*[-*]?\s*(?:cookie|set-cookie|authorization|proxy-authorization|x-auth-token|"
                            r"x-csrf-token|x-xsrf-token|x-api-key)\s*[:=]\s*).+$")
_COOKIE_VALUE = re.compile(r"(?i)\b((?:JSESSIONID|SESSION|sid|token|access_token|refresh_token)=)[^;\s&]+")


def redact(text: str) -> str:
    """Маскирует секреты в заголовках/теле запроса и консоли ДО записи на диск и выдачи в UI."""
    from agents.logs_mcp import redact as base
    return base(_COOKIE_VALUE.sub(r"\1[скрыто]", _HEADER_SECRET.sub(r"\1[скрыто]", text)))


# ── Сессия MCP ───────────────────────────────────────────────────────────────

@dataclass
class ToolResult:
    text: str
    images: list[bytes] = field(default_factory=list)
    is_error: bool = False


class Browser(Protocol):
    tools: dict[str, dict]

    async def raw_call(self, name: str, args: dict) -> ToolResult: ...


# Имена аргументов, под которыми инструменты chrome-devtools-mcp их принимают; первое найденное в inputSchema — берём.
ARG_ALIASES: dict[str, tuple[str, ...]] = {
    "url": ("url",), "type": ("type",), "uid": ("uid",), "value": ("value",), "key": ("key",), "text": ("text",),
    "timeout": ("timeout",), "width": ("width",), "height": ("height",), "fullPage": ("fullPage",),
    "format": ("format",), "filePath": ("filePath", "file_path", "path"), "msgid": ("msgid", "id", "messageId"),
    "reqid": ("reqid", "id", "requestId"), "function": ("function", "script", "expression"),
    "pageSize": ("pageSize",), "pageIdx": ("pageIdx",),
}


class DevtoolsSession:
    """Вызовы инструментов с аргументами по фактической схеме и таймаутом одного вызова."""

    def __init__(self, browser: Browser):
        self.browser = browser

    @property
    def tools(self) -> dict[str, dict]:
        return self.browser.tools

    def has(self, name: str) -> bool:
        return name in self.browser.tools

    def accepts(self, name: str, arg: str) -> bool:
        props = (self.browser.tools.get(name) or {}).get("properties") or {}
        return any(a in props for a in ARG_ALIASES.get(arg, (arg,)))

    def build_args(self, name: str, wanted: dict[str, Any]) -> dict[str, Any]:
        if name not in self.browser.tools:
            raise ToolFailed(f"В MCP нет инструмента {name}. Сверьте tools/list и версию расширения.")
        schema = self.browser.tools[name] or {}
        props = schema.get("properties") or {}
        required = set(schema.get("required") or [])
        args: dict[str, Any] = {}
        for k, v in wanted.items():
            if v is None:
                continue
            target = next((a for a in ARG_ALIASES.get(k, (k,)) if a in props), None)
            if target is None and not props:
                target = k
            if target is not None:
                args[target] = v
        missing = required - args.keys()
        if missing:
            raise ToolFailed(f"Инструмент {name} требует аргументы {', '.join(sorted(missing))}, которых Shark не передаёт. "
                             "Сверьте схему с tools/list.")
        return args

    async def call(self, name: str, **wanted: Any) -> ToolResult:
        args = self.build_args(name, wanted)
        limit = call_timeout()
        try:
            with anyio.fail_after(limit):
                res = await self.browser.raw_call(name, args)
        except TimeoutError as exc:
            raise ToolFailed(f"{name}: MCP не ответил за {limit} с.") from exc
        except UiCheckError:
            raise
        except Exception as exc:
            raise BrowserUnavailable(f"{name}: соединение с MCP прервано ({type(exc).__name__}).") from exc
        if res.is_error:
            raise ToolFailed(f"{name}: {redact(res.text.strip())[:600] or 'инструмент вернул ошибку'}")
        return res


class McpBrowser:
    def __init__(self, client: Any, tools: dict[str, dict]):
        self.client = client
        self.tools = tools

    async def raw_call(self, name: str, args: dict) -> ToolResult:
        res = await self.client.call_tool(name, args)
        texts, images = [], []
        for block in res.content:
            if block.type == "text":
                texts.append(block.text)
            elif block.type == "image":
                try:
                    images.append(base64.b64decode(block.data))
                except ValueError:
                    pass
        if not texts and res.structured_content is not None:
            texts.append(json.dumps(res.structured_content, ensure_ascii=False))
        return ToolResult("\n".join(texts), images, bool(res.is_error))


@asynccontextmanager
async def open_browser(work_dir: Path, visible: bool = False) -> AsyncIterator[DevtoolsSession]:
    """Поднять MCP (браузер стартует лениво — на первом инструменте, которому он нужен) и прочитать tools/list.
    visible — окно браузера видно человеку даже при режиме headless (запись действий); attach не меняется.
    Выход из контекста закрывает stdio, SDK гасит всю группу процессов (node + браузер)."""
    if MOCK:
        yield DevtoolsSession(MockBrowser())
        return
    h = health()
    if not h["enabled"]:
        raise BrowserUnavailable(h["reason"])
    s = settings()
    if visible and s.mode == "headless":
        s.mode = "visible"
    from mcp import Client
    from mcp.client.stdio import StdioServerParameters, stdio_client

    work_dir.mkdir(parents=True, exist_ok=True)
    err_path = work_dir / "mcp-stderr.log"
    stack = AsyncExitStack()
    errlog = stack.enter_context(open(err_path, "w", encoding="utf-8"))
    try:
        params = StdioServerParameters(command=s.node, args=s.args(), env=child_env(s), cwd=str(work_dir))
        try:
            # Вход в Client — вне fail_after: его группы задач закрываются позже, в stack.aclose(), а cancel scope
            # anyio нельзя покинуть из другого места. Рукопожатие ограничено read_timeout_seconds.
            client = await stack.enter_async_context(
                Client(stdio_client(params, errlog=errlog), read_timeout_seconds=call_timeout()))
            with anyio.fail_after(call_timeout()):
                tools: dict[str, dict] = {}
                cursor = None
                for _ in range(20):
                    page = await client.list_tools(cursor=cursor)
                    tools.update({t.name: t.input_schema or {} for t in page.tools})
                    cursor = page.next_cursor
                    if not cursor:
                        break
        except Exception as exc:
            errlog.flush()
            raise BrowserUnavailable(explain_start_failure(_tail(err_path))) from exc
        (work_dir / "tools.json").write_text(json.dumps(sorted(tools), ensure_ascii=False, indent=1), encoding="utf-8")
        yield DevtoolsSession(McpBrowser(client, tools))
    finally:
        await stack.aclose()


def _tail(path: Path, size: int = 4000) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")[-size:]
    except OSError:
        return ""


# ── Фиктивный браузер (SHARK_MOCK=1, тесты) ──────────────────────────────────

PNG_1PX = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")


@dataclass
class MockPage:
    title: str
    nodes: list[tuple[str, str]]                       # (role, name)
    requests: list[tuple[str, str, str]] = field(default_factory=list)   # (method, path, status)
    console: list[tuple[str, str]] = field(default_factory=list)         # (level, text)
    links: dict[str, str] = field(default_factory=dict)                  # имя элемента → путь при нажатии


def demo_site() -> dict[str, MockPage]:
    """Мини-сайт демо-режима: главная, раздел «Сборки» с поиском и страница с ошибкой API."""
    return {
        "/": MockPage("Shark — Главная", [
            ("heading", "Главная"), ("link", "Сборки"), ("link", "Отчёты"), ("button", "Обновить"),
            ("StaticText", "Добро пожаловать"), ("region", "Виджеты"), ("StaticText", "Очередь задач"),
            ("StaticText", "Активность"), ("button", "Настройки"), ("link", "Помощь"),
        ], [("GET", "/", "success - 200"), ("GET", "/api/dashboard", "success - 200"),
            ("GET", "/favicon.ico", "failed - 404")],
            [("log", "app ready"), ("error", "Failed to load resource: the server responded with a status of 404 (Not Found)")],
            {"Сборки": "/builds", "Отчёты": "/reports"}),
        "/builds": MockPage("Shark — Сборки", [
            ("heading", "Сборки"), ("searchbox", "Поиск сборок"), ("button", "Найти"), ("table", "Список сборок"),
            ("row", "SimpleTest 1.2.0"), ("row", "SimpleTest 1.1.9"), ("link", "Главная"), ("StaticText", "Всего: 2"),
            ("button", "Экспорт"), ("link", "Помощь"),
        ], [("GET", "/builds", "success - 200"), ("GET", "/api/builds?limit=50", "success - 200")], [],
            {"Главная": "/", "Найти": "/builds?q=1"}),
        "/builds?q=1": MockPage("Shark — Сборки: поиск", [
            ("heading", "Сборки"), ("searchbox", "Поиск сборок"), ("button", "Найти"), ("table", "Результаты"),
            ("row", "SimpleTest 1.2.0"), ("StaticText", "Найдено: 1"), ("link", "Главная"), ("button", "Экспорт"),
            ("link", "Помощь"), ("StaticText", "Фильтры"),
        ], [("GET", "/api/builds?q=SimpleTest", "success - 200")], [], {"Главная": "/"}),
        "/reports": MockPage("Shark — Отчёты", [
            ("heading", "Отчёты"), ("StaticText", "Не удалось загрузить отчёты"), ("button", "Повторить"),
            ("link", "Главная"), ("StaticText", "Код ошибки 500"), ("region", "Фильтры"), ("button", "Экспорт"),
            ("link", "Помощь"), ("StaticText", "Период"), ("StaticText", "Команда"),
        ], [("GET", "/reports", "success - 200"), ("POST", "/api/reports/search", "failed - 500"),
            ("GET", "https://metrics.example/collect", "net::ERR_NAME_NOT_RESOLVED")],
            [("error", "Uncaught TypeError: Cannot read properties of undefined (reading 'items')")], {"Главная": "/"}),
    }


class MockBrowser:
    """Отвечает как chrome-devtools-mcp, но без браузера: навигация по demo_site(), адреса вне сайта — ошибка навигации."""

    ORIGIN = "http://localhost:3000"

    def __init__(self, site: dict[str, MockPage] | None = None, origin: str = ORIGIN):
        self.site = site or demo_site()
        self.origin = origin.rstrip("/")
        self.path = ""
        self.epoch = 0
        self.filled: dict[str, str] = {}
        self.calls: list[tuple[str, dict]] = []
        props = lambda *names: {"type": "object", "properties": {n: {} for n in names}}   # noqa: E731
        self.tools = {
            "list_pages": props(), "new_page": {**props("url", "timeout"), "required": ["url"]},
            "navigate_page": {**props("type", "url", "timeout"), "required": []},
            "take_snapshot": props("verbose"), "take_screenshot": props("format", "fullPage", "uid", "filePath"),
            "resize_page": {**props("width", "height"), "required": ["width", "height"]},
            "click": {**props("uid", "dblClick"), "required": ["uid"]}, "hover": {**props("uid"), "required": ["uid"]},
            "fill": {**props("uid", "value"), "required": ["uid", "value"]}, "press_key": {**props("key"), "required": ["key"]},
            "wait_for": {**props("text", "timeout"), "required": ["text"]},
            "list_console_messages": props("pageSize", "pageIdx", "types"),
            "get_console_message": {**props("msgid"), "required": ["msgid"]},
            "list_network_requests": props("pageSize", "pageIdx", "resourceTypes"),
            "get_network_request": {**props("reqid"), "required": ["reqid"]},
            "evaluate_script": {**props("function", "args"), "required": ["function"]},
        }

    def _page(self) -> MockPage | None:
        return self.site.get(self.path)

    def _go(self, url: str) -> ToolResult:
        if not url.startswith(self.origin):
            return ToolResult(f"Navigation to {url} failed: net::ERR_NAME_NOT_RESOLVED", is_error=True)
        path = url[len(self.origin):] or "/"
        if path not in self.site:
            path = path.split("?")[0]
        if path not in self.site:
            return ToolResult(f"Navigation to {url} failed: 404 page not in demo site", is_error=True)
        self.path, self.epoch = path, self.epoch + 1
        return ToolResult(f"Successfully navigated to {url}.")

    def _uid(self, i: int) -> str:
        return f"{self.epoch}_{i}"

    async def raw_call(self, name: str, args: dict) -> ToolResult:
        self.calls.append((name, args))
        page = self._page()
        if name in ("new_page", "navigate_page"):
            return self._go(args.get("url", ""))
        if name in ("list_pages", "resize_page", "press_key", "hover", "fill"):
            if name == "fill":
                self.filled[args["uid"]] = args["value"]
            if name == "press_key" and args.get("key") == "Enter" and page and "Найти" in page.links:
                return self._go(self.origin + page.links["Найти"])
            return ToolResult(f"{name}: ok")
        if page is None:
            return ToolResult("No page selected", is_error=True)
        if name == "take_snapshot":
            lines = [f'uid={self._uid(0)} RootWebArea "{page.title}" url="{self.origin}{self.path}"']
            lines += [f'  uid={self._uid(i)} {role} "{nm}"' for i, (role, nm) in enumerate(page.nodes, 1)]
            return ToolResult("## Latest page snapshot\n" + "\n".join(lines))
        if name == "take_screenshot":
            if args.get("filePath"):
                Path(args["filePath"]).write_bytes(PNG_1PX)
                return ToolResult(f"Saved screenshot to {args['filePath']}.")
            return ToolResult("Took a screenshot of the current page.", images=[PNG_1PX])
        if name == "click":
            idx = int(str(args["uid"]).split("_")[-1])
            if args["uid"].split("_")[0] != str(self.epoch) or not 1 <= idx <= len(page.nodes):
                return ToolResult(f"No snapshot found for uid {args['uid']}", is_error=True)
            target = page.links.get(page.nodes[idx - 1][1])
            return self._go(self.origin + target) if target else ToolResult("Successfully clicked on the element.")
        if name == "wait_for":
            if any(args["text"] in nm for _, nm in page.nodes):
                return ToolResult(f'Element with text "{args["text"]}" found.')
            return ToolResult(f'Timed out waiting for text "{args["text"]}"', is_error=True)
        if name == "list_network_requests":
            rows = [f"reqid={i} {m} {p if p.startswith('http') else self.origin + p} [{st}]"
                    for i, (m, p, st) in enumerate(page.requests, 1)]
            return ToolResult(f"## Network requests\nShowing 1-{len(rows)} of {len(rows)} (Page 1 of 1).\n" + "\n".join(rows))
        if name == "get_network_request":
            m, p, st = page.requests[int(args["reqid"]) - 1]
            return ToolResult(f"## Request {p}\nStatus: [{st}]\n### Request Headers\n- cookie: SESSION=abc123\n"
                              f"- authorization: Bearer secret-token\n### Response Body\n"
                              f'{{"error": "Internal error", "traceId": "demo-trace-1", "password": "x"}}')
        if name == "list_console_messages":
            rows = [f"msgid={i} [{lvl}] {txt} (0 args)" for i, (lvl, txt) in enumerate(page.console, 1)]
            return ToolResult(f"## Console messages\nShowing 1-{len(rows)} of {len(rows)} (Page 1 of 1).\n" + "\n".join(rows))
        if name == "get_console_message":
            lvl, txt = page.console[int(args["msgid"]) - 1]
            return ToolResult(f"ID: {args['msgid']}\nMessage: {lvl}> {txt}\n### Stack trace\nat render (app.js:10:5)")
        if name == "evaluate_script":
            m = re.search(r"const q = (\{.*?\});", args["function"])
            q = json.loads(m[1]) if m else {}
            hits = [nm for role, nm in page.nodes if q.get("value", "").lower() in (role + " " + nm).lower()]
            return ToolResult("Script ran on page and returned:\n```json\n" + json.dumps(
                {"count": len(hits), "items": [{"name": h, "tag": "button"} for h in hits]}, ensure_ascii=False) + "\n```")
        return ToolResult(f"{name}: не поддерживается демо-браузером", is_error=True)
