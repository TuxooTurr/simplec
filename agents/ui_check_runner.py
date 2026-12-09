"""Исполнение сценария «Проверки UI» и вердикт.

Семантика вердикта — как у скилла devtools-check расширения sberbro-devtools:
  первая строка отчёта  STATUS: PASS|FAIL|BLOCKED console_errors=N network_errors=N dom=ok|empty url=<итоговый>
  FAIL     — есть находки: ошибки консоли, запросы ≥ порога или без HTTP-ответа, проваленные проверки шагов,
             не найденный элемент, пустая страница. Каждая находка — пунктом с доказательством.
  BLOCKED  — проверка не выполнена (браузер/MCP недоступен, навигационная ошибка, таймаут, отмена) — это НЕ FAIL;
             частичный отчёт сохраняется.
  PASS     — все шаги выполнены и находок нет. Покрытие — только пройденные страницы, не «весь проект».

Правила работы с DevTools MCP: элементы — по uid из СВЕЖЕГО снапшота (после навигации/изменения DOM — переснимать,
uid не угадывать); консоль и сеть живут до следующей навигации, поэтому собираются после каждого шага.

Шаги «Запрос к API» и «Запрос к БД» исполняются без браузера (HttpClient с сертификатом подключения, SELECT по
подключению «Тестовых данных»). Их провал — находка kind=api|db. Переменные `{{имя}}` подставляются перед шагом;
значения паролей подключения в отчёт не попадают (маска ••••).
"""
from __future__ import annotations

import asyncio
import json
import re
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from agents.ui_check_mcp import (
    _PORT_HINTS, BrowserUnavailable, ConsoleMsg, DevtoolsSession, NetRequest, Node, ToolFailed, explain_start_failure,
    parse_console, parse_network, parse_script_result, parse_snapshot, redact, snapshot_url,
)
from agents.ui_check_scenario import (
    NAVIGATING, NO_BROWSER, ROWS_RE, STATUS_RE, VAR_REF_RE, Scenario, Step, Target, resolve_url,
)
from db.ui_check_auth import AuthConfig

MAX_DETAILS = 25            # подробностей запросов/сообщений консоли на прогон (get_network_request / get_console_message)
MAX_DETAIL_CHARS = 8000
MAX_BODY_CHARS = 1500
INTERACTIVE = {"button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "menuitem", "tab", "option",
               "switch", "listbox", "spinbutton", "slider", "menuitemcheckbox", "menuitemradio", "treeitem"}
FILLABLE = {"textbox", "searchbox", "combobox", "spinbutton", "listbox"}
SECRET_FIELD = re.compile(r"парол|password|passwd|pin|secret|токен|token", re.I)

Progress = Callable[[int, str], None]
DbExec = Callable[[str, str], dict]
MASK = "••••"

# Скрипт поиска элемента по css/xpath/testid: ТОЛЬКО читает DOM и возвращает имена найденных элементов —
# сам элемент потом берётся из снапшота по имени (клик/ввод — штатными инструментами MCP).
_RESOLVE_JS = """() => {
  const q = %s;
  const t = (s) => (s || "").replace(/\\s+/g, " ").trim();
  let els = [];
  if (q.by === "xpath") {
    const r = document.evaluate(q.value, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
    for (let i = 0; i < r.snapshotLength; i++) els.push(r.snapshotItem(i));
  } else {
    const sel = q.by === "testid" ? '[data-testid="' + CSS.escape(q.value) + '"]' : q.value;
    els = Array.from(document.querySelectorAll(sel));
  }
  const name = (el) => {
    if (!el || !el.getAttribute) return "";
    if (el.getAttribute("aria-label")) return t(el.getAttribute("aria-label"));
    const lb = el.getAttribute("aria-labelledby");
    if (lb) { const s = lb.split(/\\s+/).map(id => document.getElementById(id)).filter(Boolean).map(e => e.textContent).join(" "); if (t(s)) return t(s); }
    if (el.labels && el.labels.length) return t(Array.from(el.labels).map(l => l.textContent).join(" "));
    for (const a of ["placeholder", "title", "alt"]) if (el.getAttribute(a)) return t(el.getAttribute(a));
    if (el.tagName === "INPUT" && ["button", "submit", "reset"].includes(el.type)) return t(el.value);
    return t(el.innerText || el.textContent).slice(0, 200);
  };
  return { count: els.length, items: els.slice(0, 20).map(el => ({ name: name(el), tag: (el.tagName || "").toLowerCase(),
    type: (el.getAttribute && el.getAttribute("type")) || "", role: (el.getAttribute && el.getAttribute("role")) || "" })) };
}"""


