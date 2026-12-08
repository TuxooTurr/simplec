#!/usr/bin/env python3
"""Проверка запущенного Shark одной командой: мост GigaCode, API, фронтенд, bsdtar, LLM-провайдер моста, PVS MCP.

Запуск:  bash scripts/restart.sh check   (или python scripts/shark_check.py)
Только стандартная библиотека; запросы идут напрямую, без прокси окружения.
Секреты, логи и ответы моделей не печатаются. Итог дублируется в .work/shark-runtime/check.json.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
REPORT = ROOT / ".work" / "shark-runtime" / "check.json"
API = "http://127.0.0.1:8000"
WEB = "http://127.0.0.1:3000/"
# Локальная универсальная учётка из backend/api/auth.py (только для 127.0.0.1).
LOGIN = os.getenv("SHARK_CHECK_LOGIN", "Sber911")
PASSWORD = os.getenv("SHARK_CHECK_PASSWORD", "1234567")

_opener = build_opener(ProxyHandler({}))


def _env_file_values() -> dict[str, str]:
    raw = os.getenv("SHARK_ENV_FILE", "").strip()
    path = Path(raw).expanduser() if raw else Path.home() / ".simpletest" / "shark-corp.env"
    if not path.is_file():
        return {}
    try:
        from dotenv import dotenv_values
        return {k: v or "" for k, v in dotenv_values(path).items()}
    except Exception:
        return {}


def _call(method: str, url: str, *, token: str = "", body: dict | None = None, timeout: float = 10):
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        with _opener.open(Request(url, data=data, headers=headers, method=method), timeout=timeout) as r:
            text = r.read().decode("utf-8", "replace")
            return r.status, (json.loads(text) if text.strip().startswith(("{", "[")) else text)
    except HTTPError as e:
        text = e.read().decode("utf-8", "replace")
        try:
            payload = json.loads(text)
        except ValueError:
            payload = text
        return e.code, payload
    except (URLError, OSError, TimeoutError) as e:
        return 0, str(getattr(e, "reason", e))


def _detail(payload) -> str:
    if isinstance(payload, dict):
        return str(payload.get("detail") or payload.get("message") or "")[:160]
    return str(payload)[:160]


def _bsdtar_check(env: dict[str, str]) -> tuple[bool | None, str, str]:
    """bsdtar (libarchive) распаковывает загружаемые логи в 7z и RAR. Без него Shark работает, но эти архивы отклоняются."""
    install = "Установите пакет libarchive-tools (Debian/Astra) или bsdtar (RHEL); свой путь — SHARK_BSDTAR в shark-corp.env."
    configured = (os.getenv("SHARK_BSDTAR") or env.get("SHARK_BSDTAR") or "").strip()
    tool = configured or shutil.which("bsdtar")
    if not tool:
        return None, "не найден: логи в 7z и RAR не принимаются, остальные форматы работают", install
    try:
        out = subprocess.run([tool, "--version"], capture_output=True, text=True, timeout=10, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError) as exc:
        return False, f"{tool} не запускается: {exc}"[:160], install
    match = re.search(r"libarchive (\d+)\.(\d+)(?:\.(\d+))?", out.stdout + out.stderr)
    if out.returncode or not match:
        return False, f"{tool} ответил неожиданно (код {out.returncode})", install
    version = tuple(int(x or 0) for x in match.groups())
    text = ".".join(map(str, version))
    if version < (3, 6):
        return None, f"libarchive {text}: 7z и RAR4 работают, RAR5 — нет", "Для RAR5 обновите libarchive до 3.6+."
    return True, f"libarchive {text}: 7z и RAR принимаются", ""


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skip-pvs", action="store_true", help="не выполнять живой запрос в PVS")
    parser.add_argument("--skip-llm", action="store_true", help="не отправлять ping модели через мост")
    args = parser.parse_args()

    env = _env_file_values()
    port = os.getenv("GIGACODE_BRIDGE_PORT") or env.get("GIGACODE_BRIDGE_PORT") or "8001"
    bridge_wanted = bool((os.getenv("GIGACODE_BRIDGE_KEY") or env.get("GIGACODE_BRIDGE_KEY") or "").strip())
    results: list[dict] = []

    def add(name: str, ok: bool | None, message: str, hint: str = "") -> None:
        results.append({"check": name, "ok": ok, "message": message, "hint": hint})

    # 1. Мост
    code, payload = _call("GET", f"http://127.0.0.1:{port}/health", timeout=5)
    if code == 200 and isinstance(payload, dict):
        if payload.get("tokenPresent"):
            add("Мост GigaCode", True, f"работает на :{port}, токен Desktop найден")
        else:
            add("Мост GigaCode", False, f"работает на :{port}, но нет токена GigaCode Desktop",
                "Откройте GigaCode Desktop и войдите — токен появится сам.")
    elif bridge_wanted:
        add("Мост GigaCode", False, f"не отвечает на :{port}",
            "Перезапустите: bash scripts/restart.sh (мост стартует сам при GIGACODE_BRIDGE_KEY).")
    else:
        add("Мост GigaCode", False, "не настроен: нет GIGACODE_BRIDGE_KEY",
            "Добавьте GIGACODE_BRIDGE_KEY в ~/.simpletest/shark-corp.env и перезапустите.")

    # 2. API и фронтенд
    code, _ = _call("GET", f"{API}/healthz", timeout=5)
    add("Бэкенд :8000", code == 200, "отвечает" if code == 200 else f"не отвечает ({code or 'нет соединения'})")
    code, _ = _call("GET", WEB, timeout=30)
    add("Фронтенд :3000", code == 200, "отвечает" if code == 200 else f"не отвечает ({code or 'нет соединения'})")
    add("bsdtar (логи 7z/RAR)", *_bsdtar_check(env))
    if not results[1]["ok"]:
        return _finish(results)

    code, payload = _call("POST", f"{API}/api/auth/login", body={"login": LOGIN, "password": PASSWORD})
    token = payload.get("token", "") if code == 200 and isinstance(payload, dict) else ""
    if not token:
        add("Вход в Shark", False, f"локальная учётка не вошла ({code})")
        return _finish(results)

    # 3. Провайдер моста. С 04.12.2026 он встроенный (only_bridge): адрес и ключ — из shark-corp.env.
    code, config = _call("GET", f"{API}/api/system/config", token=token)
    bridge = config.get("bridge") if code == 200 and isinstance(config, dict) and config.get("only_bridge") else None
    if bridge:
        providers = [bridge] if bridge.get("configured") else []
        if not providers:
            add("LLM-провайдер моста", False, "нет ключа моста",
                "Задайте GIGACODE_BRIDGE_KEY в ~/.simpletest/shark-corp.env и перезапустите bash scripts/restart.sh.")
    else:
        code, payload = _call("GET", f"{API}/api/settings/llm-providers", token=token)
        providers = payload.get("providers", []) if code == 200 and isinstance(payload, dict) else []
    marks = (f"127.0.0.1:{port}", f"localhost:{port}")
    bridge_providers = [p for p in providers if any(m in str(p.get("base_url", "")) for m in marks)]
    if bridge and not providers:
        pass
    elif not bridge_providers:
        add("LLM-провайдер моста", False, "в настройках нет провайдера с адресом моста",
            f"Настройки → LLM-провайдеры → совместимый: base URL http://127.0.0.1:{port}/v1, ключ = GIGACODE_BRIDGE_KEY.")
    elif args.skip_llm:
        add("LLM-провайдер моста", None, "найден, ping пропущен (--skip-llm)")
    else:
        for p in bridge_providers:
            pid = str(p.get("id") or p.get("name"))
            code, res = _call("POST", f"{API}/api/settings/test/llm/{pid}", token=token, timeout=120)
            status = res.get("status") if isinstance(res, dict) else ""
            add(f"LLM {p.get('name') or pid}", status == "green",
                f"статус {status or code}: {_detail(res)}",
                "" if status == "green" else "Этот же статус увидит пользователь в Настройки → LLM-провайдеры.")

    # 4. PVS MCP
    code, info = _call("GET", f"{API}/api/mcp-logs/pvs", token=token)
    if code != 200 or not isinstance(info, dict):
        add("PVS MCP", False, f"настройки не читаются ({code}): {_detail(info)}")
    elif not info.get("launchConfigured"):
        add("PVS MCP", False, "бэкенд запущен без настроек PVS",
            "В SHARK_ENV_FILE нужны LOGS_MCP_TRANSPORT=stdio, LOGS_MCP_COMMAND, OPENSEARCH_URL, "
            "LOGS_PVS_INDEX, LOGS_PVS_FIELDS, LOGS_MCP_NAMESPACE.")
    elif info.get("credentialSource") in ("none", "unavailable"):
        add("PVS MCP", False, f"нет учётной записи PVS (источник: {info.get('credentialSource')})",
            "Сохраните логин/пароль в Настройки → Подключения → PVS MCP (один раз, хранится зашифрованно).")
    elif args.skip_pvs:
        add("PVS MCP", None, f"настроен (учётка: {info.get('credentialSource')}), живой запрос пропущен")
    else:
        code, res = _call("POST", f"{API}/api/mcp-logs/pvs/test", token=token, timeout=180)
        add("PVS MCP", code == 200, _detail(res) or f"ответ {code}",
            "" if code == 200 else "Проверьте VPN/mTLS-сертификаты и LOGS_MCP_COMMAND.")
    return _finish(results)


def _finish(results: list[dict]) -> int:
    width = max(len(r["check"]) for r in results)
    for r in results:
        mark = "✓" if r["ok"] else "–" if r["ok"] is None else "✗"
        print(f"[{mark}] {r['check']:<{width}}  {r['message']}")
        if r["hint"] and not r["ok"]:
            print(f"    → {r['hint']}")
    failed = [r for r in results if r["ok"] is False]
    print("Итог: всё работает." if not failed else f"Итог: проблем — {len(failed)}.")
    try:
        REPORT.parent.mkdir(parents=True, exist_ok=True)
        REPORT.write_text(json.dumps({"ok": not failed, "results": results}, ensure_ascii=False, indent=2))
    except OSError:
        pass
    return 0 if not failed else 1


if __name__ == "__main__":
    sys.exit(main())
