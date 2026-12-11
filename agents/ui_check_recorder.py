"""Рекордер «Проверки UI»: человек кликает и вводит в браузере, Shark записывает действия шагами сценария.

Как работает:
  * браузер DevTools MCP открывается видимым (в режиме attach — подключается к уже запущенному) на адресе стенда;
  * раз в POLL_S секунд evaluate_script ставит на страницу перехватчики (если их ещё нет — после перехода
    на другую страницу они ставятся заново) и забирает накопленные события. Очередь событий лежит
    в sessionStorage вкладки: переживает переход по ссылке в пределах того же сайта, клик перед уходом не теряется;
  * events_to_steps превращает события в шаги формата v1: click, fill, press_key Enter, goto при ручной смене адреса.

Локатор элемента — как пишет человек: data-testid, если есть, иначе видимое имя (aria-label, подпись <label>,
placeholder, текст кнопки/ссылки) с ролью. Значение поля пароля не записывается — подставляется {{auth.password}}.
"""
from __future__ import annotations

from typing import Any, Callable, Optional

import anyio

from agents.ui_check_mcp import DevtoolsSession, ToolFailed, parse_script_result

POLL_S = 1.0
MAX_STEPS = 200

# Возвращает {href, events}; события копятся в sessionStorage["__sharkRec"].
RECORDER_JS = r"""() => {
  const KEY = "__sharkRec";
  const read = () => { try { return JSON.parse(sessionStorage.getItem(KEY) || "[]"); } catch (e) { return []; } };
  const push = (ev) => { try { const q = read(); q.push(ev); sessionStorage.setItem(KEY, JSON.stringify(q.slice(-500))); } catch (e) {} };
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 120);
  const labelOf = (el) => {
    if (el.getAttribute("aria-label")) return clean(el.getAttribute("aria-label"));
    if (el.id) { const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l) return clean(l.innerText); }
    const wrap = el.closest("label"); if (wrap) return clean(wrap.innerText);
    if (el.getAttribute("placeholder")) return clean(el.getAttribute("placeholder"));
    if (el.getAttribute("title")) return clean(el.getAttribute("title"));
    if (["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)) return clean(el.getAttribute("name"));
    return clean(el.innerText || el.value || (el.querySelector("img") || {}).alt);
  };
  const roleOf = (el) => {
    const r = el.getAttribute("role"); if (r) return r;
    const t = el.tagName;
    if (t === "A") return "link";
    if (t === "BUTTON" || (t === "INPUT" && ["button", "submit", "reset"].includes(el.type))) return "button";
    if (t === "INPUT" && el.type === "checkbox") return "checkbox";
    if (t === "INPUT" && el.type === "radio") return "radio";
    if (t === "SELECT") return "combobox";
    if (t === "INPUT" || t === "TEXTAREA") return "textbox";
    return "";
  };
  const target = (el) => {
    const tid = el.closest("[data-testid]");
    if (tid) return { by: "testid", value: tid.getAttribute("data-testid"), role: "" };
    return { by: "text", value: labelOf(el), role: roleOf(el) };
  };
  const clickable = (el) => el.closest('a,button,[role="button"],[role="link"],[role="menuitem"],[role="tab"],[role="option"],' +
    'input[type="checkbox"],input[type="radio"],input[type="submit"],input[type="button"],summary,label') || el;
  if (!window.__sharkRecOn) {
    window.__sharkRecOn = true;
    document.addEventListener("click", (e) => {
      const el = clickable(e.target);
      if (["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) && !["checkbox", "radio", "submit", "button"].includes(el.type)) return;
      push({ t: "click", target: target(el), at: Date.now() });
    }, true);
    document.addEventListener("change", (e) => {
      const el = e.target;
      if (!["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) || ["checkbox", "radio", "submit", "button", "file"].includes(el.type)) return;
      const value = el.tagName === "SELECT" ? clean((el.selectedOptions[0] || {}).text || el.value) : String(el.value || "");
      push({ t: "fill", target: target(el), value: el.type === "password" ? "{{auth.password}}" : value.slice(0, 2000), at: Date.now() });
    }, true);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        const el = e.target;
        if (el && el.tagName === "INPUT") {   // в многострочном поле Enter — перенос строки, не действие
          push({ t: "fill", target: target(el), value: el.type === "password" ? "{{auth.password}}" : String(el.value || "").slice(0, 2000), at: Date.now() });
          push({ t: "key", key: "Enter", at: Date.now() });
        }
      }
    }, true);
  }
  const events = read();
  try { sessionStorage.setItem(KEY, "[]"); } catch (e) {}
  return { href: location.href, events };
}"""