@dataclass
class StepResult:
    index: int
    action: str
    title: str
    status: str = "pending"          # ok | fail | error | skipped | pending
    detail: str = ""
    screenshot: str = ""
    ms: int = 0
    note: str = ""
    expected: str = ""


@dataclass
class Problem:
    severity: str                    # high | medium
    kind: str                        # network | console | step | assert | dom
    title: str
    detail: str = ""
    step: int | None = None
    screenshot: str = ""
    method: str = ""
    url: str = ""
    status: str = ""
    evidence: list[str] = field(default_factory=list)
    next_action: str = ""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _ignored(patterns: list[str], *texts: str) -> str:
    low = " ".join(texts).lower()
    return next((p for p in patterns if p.lower() in low), "")


def _section(text: str, title: str) -> str:
    m = re.search(rf"#+\s*{title}\s*\n(.*?)(?=\n#+\s|\Z)", text, re.S | re.I)
    return m[1].strip() if m else ""


class Runner:
    def __init__(self, sc: Scenario, session: DevtoolsSession | None, run_dir: Path, progress: Progress | None = None, *,
                 http=None, db_exec: DbExec | None = None, auth: AuthConfig | None = None):
        self.sc = sc
        self.s = session
        self.http = http                      # HttpClient (agents/ui_check_http.py) — для шагов «Запрос к API»
        self.db_exec = db_exec                # agents/ui_check_db.execute — для шагов «Запрос к БД»
        self.auth = auth or AuthConfig()
        self.vars: dict[str, str] = {}
        if self.auth.login:
            self.vars["auth.login"] = self.auth.login
        if self.auth.password:
            self.vars["auth.password"] = self.auth.password
        self.secrets = [x for x in self.auth.secrets() if len(x) >= 3]
        self.secret_vars: set[str] = {"auth.password"}
        self.api_calls = 0
        self.db_rows: list[dict] = []
        self.browser_used = False
        self.dir = run_dir
        self.progress = progress or (lambda p, t: None)
        self.started = time.monotonic()
        self.started_at = _now()
        self.steps = [StepResult(i, st.action, self._title(st), note=st.note, expected=st.expected)
                      for i, st in enumerate(sc.steps, 1)]
        self.problems: list[Problem] = []
        self.ignored: list[dict] = []
        self.limitations: list[str] = []
        self.blocked_reason = ""
        self.nodes: list[Node] = []
        self.nodes_fresh = False
        self.url = ""
        self.shots: list[str] = []
        self.seen_req: set[tuple] = set()
        self.seen_msg: set[tuple] = set()
        self.net_rows: list[dict] = []
        self.console_rows: list[dict] = []
        self.details_used = 0
        self.requests_seen = 0
        self._extra_console = 0          # ошибки консоли, слитые с сетевой находкой того же инцидента
        self.dom = "ok"
        (run_dir / "shots").mkdir(parents=True, exist_ok=True)

    # ── служебное ────────────────────────────────────────────────────────────

    @staticmethod
    def _title(st: Step) -> str:
        title = st.title()
        if st.action == "fill":
            secret = SECRET_FIELD.search((st.target.value if st.target else "") + " " + st.note) or "auth.password" in st.value
            title += f": {'••••' if secret else st.value[:80]}"
        return title

    def mask(self, text: str) -> str:
        """Секреты подключения и переменные-пароли → ••••, затем общая маскировка заголовков/тела."""
        for sec in self.secrets:
            text = text.replace(sec, MASK)
        return redact(text)

    def render(self, text: str) -> str:
        """{{имя}} → значение переменной. Неизвестная переменная — провал шага, а не пустая подстановка."""
        def sub(m: re.Match) -> str:
            name = m[1]
            if name not in self.vars:
                raise _StepFail(f"Переменная {{{{{name}}}}} не задана", "step",
                                "Её задаёт «Сохранить в переменную» у предыдущего запроса к API или БД.")
            return self.vars[name]
        return VAR_REF_RE.sub(sub, text or "")

    def _save_var(self, name: str, value, secret: bool = False) -> None:
        text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
        self.vars[name] = text[:5000]
        if secret and len(text) >= 3:
            self.secrets.append(text)

    def _limit(self, text: str) -> None:
        if text not in self.limitations:
            self.limitations.append(text)

    async def snapshot(self, force: bool = False) -> list[Node]:
        if self.nodes_fresh and not force:
            return self.nodes
        res = await self.s.call("take_snapshot")
        self.nodes = parse_snapshot(res.text)
        self.nodes_fresh = True
        self.url = snapshot_url(self.nodes) or self.url
        return self.nodes

    async def shot(self, name: str) -> str:
        if not self.s.has("take_screenshot"):
            self._limit("В MCP нет take_screenshot — скриншоты не сохраняются.")
            return ""
        safe = re.sub(r"[^\w.-]+", "-", name, flags=re.UNICODE).strip("-")[:60] or "shot"
        fname = f"{len(self.shots) + 1:02d}-{safe}.png"
        path = self.dir / "shots" / fname
        try:
            if self.s.accepts("take_screenshot", "filePath"):
                res = await self.s.call("take_screenshot", format="png", filePath=str(path))
            else:
                res = await self.s.call("take_screenshot", format="png")
            if not path.exists() and res.images:
                path.write_bytes(res.images[0])
        except ToolFailed as exc:
            self._limit(f"Скриншот «{name}» не снят: {exc}")
            return ""
        if not path.exists():
            self._limit("MCP не вернул изображение скриншота.")
            return ""
        self.shots.append(fname)
        return fname

    # ── сбор консоли и сети ──────────────────────────────────────────────────

    async def collect(self, step: int | None) -> None:
        await self._collect_network(step)
        await self._collect_console(step)

    async def _detail(self, tool: str, key: str, value: str) -> str:
        if self.details_used >= MAX_DETAILS or not self.s.has(tool):
            return ""
        self.details_used += 1
        try:
            res = await self.s.call(tool, **{key: int(value) if value.isdigit() else value})
        except ToolFailed:
            return ""
        return redact(res.text)[:MAX_DETAIL_CHARS]

    async def _collect_network(self, step: int | None) -> None:
        if not self.s.has("list_network_requests"):
            self._limit("В MCP нет list_network_requests — сеть не проверялась.")
            return
        try:
            res = await self.s.call("list_network_requests", pageSize=200)
        except ToolFailed as exc:
            self._limit(f"Список сетевых запросов не получен: {exc}")
            return
        reqs, truncated = parse_network(res.text)
        if truncated:
            self._limit("Список сетевых запросов обрезан MCP: показаны не все запросы — отсутствие ошибок среди скрытых не доказано.")
        checks = self.sc.checks
        for r in reqs:
            if r.pending:
                continue
            key = (r.method, r.url, r.raw_status)
            if key in self.seen_req:
                continue
            self.seen_req.add(key)
            self.requests_seen += 1
            bad = (r.status is not None and r.status >= checks.network_status_fail_min) or (r.failed and checks.network_failed_fail)
            row = {"step": step, "method": r.method, "url": redact(r.url), "status": r.status, "raw": r.raw_status,
                   "failed": r.failed, "bad": bad}
            if bad:
                why = _ignored(self.sc.ignore, r.url, r.raw_status)
                if why:
                    self.ignored.append({"kind": "network", "text": f"{r.method} {redact(r.url)} [{r.raw_status}]", "pattern": why})
                else:
                    detail = await self._detail("get_network_request", "reqid", r.reqid)
                    row["detail"] = detail
                    self._network_problem(r, step, detail)
            self.net_rows.append(row)

    def _network_problem(self, r: NetRequest, step: int | None, detail: str) -> None:
        body = _section(detail, "Response Body")[:MAX_BODY_CHARS]
        high = r.failed or (r.status or 0) >= 500
        status = str(r.status) if r.status is not None else r.raw_status
        title = (f"{r.method} {_short(r.url)} → {status}" if r.status is not None
                 else f"{r.method} {_short(r.url)} → нет HTTP-ответа ({r.raw_status})")
        self.problems.append(Problem(
            severity="high" if high else "medium", kind="network", title=title, step=step,
            method=r.method, url=redact(r.url), status=status, detail=body,
            evidence=[f"reqid={r.reqid} [{r.raw_status}]"],
            next_action=("Причина без HTTP-ответа не выдумывается: проверьте доступность хоста, TLS/сертификат и CORS."
                         if r.failed else "Проверьте метод на бэкенде (логи по traceId/времени запроса), затем повторите прогон."),
        ))

    async def _collect_console(self, step: int | None) -> None:
        if not self.s.has("list_console_messages"):
            self._limit("В MCP нет list_console_messages — консоль не проверялась.")
            return
        try:
            res = await self.s.call("list_console_messages", pageSize=200)
        except ToolFailed as exc:
            self._limit(f"Сообщения консоли не получены: {exc}")
            return
        msgs, truncated = parse_console(res.text)
        if truncated:
            self._limit("Список сообщений консоли обрезан MCP.")
        levels = set(self.sc.checks.console_levels_fail)
        for m in msgs:
            key = (m.level, m.text, self.url)
            if key in self.seen_msg:
                continue
            self.seen_msg.add(key)
            text = redact(m.text)
            bad = m.level in levels
            row = {"step": step, "level": m.level, "text": text, "bad": bad}
            if bad:
                why = _ignored(self.sc.ignore, m.text)
                if why:
                    self.ignored.append({"kind": "console", "text": text[:300], "pattern": why})
                else:
                    stack = await self._detail("get_console_message", "msgid", m.msgid)
                    row["detail"] = stack
                    self._console_problem(m, text, stack, step)
            self.console_rows.append(row)

    def _console_problem(self, m: ConsoleMsg, text: str, stack: str, step: int | None) -> None:
        # «Failed to load resource … status of 404» — тот же инцидент, что и неуспешный запрос: один пункт, счётчики раздельные.
        code = re.search(r"status of (\d{3})", text)
        if code:
            twin = next((p for p in self.problems if p.kind == "network" and p.status == code[1] and p.step == step), None)
            if twin:
                twin.evidence.append(f"console [{m.level}] {text[:300]}")
                self._extra_console += 1
                return
        self.problems.append(Problem(
            severity="medium", kind="console", title=f"Консоль [{m.level}]: {text[:160]}", detail=stack, step=step,
            evidence=[f"msgid={m.msgid}"], next_action="Откройте стек (детали) и место в коде; ошибка JS часто ломает часть экрана.",
        ))

    # ── поиск элемента ───────────────────────────────────────────────────────

    async def resolve(self, target: Target, action: str) -> Node:
        nodes = await self.snapshot()
        if target.by == "text":
            candidates = self._by_name(nodes, target.value, target.role, exact=target.exact, action=action)
            where = f"«{target.value}»"
        else:
            candidates, where = await self._by_selector(nodes, target, action)
        if not candidates:
            raise ToolFailed(f"Элемент {where} не найден на странице {self.url or ''}".strip())
        if target.index >= len(candidates):
            raise ToolFailed(f"Элемент {where}: совпадений {len(candidates)}, а нужен №{target.index + 1}.")
        return candidates[target.index]

    @staticmethod
    def _by_name(nodes: list[Node], value: str, role: str, *, exact: bool, action: str) -> list[Node]:
        want = " ".join(value.split()).casefold()
        pool = [n for n in nodes if n.role != "RootWebArea" and (not role or n.role.casefold() == role.casefold())]
        hits = [n for n in pool if n.name.casefold() == want]
        if not hits and not exact:
            hits = [n for n in pool if want and want in n.name.casefold()]
        prefer = FILLABLE if action == "fill" else INTERACTIVE
        best = [n for n in hits if n.role in prefer]
        return best or hits

    async def _by_selector(self, nodes: list[Node], target: Target, action: str) -> tuple[list[Node], str]:
        where = {"css": f"css «{target.value}»", "xpath": f"xpath «{target.value}»", "testid": f"data-testid «{target.value}»"}[target.by]
        if not self.s.has("evaluate_script"):
            raise ToolFailed(f"{where}: в MCP нет evaluate_script — используйте локатор по тексту.")
        js = _RESOLVE_JS % json.dumps({"by": target.by, "value": target.value}, ensure_ascii=False)
        found = parse_script_result((await self.s.call("evaluate_script", function=js)).text)
        items = found.get("items") or [] if isinstance(found, dict) else []
        out: list[Node] = []
        seen: dict[str, int] = {}
        for item in items:
            name = " ".join(str(item.get("name") or "").split())
            if not name:
                continue
            same = self._by_name(nodes, name, target.role, exact=True, action=action)
            k = seen.get(name, 0)
            seen[name] = k + 1
            if k < len(same):
                out.append(same[k])
        if items and not out:
            raise ToolFailed(f"{where}: элемент есть на странице, но без доступного имени — в снапшоте его не адресовать. "
                             "Используйте локатор по тексту или добавьте aria-label/data-testid с подписью.")
        return out, where

    # ── шаги ─────────────────────────────────────────────────────────────────

    async def prepare(self) -> None:
        vp = self.sc.viewport
        if self.s.has("resize_page"):
            try:
                await self.s.call("resize_page", width=vp.width, height=vp.height)
            except ToolFailed as exc:
                self._limit(f"Размер окна {vp.width}×{vp.height} не установлен: {exc}")

    async def exec_step(self, st: Step, res: StepResult) -> None:
        a = st.action
        timeout_ms = st.timeout_s * 1000 if st.timeout_s else None
        if a == "api":
            await self.exec_api(st, res)
            return
        if a == "db_query":
            await self.exec_db(st, res)
            return
        if self.s is None:
            raise _Blocked("Браузер не запущен: сценарий с шагами в браузере запускается при доступном SberBrowser.")
        self.browser_used = True
        if a == "goto":
            url = resolve_url(self.sc.base_url, self.render(st.url))
            try:
                await self.s.call("navigate_page", type="url", url=url, timeout=timeout_ms)
            except ToolFailed as exc:
                self.url = url
                if _PORT_HINTS.search(str(exc)):      # браузер стартует лениво — конфликт порта всплывает на первой навигации
                    raise _Blocked(explain_start_failure(str(exc))) from exc
                raise _Blocked(f"Страница {url} не открылась: {exc}") from exc
            self.url = url
            self.nodes_fresh = False
            await self.snapshot()
        elif a in ("click", "hover", "fill"):
            node = await self.resolve(st.target, a)
            if a == "fill":
                await self.s.call("fill", uid=node.uid, value=self.render(st.value))
            else:
                await self.s.call(a, uid=node.uid)
            res.detail = f"{node.role} «{node.name}» ({node.uid})"
            self.nodes_fresh = False
        elif a == "press_key":
            await self.s.call("press_key", key=st.key)
            self.nodes_fresh = False
        elif a == "wait_for":
            try:
                await self.s.call("wait_for", text=self.render(st.text), timeout=timeout_ms)
            except ToolFailed as exc:
                raise _StepFail(f"Текст «{st.text}» не появился", "assert", str(exc)) from exc
            self.nodes_fresh = False
        elif a == "assert_text":
            nodes = await self.snapshot(force=True)
            want = self.render(st.text).casefold()
            if not any(want in n.name.casefold() for n in nodes):
                raise _StepFail(f"На странице нет текста «{st.text}»", "assert", st.expected)
        elif a == "assert_url":
            await self.snapshot(force=True)
            if self.render(st.text) not in self.url:
                raise _StepFail(f"Адрес {self.url or '(неизвестен)'} не содержит «{st.text}»", "assert", st.expected)
        elif a == "screenshot":
            res.screenshot = await self.shot(st.name or f"step-{res.index}")
        elif a == "check":
            await self.collect(res.index)
            self._check_dom(await self.snapshot(force=True), res.index)
        if a in NAVIGATING or a in ("fill", "wait_for"):
            await self.collect(res.index)

    async def exec_api(self, st: Step, res: StepResult) -> None:
        if self.http is None:
            raise _Blocked("HTTP-клиент для запросов к API не создан.")
        method = st.method or "GET"
        url = resolve_url(self.sc.base_url, self.render(st.url))
        headers = {k.strip(): self.render(v) for k, v in st.headers.items() if k.strip()}
        body = self.render(st.body)
        self.api_calls += 1
        row = {"step": res.index, "kind": "api", "method": method, "url": self.mask(url), "status": None, "failed": False, "bad": False}
        self.net_rows.append(row)
        from agents.ui_check_http import HttpFailed
        try:
            r = await self.http.request(method, url, headers=headers, body=body, use_auth=st.use_auth,
                                        timeout=float(st.timeout_s) if st.timeout_s else None)
        except HttpFailed as exc:
            row.update(failed=True, bad=True, raw=str(exc))
            raise _StepFail(f"{method} {_short(url)} → нет HTTP-ответа: {exc}", "api", "",
                            method=method, url=url, status="нет ответа",
                            hint="Проверьте адрес, доступность стенда, CA и клиентский сертификат в подключении «Проверки UI».") from exc
        row.update(status=r.status, ms=r.ms)
        res.detail = f"{method} {_short(self.mask(url))} → {r.status} за {r.ms} мс"
        expect = st.expect_status.strip() or "2xx"
        if not _status_ok(r.status, expect):
            row["bad"] = True
            raise _StepFail(f"{method} {_short(url)} → {r.status}, ожидался {expect}", "api",
                            self.mask(r.text[:MAX_BODY_CHARS]), method=method, url=url, status=str(r.status),
                            hint="Сверьте статус с документацией метода; тело ответа — в деталях находки.")
        data, parsed = None, False
        if st.expect_json or (st.save_as and st.save_path):
            try:
                data, parsed = json.loads(r.text), True
            except ValueError:
                raise _StepFail(f"{method} {_short(url)}: ответ не JSON", "api", self.mask(r.text[:MAX_BODY_CHARS]),
                                method=method, url=url, status=str(r.status)) from None
        missing = [p for p in st.expect_json if _json_path(data, p) is _MISSING]
        if missing:
            raise _StepFail(f"{method} {_short(url)}: в ответе нет полей {', '.join(missing)}", "api",
                            self.mask(r.text[:MAX_BODY_CHARS]), method=method, url=url, status=str(r.status))
        want = self.render(st.text)
        if want and want not in r.text and want not in _unescaped(r.text, data if parsed else _MISSING):
            raise _StepFail(f"{method} {_short(url)}: в ответе нет «{want[:80]}»", "api", self.mask(r.text[:MAX_BODY_CHARS]),
                            method=method, url=url, status=str(r.status))
        if st.save_as:
            value = _json_path(data, st.save_path) if parsed and st.save_path else r.text.strip()
            if value is _MISSING:
                raise _StepFail(f"Поле {st.save_path} для переменной {st.save_as} не найдено в ответе", "api",
                                self.mask(r.text[:MAX_BODY_CHARS]), method=method, url=url, status=str(r.status))
            self._save_var(st.save_as, value)
            res.detail += f"; {st.save_as} = {self.mask(self.vars[st.save_as])[:80]}"

    async def exec_db(self, st: Step, res: StepResult) -> None:
        if self.db_exec is None:
            raise _Blocked("Выполнение запросов к БД недоступно.")
        from agents.ui_check_db import MAX_ROWS_IN_REPORT, DbError
        sql = self.render(st.sql)
        try:
            out = await asyncio.to_thread(self.db_exec, st.connection_id, sql)
        except DbError as exc:
            raise _StepFail(f"Запрос к БД не выполнен: {self.mask(str(exc))[:300]}", "db", self.mask(sql)[:2000],
                            hint="Проверьте подключение в «Тестовых данных» и SQL (только чтение).") from exc
        rows, cols = out.get("rows") or [], out.get("columns") or []
        self.db_rows.append({"step": res.index, "db": out.get("db_name", ""), "sql": self.mask(sql)[:2000], "columns": cols,
                             "rows": [[self.mask(str(v)) if isinstance(v, str) else v for v in r] for r in rows[:MAX_ROWS_IN_REPORT]],
                             "row_count": out.get("row_count", len(rows)), "demo": bool(out.get("demo"))})
        if out.get("demo"):
            self._limit("Мок-режим: запросы к БД выполнены в демо-SQLite, а не в базе «Тестовых данных».")
        res.detail = f"{out.get('db_name', '')}: строк {len(rows)}"
        if st.expect_rows and not _rows_ok(len(rows), st.expect_rows):
            raise _StepFail(f"Строк {len(rows)}, ожидалось {st.expect_rows.strip()}", "db", self.mask(sql)[:2000])
        want = self.render(st.text)
        if want:
            first = [str(v) for v in (rows[0] if rows else [])]
            if not any(want in v for v in first):
                raise _StepFail(f"В первой строке нет значения «{want[:80]}»", "db", self.mask(sql)[:2000])
        if st.save_as:
            if not rows:
                raise _StepFail(f"Запрос не вернул строк — переменная {st.save_as} не задана", "db", self.mask(sql)[:2000])
            col = st.save_path.strip()
            idx = next((i for i, c in enumerate(cols) if str(c).lower() == col.lower()), None) if col else 0
            if idx is None:
                raise _StepFail(f"Колонки {col} нет в результате ({', '.join(map(str, cols))})", "db", self.mask(sql)[:2000])
            value = rows[0][idx]
            self._save_var(st.save_as, "" if value is None else str(value))
            res.detail += f"; {st.save_as} = {self.mask(self.vars[st.save_as])[:80]}"

    def _check_dom(self, nodes: list[Node], step: int | None) -> None:
        if len(nodes) < self.sc.checks.dom_min_nodes and self.dom == "ok":
            self.dom = "empty"
            self.problems.append(Problem(
                severity="high", kind="dom", step=step, title=f"Страница почти пустая: узлов {len(nodes)} при минимуме {self.sc.checks.dom_min_nodes}",
                detail="Если страница рисуется на canvas или без семантики, это ограничение проверки, а не пустой DOM.",
                next_action="Посмотрите скриншот; при ложном срабатывании уменьшите «минимум узлов» в проверках сценария.",
            ))

    async def run(self) -> dict:
        n = len(self.steps)
        self.progress(1, "Запуск браузера" if self.s else "Запуск проверки")
        try:
            if self.s:
                await self.prepare()
            stop = False
            for st, res in zip(self.sc.steps, self.steps):
                if stop:
                    res.status = "skipped"
                    continue
                self.progress(int(5 + 85 * (res.index - 1) / max(n, 1)), f"Шаг {res.index} из {n}: {res.title}")
                t0 = time.monotonic()
                try:
                    await self.exec_step(st, res)
                    res.status = "ok"
                except _StepFail as exc:
                    res.status, res.detail = "fail", self.mask(exc.title)
                    if st.action not in NO_BROWSER:
                        res.screenshot = res.screenshot or await self._safe_shot(f"fail-step-{res.index}")
                    self.problems.append(Problem(severity="high", kind=exc.kind, title=self.mask(f"Шаг {res.index}: {exc.title}"),
                                                 detail=exc.detail, step=res.index, screenshot=res.screenshot,
                                                 method=exc.method, url=self.mask(exc.url), status=exc.status,
                                                 next_action=exc.hint or "Сверьте ожидание шага с экраном на скриншоте."))
                    stop = self.sc.on_fail == "stop"
                except ToolFailed as exc:
                    res.status, res.detail = "fail", str(exc)
                    res.screenshot = await self._safe_shot(f"fail-step-{res.index}")
                    self.problems.append(Problem(severity="high", kind="step", title=f"Шаг {res.index}: {res.title} — не выполнен",
                                                 detail=str(exc), step=res.index, screenshot=res.screenshot,
                                                 next_action="Проверьте элемент на скриншоте; для точного попадания задайте data-testid/css или роль."))
                    stop = self.sc.on_fail == "stop"
                finally:
                    res.ms = int((time.monotonic() - t0) * 1000)
            self.progress(92, "Итоговая проверка страницы" if self.browser_used else "Итог")
            if not self.blocked_reason and self.browser_used:
                await self.collect(None)
                self._check_dom(await self.snapshot(force=True), None)
                await self._safe_shot("final")
        except _Blocked as exc:
            self.blocked_reason = str(exc)
            self._mark_blocked()
            await self._safe_shot("blocked")
        except BrowserUnavailable as exc:
            self.blocked_reason = str(exc)
            self._mark_blocked()
        return self.finish()

    def _mark_blocked(self) -> None:
        for res in self.steps:
            if res.status == "pending":
                res.status = "error" if not any(r.status == "error" for r in self.steps) else "skipped"
                if res.status == "error":
                    res.detail = self.blocked_reason

    async def _safe_shot(self, name: str) -> str:
        if self.s is None:
            return ""
        try:
            return await self.shot(name)
        except (ToolFailed, BrowserUnavailable):
            return ""

    # ── отчёт ────────────────────────────────────────────────────────────────

    def finish(self, *, cancelled: bool = False, blocked_reason: str = "") -> dict:
        """Собрать и записать отчёт. Синхронно: вызывается и после отмены/таймаута, когда MCP уже закрыт."""
        if blocked_reason and not self.blocked_reason:
            self.blocked_reason = blocked_reason
            self._mark_blocked()
        if cancelled and not self.blocked_reason:
            self.blocked_reason = "Прогон отменён пользователем."
            self._mark_blocked()
        status = "BLOCKED" if self.blocked_reason else "FAIL" if self.problems else "PASS"
        console_errors = sum(p.kind == "console" for p in self.problems) + self._extra_console
        network_errors = sum(p.kind == "network" for p in self.problems)
        line = (f"STATUS: {status} console_errors={console_errors} network_errors={network_errors} "
                f"dom={self.dom} url={self.url or '-'}")
        done = sum(r.status == "ok" for r in self.steps)
        checked = [f"Шагов выполнено: {done} из {len(self.steps)}"]
        if self.browser_used or self.s is not None and any(st.action not in NO_BROWSER for st in self.sc.steps):
            checked += [f"Сетевых запросов просмотрено: {self.requests_seen}",
                        f"Сообщений консоли просмотрено: {len(self.console_rows)}"]
        if self.api_calls:
            checked.append(f"Запросов к API: {self.api_calls}")
        if self.db_rows:
            checked.append(f"Запросов к БД: {len(self.db_rows)}")
        order = {"high": 0, "medium": 1}
        report = {
            "verdict": line, "status": status, "blocked_reason": self.blocked_reason,
            "counts": {"console": console_errors, "network": network_errors, "dom": self.dom,
                       "steps_ok": done, "steps_total": len(self.steps),
                       "api": sum(p.kind == "api" for p in self.problems), "db": sum(p.kind == "db" for p in self.problems)},
            "url": self.url, "started_at": self.started_at, "duration_s": round(time.monotonic() - self.started, 1),
            "scenario": {"id": self.sc.id, "version": self.sc.version, "name": self.sc.name},
            "steps": [r.__dict__ for r in self.steps],
            "problems": [p.__dict__ for p in sorted(self.problems, key=lambda p: order.get(p.severity, 9))],
            "ignored": self.ignored, "limitations": self.limitations, "checked": checked, "shots": self.shots,
            "db": self.db_rows,
        }
        self._write(report)
        return report

    def _write(self, report: dict) -> None:
        (self.dir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
        with open(self.dir / "console.jsonl", "w", encoding="utf-8") as f:
            f.writelines(json.dumps(r, ensure_ascii=False) + "\n" for r in self.console_rows)
        with open(self.dir / "network.jsonl", "w", encoding="utf-8") as f:
            f.writelines(json.dumps(r, ensure_ascii=False) + "\n" for r in self.net_rows)
        (self.dir / "verdict.md").write_text(verdict_markdown(report), encoding="utf-8")


class _Blocked(Exception):
    pass


class _StepFail(Exception):
    def __init__(self, title: str, kind: str, detail: str = "", *, method: str = "", url: str = "", status: str = "",
                 hint: str = ""):
        super().__init__(title)
        self.title, self.kind, self.detail = title, kind, detail
        self.method, self.url, self.status, self.hint = method, url, status, hint


_MISSING = object()


def _unescaped(text: str, data=_MISSING) -> str:
    """JSON-ответ с кириллицей как \\uXXXX → читаемый текст для проверки «в ответе есть …»."""
    if data is _MISSING:
        try:
            data = json.loads(text)
        except ValueError:
            return ""
    return json.dumps(data, ensure_ascii=False)


def _json_path(data, path: str):
    """Значение по пути «items.0.id» (точки; число — индекс массива). Нет — _MISSING."""
    cur = data
    for part in [p for p in path.strip().split(".") if p != ""]:
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        elif isinstance(cur, list) and part.lstrip("-").isdigit() and -len(cur) <= int(part) < len(cur):
            cur = cur[int(part)]
        else:
            return _MISSING
    return cur


def _status_ok(status: int, expect: str) -> bool:
    if not STATUS_RE.match(expect):
        return 200 <= status < 300
    for item in expect.split(","):
        item = item.strip().lower()
        if item.endswith("xx") and str(status)[0] == item[0]:
            return True
        if item == str(status):
            return True
    return False


def _rows_ok(n: int, expect: str) -> bool:
    m = ROWS_RE.match(expect)
    if not m:
        return True
    op, want = m[1] or "=", int(m[2])
    return {"=": n == want, ">=": n >= want, "<=": n <= want, ">": n > want, "<": n < want}[op]


def _short(url: str, size: int = 110) -> str:
    url = redact(url)
    return url if len(url) <= size else url[:size - 1] + "…"


def verdict_markdown(r: dict) -> str:
    out = [r["verdict"]]
    if r["blocked_reason"]:
        out.append(f"BLOCKED_REASON: {r['blocked_reason']}")
    out += ["", f"# {r['scenario']['name']} (v{r['scenario']['version']})", "", "## Checked"]
    out += [f"- {x}" for x in r["checked"]]
    out += ["", "## Problems"] + ([f"- [{p['severity']}] {p['title']}" + (f" — скриншот {p['screenshot']}" if p["screenshot"] else "")
                                   for p in r["problems"]] or ["- нет"])
    out += ["", "## Ignored"] + ([f"- {i['text']} (по «{i['pattern']}»)" for i in r["ignored"]] or ["- нет"])
    out += ["", "## Limitations"] + ([f"- {x}" for x in r["limitations"]] or ["- нет"])
    return "\n".join(out) + "\n"


async def inspect_page(session: DevtoolsSession, url: str, run_dir: Path) -> dict:
    """«Снять элементы страницы»: открыть адрес и вернуть элементы снапшота (роль + имя) — для выбора локатора в редакторе."""
    run_dir.mkdir(parents=True, exist_ok=True)
    try:
        await session.call("navigate_page", type="url", url=url)
    except ToolFailed as exc:
        raise ToolFailed(f"Страница {url} не открылась: {exc}") from exc
    nodes = parse_snapshot((await session.call("take_snapshot")).text)
    items, seen = [], set()
    for n in nodes:
        if n.role == "RootWebArea" or not n.name or (n.role, n.name) in seen:
            continue
        seen.add((n.role, n.name))
        items.append({"role": n.role, "name": n.name[:200], "interactive": n.role in INTERACTIVE})
    items.sort(key=lambda x: (not x["interactive"]))
    shot = ""
    if session.has("take_screenshot"):
        path = run_dir / "inspect.png"
        try:
            if session.accepts("take_screenshot", "filePath"):
                await session.call("take_screenshot", format="png", filePath=str(path))
            else:
                res = await session.call("take_screenshot", format="png")
                if res.images:
                    path.write_bytes(res.images[0])
            shot = "inspect.png" if path.exists() else ""
        except ToolFailed:
            shot = ""
    return {"url": snapshot_url(nodes) or url, "elements": items[:400], "total": len(items), "screenshot": shot}
