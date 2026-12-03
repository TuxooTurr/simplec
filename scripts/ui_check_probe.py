"""Проба подключения «Проверки UI» к sberbro-devtools на корп-машине (см. docs/ui-check.md → «Подключение»).

Запуск из корня рабочей копии, окружением Shark:
    python scripts/ui_check_probe.py                         # health + tools/list (браузер не поднимается)
    python scripts/ui_check_probe.py --url http://localhost:3000/   # + открыть страницу и снять сырые ответы

Что делает: печатает health и фактические флаги запуска, поднимает MCP, сохраняет tools/list со схемами и сырые
ответы take_snapshot / list_network_requests / list_console_messages / take_screenshot в папку пробы — и рядом то,
как их разобрал Shark. Расхождение формата = правка parse_* в agents/ui_check_mcp.py + тест в tests/.
Секреты: ответы сети прогоняются через redact() перед записью; всё остаётся локально в DATA_DIR/ui_check/probe/.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agents import ui_check_mcp as mcp  # noqa: E402
from db.ui_check_store import root  # noqa: E402

TOOLS_USED = ("navigate_page", "take_snapshot", "take_screenshot", "resize_page", "click", "hover", "fill", "press_key",
              "wait_for", "list_console_messages", "get_console_message", "list_network_requests", "get_network_request",
              "evaluate_script")


async def probe(url: str, out: Path) -> int:
    h = mcp.health()
    s = mcp.settings()
    print("health:", json.dumps(h, ensure_ascii=False, indent=1))
    print("запуск:", s.node, " ".join(s.args()))
    if not h["enabled"]:
        print("\n✗ Раздел недоступен — исправьте причину выше и повторите.")
        return 1
    async with mcp.open_browser(out) as session:
        schemas = {name: session.tools[name] for name in sorted(session.tools)}
        (out / "tools-schemas.json").write_text(json.dumps(schemas, ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"\ntools/list: {len(schemas)} инструментов → {out / 'tools-schemas.json'}")
        missing = [t for t in TOOLS_USED if t not in schemas]
        print("  используемые Shark, но отсутствующие:", ", ".join(missing) or "нет")
        for t in TOOLS_USED:
            if t in schemas:
                props = sorted((schemas[t].get("properties") or {}).keys())
                print(f"  {t}({', '.join(props)}) required={schemas[t].get('required') or []}")
        if not url:
            print("\n✓ MCP поднимается. Для пробы браузера добавьте --url.")
            return 0

        print(f"\nОткрываю {url} …")
        await session.call("navigate_page", type="url", url=url)
        raw = {}
        for tool, args in (("take_snapshot", {}), ("list_network_requests", {"pageSize": 200}),
                           ("list_console_messages", {"pageSize": 200})):
            raw[tool] = (await session.call(tool, **args)).text
            (out / f"raw-{tool}.txt").write_text(mcp.redact(raw[tool]), encoding="utf-8")
        nodes = mcp.parse_snapshot(raw["take_snapshot"])
        reqs, rtrunc = mcp.parse_network(raw["list_network_requests"])
        msgs, ctrunc = mcp.parse_console(raw["list_console_messages"])
        parsed = {
            "snapshot": {"nodes": len(nodes), "url": mcp.snapshot_url(nodes), "first": [n.__dict__ for n in nodes[:15]]},
            "network": {"requests": len(reqs), "truncated": rtrunc, "first": [mcp.redact(json.dumps(r.__dict__, ensure_ascii=False)) for r in reqs[:15]]},
            "console": {"messages": len(msgs), "truncated": ctrunc, "first": [mcp.redact(json.dumps(m.__dict__, ensure_ascii=False)) for m in msgs[:15]]},
        }
        (out / "parsed.json").write_text(json.dumps(parsed, ensure_ascii=False, indent=1), encoding="utf-8")
        shot = out / "probe.png"
        try:
            if session.accepts("take_screenshot", "filePath"):
                await session.call("take_screenshot", format="png", filePath=str(shot))
            else:
                res = await session.call("take_screenshot", format="png")
                if res.images:
                    shot.write_bytes(res.images[0])
        except mcp.ToolFailed as exc:
            print("  скриншот не снят:", exc)
        print(f"  снапшот: узлов {len(nodes)} (разобрано), адрес {parsed['snapshot']['url'] or '—'}")
        print(f"  сеть: запросов {len(reqs)}{' (список обрезан)' if rtrunc else ''}")
        print(f"  консоль: сообщений {len(msgs)}{' (список обрезан)' if ctrunc else ''}")
        print(f"  скриншот: {'есть' if shot.exists() else 'нет'}")
        ok = bool(nodes) and (bool(reqs) or "reqid=" not in raw["list_network_requests"])
        print(f"\n{'✓' if ok else '✗'} Разбор ответов {'совпал с форматом' if ok else 'НЕ совпал — сверьте raw-*.txt с parse_* в agents/ui_check_mcp.py'}.")
        print(f"Материалы пробы: {out}")
        return 0 if ok else 2


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--url", default="", help="страница для пробы браузера (например http://localhost:3000/)")
    a = p.parse_args()
    out = root() / "probe" / datetime.now().strftime("%Y%m%d-%H%M%S")
    out.mkdir(parents=True, exist_ok=True)
    try:
        code = asyncio.run(probe(a.url.strip(), out))
    except mcp.UiCheckError as exc:
        print(f"\n✗ {exc}\nЖурнал MCP: {out / 'mcp-stderr.log'}")
        code = 1
    sys.exit(code)


if __name__ == "__main__":
    main()