def _target(raw: Any) -> Optional[dict]:
    if not isinstance(raw, dict):
        return None
    value = " ".join(str(raw.get("value") or "").split())[:500]
    if not value:
        return None
    by = raw.get("by") if raw.get("by") in ("text", "testid") else "text"
    return {"by": by, "value": value, "role": str(raw.get("role") or "")[:60], "index": 0, "exact": False}


def events_to_steps(events: list[dict], steps: list[dict]) -> list[dict]:
    """Добавить к шагам события: ввод в то же поле подряд — один шаг fill с последним значением;
    fill + Enter из keydown после change не дублируются; клик без имени элемента пропускается."""
    out = list(steps)
    for ev in events:
        if not isinstance(ev, dict) or len(out) >= MAX_STEPS:
            continue
        kind = ev.get("t")
        if kind == "goto":
            url = str(ev.get("url") or "")[:2000]
            if url and not (out and out[-1].get("action") == "goto" and out[-1].get("url") == url):
                out.append({"action": "goto", "url": url})
        elif kind == "click":
            tg = _target(ev.get("target"))
            if tg:
                out.append({"action": "click", "target": tg})
        elif kind == "fill":
            tg = _target(ev.get("target"))
            if not tg:
                continue
            step = {"action": "fill", "target": tg, "value": str(ev.get("value") or "")[:5000]}
            last = out[-1] if out else None
            if last and last.get("action") == "fill" and last.get("target") == tg:
                out[-1] = step
            else:
                out.append(step)
        elif kind == "key" and ev.get("key") == "Enter":
            if not (out and out[-1].get("action") == "press_key"):
                out.append({"action": "press_key", "key": "Enter"})
    return out


async def record(s: DevtoolsSession, url: str, on_steps: Callable[[list[dict], str], None],
                 stopped: Callable[[], bool], max_seconds: int) -> list[dict]:
    """Открыть адрес и записывать действия, пока stopped() не вернёт True (или не выйдет max_seconds)."""
    if not s.has("evaluate_script"):
        raise ToolFailed("В MCP нет evaluate_script — запись действий недоступна. Сверьте tools/list расширения.")
    await s.call("new_page" if s.has("new_page") else "navigate_page", url=url)
    steps: list[dict] = [{"action": "goto", "url": url}]
    href = url
    on_steps(steps, href)
    pending = [0]

    async def drain() -> None:
        nonlocal steps, href
        try:
            res = parse_script_result((await s.call("evaluate_script", function=RECORDER_JS)).text)
        except ToolFailed:
            return                                 # страница в процессе перехода — заберём на следующем круге
        if not isinstance(res, dict):
            return
        events = [e for e in (res.get("events") or []) if isinstance(e, dict)]
        new_href = str(res.get("href") or href)
        if any(e.get("t") in ("click", "key") for e in events):
            pending[0] = 3            # переход в этом и двух следующих опросах — следствие клика/Enter
        if new_href != href:
            if pending[0] <= 0:
                events = [{"t": "goto", "url": new_href}, *events]     # адрес сменили вручную
            pending[0] = 0
        pending[0] = max(0, pending[0] - 1)
        href = new_href
        if events:
            steps = events_to_steps(events, steps)
        on_steps(steps, href)

    with anyio.move_on_after(max_seconds):
        while not stopped():
            await drain()
            await anyio.sleep(POLL_S)
    await drain()                                  # действия между последним опросом и «Остановить»
    return steps
