#!/usr/bin/env python3
"""Manage a detached Shark session started by this checkout."""
from __future__ import annotations

import argparse
import fcntl
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / ".work" / "shark-runtime"
READY = RUNTIME / "ready"
STOP = RUNTIME / "stop"
LOG = RUNTIME / "shark.log"


def _lock(name: str, *, blocking: bool = True):
    lock = (RUNTIME / name).open("a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
    except BlockingIOError:
        lock.close()
        return None
    return lock


def _running() -> bool:
    lease = _lock("session.lock", blocking=False)
    if lease is None:
        return True
    lease.close()
    return False


def _stop() -> bool:
    if not _running():
        return True
    STOP.touch()
    for _ in range(120):
        time.sleep(0.25)
        if not _running():
            return True
    print(f"Службы ещё завершаются. Журнал: {LOG}", file=sys.stderr)
    return False


def _finish_child(child: subprocess.Popen) -> None:
    try:
        os.killpg(child.pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        child.poll()
        try:
            os.killpg(child.pid, 0)
        except ProcessLookupError:
            return
        time.sleep(0.2)
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    child.wait()


# ── Старые процессы на портах Shark ──────────────────────────────────────────
#
# Сессию ведёт блокировка в .work/shark-runtime этой папки. Скачали новую версию и заменили папку — блокировки нет,
# а API (8000), мост (8001) и фронт (3000) из прежней папки живы и держат порты: start.sh падал с «Порт занят».
# Перед запуском и при stop гасим их. Трогаем только процессы Shark (по командной строке процесса или его
# родителя: uvicorn --reload слушает порт из дочернего процесса); чужой процесс на порту — не трогаем, сообщаем.

SHARK_MARKERS = ("backend.main:app", "gigacode_bridge", "start-gigacode-bridge", "next-server", "next dev",
                 "next/dist/bin/next", "start-server.js")


def is_shark_command(command: str) -> bool:
    return any(marker in command for marker in SHARK_MARKERS)


def _env_file_value(name: str) -> str:
    """Значение из SHARK_ENV_FILE или ~/.simpletest/shark-corp.env (без зависимостей: start.sh ещё не ставил пакеты)."""
    path = Path(os.getenv("SHARK_ENV_FILE", "").strip() or Path.home() / ".simpletest" / "shark-corp.env").expanduser()
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return ""
    for line in lines:
        key, sep, value = line.strip().removeprefix("export ").partition("=")
        if sep and key.strip() == name:
            return value.strip().strip("\"'")
    return ""


def shark_ports() -> list[int]:
    bridge = os.getenv("GIGACODE_BRIDGE_PORT", "").strip() or _env_file_value("GIGACODE_BRIDGE_PORT") or "8001"
    try:
        bridge_port = int(bridge)
    except ValueError:
        bridge_port = 8001
    return list(dict.fromkeys([8000, bridge_port, 3000]))


def _run(*cmd: str) -> str:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=10).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ""


def _listeners(port: int) -> list[int]:
    out = _run("lsof", "-nP", "-t", f"-iTCP:{port}", "-sTCP:LISTEN")
    return sorted({int(x) for x in out.split() if x.isdigit()})


def _command(pid: int) -> str:
    return _run("ps", "-o", "command=", "-p", str(pid)).strip()


def _parent(pid: int) -> int:
    out = _run("ps", "-o", "ppid=", "-p", str(pid)).strip()
    return int(out) if out.isdigit() else 0


def _is_shark_pid(pid: int) -> bool:
    if is_shark_command(_command(pid)):
        return True
    parent = _parent(pid)
    return parent > 1 and is_shark_command(_command(parent))


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def free_ports(ports: list[int], wait: float = 10.0) -> list[str]:
    """Гасит процессы Shark, которые слушают ports. Возвращает порты, занятые чужими процессами (их не трогаем)."""
    busy: list[str] = []
    for port in ports:
        pids = _listeners(port)
        if not pids:
            continue
        foreign = [pid for pid in pids if not _is_shark_pid(pid)]
        if foreign:
            busy.append(f"порт {port}: {', '.join(f'{pid} ({_command(pid)[:80]})' for pid in foreign)}")
            continue
        print(f"Порт {port} занят старым процессом Shark (PID {', '.join(map(str, pids))}) — останавливаю.", flush=True)
        for pid in pids:
            try:
                os.kill(pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                pass
        deadline = time.monotonic() + wait
        while time.monotonic() < deadline and any(_alive(pid) for pid in pids):
            time.sleep(0.2)
        for pid in pids:
            if _alive(pid):
                try:
                    os.kill(pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and _listeners(port):
            time.sleep(0.2)
    return busy


def _release_ports() -> bool:
    if os.getenv("SHARK_KEEP_PORTS", "").strip().lower() in ("1", "true", "yes"):
        return True                     # тесты и особые случаи: порты не трогаем
    busy = free_ports(shark_ports())
    if busy:
        print("Порты заняты не Shark — их не трогаю, освободите вручную:\n  " + "\n  ".join(busy), file=sys.stderr)
    return not busy


def _check(*extra: str) -> int:
    """Статусы моста, API, фронта, LLM-провайдера моста и PVS — тем же Python, без curl/ps."""
    script = ROOT / "scripts" / "shark_check.py"
    if not script.is_file():
        print("Проверка статусов недоступна: нет scripts/shark_check.py.", file=sys.stderr)
        return 1
    return subprocess.call([sys.executable, str(script), *extra], cwd=ROOT)


def _supervise(lease_fd: int, bridge: str) -> int:
    # The inherited lock is held only while the supervisor is alive.
    with os.fdopen(lease_fd, "a"):
        options = ["--no-browser", "--fresh-next-cache"]
        if bridge:
            options.append(bridge)
        env = dict(os.environ, SHARK_READY_FILE=str(READY))
        child = subprocess.Popen(["bash", "start.sh", *options], cwd=ROOT, env=env, start_new_session=True)
        try:
            while child.poll() is None:
                if STOP.exists():
                    return 0
                time.sleep(0.2)
            return child.returncode
        finally:
            _finish_child(child)
            READY.unlink(missing_ok=True)


def _start(bridge: str, check: bool) -> int:
    READY.unlink(missing_ok=True)
    STOP.unlink(missing_ok=True)
    LOG.touch(mode=0o600)
    lease = _lock("session.lock", blocking=False)
    if lease is None:
        return 1
    options = [bridge] if bridge else []
    with lease, LOG.open("ab") as log:
        process = subprocess.Popen(
            [sys.executable, __file__, "--supervise", str(lease.fileno()), *options],
            cwd=ROOT, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
            start_new_session=True, pass_fds=(lease.fileno(),),
        )
    print(f"Запускаю Shark. Журнал: {LOG}", flush=True)
    for _ in range(2400):
        if process.poll() is not None:
            print(f"Запуск завершился с ошибкой. Журнал: {LOG}", file=sys.stderr)
            return 1
        if READY.exists():
            print("Shark готов: http://localhost:3000", flush=True)
            if check:
                print("Проверяю мост, LLM-провайдер и PVS MCP…", flush=True)
                _check()
            return 0
        time.sleep(0.5)
    print(f"Запуск ещё идёт. Проверьте состояние командой status. Журнал: {LOG}", file=sys.stderr)
    return 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", nargs="?", choices=("restart", "stop", "status", "check"), default="restart")
    bridge = parser.add_mutually_exclusive_group()
    bridge.add_argument("--with-gigacode", action="store_const", const="--with-gigacode", dest="bridge",
                        help="мост обязателен (по умолчанию стартует сам при GIGACODE_BRIDGE_KEY)")
    bridge.add_argument("--no-gigacode", action="store_const", const="--no-gigacode", dest="bridge")
    parser.add_argument("--no-check", action="store_true", help="не проверять статусы после запуска")
    parser.add_argument("--supervise", type=int, help=argparse.SUPPRESS)
    args = parser.parse_args()
    RUNTIME.mkdir(parents=True, exist_ok=True, mode=0o700)
    if args.supervise is not None:
        return _supervise(args.supervise, args.bridge or "")
    if args.action == "check":
        return _check()
    with _lock("control.lock"):
        if args.action == "status":
            running = _running()
            status = "готов" if running and READY.exists() else "запускается" if running else "остановлен"
            print(f"Shark {status}. Журнал: {LOG}")
            return 0 if running else 1
        if not _stop():
            return 1
        # Процессы Shark из прежней папки (после замены проекта) этой сессией не учтены — гасим по портам.
        ports_free = _release_ports()
        if args.action == "stop":
            print("Сессия Shark остановлена.")
            return 0 if ports_free else 1
        if not ports_free:
            return 1
        return _start(args.bridge or "", not args.no_check)


if __name__ == "__main__":
    raise SystemExit(main())
