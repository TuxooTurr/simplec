#!/usr/bin/env bash
# Shark — запуск локально (macOS / Linux)
set -euo pipefail

GREEN='\033[0;32m'; BLUE='\033[0;36m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
ok()   { echo -e "${GREEN}[✓] $1${NC}"; }
info() { echo -e "${BLUE}[→] $1${NC}"; }
warn() { echo -e "${YELLOW}[!] $1${NC}"; }
err()  { echo -e "${RED}[✗] $1${NC}"; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# Мост GigaCode: auto — поднимается сам, если в окружении или SHARK_ENV_FILE задан
# GIGACODE_BRIDGE_KEY; --with-gigacode — обязательно; --no-gigacode — не запускать.
WITH_GIGACODE=auto
OPEN_BROWSER=true
FRESH_NEXT=false
while [[ $# -gt 0 ]]; do
    case "$1" in
        --with-gigacode) WITH_GIGACODE=true ;;
        --no-gigacode) WITH_GIGACODE=false ;;
        --no-browser) OPEN_BROWSER=false ;;
        --fresh-next-cache) FRESH_NEXT=true ;;
        *) err "Использование: bash start.sh [--with-gigacode|--no-gigacode] [--no-browser] [--fresh-next-cache]" ;;
    esac
    shift
done

# Локальные службы (мост :8001, API :8000) никогда не идут через корпоративный прокси.
# Без этого httpx заворачивает запрос к 127.0.0.1 в HTTP(S)_PROXY и статус моста не рисуется.
for proxy_var in NO_PROXY no_proxy; do
    current="${!proxy_var:-}"
    export "$proxy_var=${current:+$current,}127.0.0.1,localhost,::1"
done

# Conda-окружение Shark ищется само: GigaCode запускает команды без conda activate.
find_conda_env() {
    local name="${SHARK_CONDA_ENV:-simpletest}" base
    local bases=("$HOME/miniconda3" "$HOME/anaconda3" "$HOME/miniforge3" "$HOME/mambaforge" /opt/miniconda3 /opt/anaconda3)
    if [[ -n "${CONDA_EXE:-}" ]]; then
        bases=("$(dirname "$(dirname "$CONDA_EXE")")" "${bases[@]}")
    fi
    for base in "${bases[@]}"; do
        if [[ -x "$base/envs/$name/bin/python" ]]; then
            echo "$base/envs/$name"
            return 0
        fi
    done
    return 1
}

wait_http() {
    "$PYTHON" - "$@" <<'PYWAIT'
import os
import sys
import time
from urllib.request import ProxyHandler, build_opener

pid, url, seconds = sys.argv[1:]
opener = build_opener(ProxyHandler({}))
deadline = time.monotonic() + int(seconds)
while time.monotonic() < deadline:
    try:
        os.kill(int(pid), 0)
    except ProcessLookupError:
        break
    try:
        with opener.open(url, timeout=2) as response:
            if response.status == 200:
                sys.exit(0)
    except OSError:
        pass
    time.sleep(0.5)
sys.exit(1)
PYWAIT
}

check_ports() {
    "$PYTHON" - "$@" <<'PYPORTS'
import socket
import sys

for port in map(int, sys.argv[1:]):
    try:
        with socket.socket() as listener:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            listener.bind(("127.0.0.1", port))
            listener.listen()
    except OSError:
        raise SystemExit(
            f"Порт {port} занят. Запускайте Shark через bash scripts/restart.sh — он сам остановит старые процессы "
            "Shark (в том числе из прежней папки проекта); чужой процесс на порту остановите вручную."
        )
PYPORTS
}

echo ""
echo "  ╔══════════════════════════════════════╗"
echo "  ║        Shark — Запуск           ║"
echo "  ╚══════════════════════════════════════╝"
echo ""

# ── Проверка Python 3.10+ ─────────────────────────────────────
if [[ "${CONDA_DEFAULT_ENV:-}" == "base" ]] && CONDA_FOUND="$(find_conda_env)"; then
    # Активна base — берём окружение Shark, а не базовый Python conda.
    export CONDA_PREFIX="$CONDA_FOUND" CONDA_DEFAULT_ENV="$(basename "$CONDA_FOUND")"
    export PATH="$CONDA_PREFIX/bin:$PATH"
    PYTHON="$CONDA_PREFIX/bin/python"
elif [[ -n "${CONDA_PREFIX:-}" ]]; then
    PYTHON="$CONDA_PREFIX/bin/python"
elif [[ -x ".venv/bin/python" ]]; then
    PYTHON="$SCRIPT_DIR/.venv/bin/python"
    source .venv/bin/activate
elif CONDA_FOUND="$(find_conda_env)"; then
    export CONDA_PREFIX="$CONDA_FOUND" CONDA_DEFAULT_ENV="$(basename "$CONDA_FOUND")"
    export PATH="$CONDA_PREFIX/bin:$PATH"
    PYTHON="$CONDA_PREFIX/bin/python"
    info "Найдено conda-окружение $CONDA_DEFAULT_ENV"
else
    PYTHON=""
    for cmd in python3.12 python3.11 python3.10 python3; do
        if command -v "$cmd" &>/dev/null && "$cmd" -c 'import sys; raise SystemExit(sys.version_info < (3, 10))'; then
            PYTHON="$cmd"
            break
        fi
    done
    [[ -n "$PYTHON" ]] || err "Python 3.10+ не найден. Активируйте окружение Shark или задайте SHARK_CONDA_ENV."
    "$PYTHON" -m venv .venv
    source .venv/bin/activate
    PYTHON="$SCRIPT_DIR/.venv/bin/python"
fi
[[ -x "$PYTHON" ]] && "$PYTHON" -c 'import sys; raise SystemExit(sys.version_info < (3, 10))'     || err "В выбранном окружении нужен Python 3.10+."
ok "Python $("$PYTHON" --version)"

command -v node &>/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)'     || err "Нужен Node.js 20+."
ok "Node.js $(node --version)"
check_ports 8000 3000

# ── Зависимости Python ────────────────────────────────────────
# Ставим не только в пустое окружение, но и когда изменился requirements.txt:
# раньше проверялся один fastapi, и новые пакеты (playwright, mcp, cryptography)
# после обновления кода не доезжали — веб-коннектор падал с «No module named 'playwright'».
# Отметка = окружение + хэш requirements.txt; другое окружение или новый файл → pip install.
DEPS_STAMP="$("$PYTHON" - <<'PY'
import hashlib, sys
print(sys.prefix + "|" + hashlib.sha256(open("requirements.txt", "rb").read()).hexdigest())
PY
)"
if ! "$PYTHON" -c "import fastapi" &>/dev/null || [ "$(cat .deps-installed 2>/dev/null)" != "$DEPS_STAMP" ]; then
    info "Устанавливаю/обновляю зависимости Python. Первый раз — 3–10 минут (около 150 МБ), дальше — секунды."
    # Прогресс видно: раньше установка шла молча (-q) и выглядела зависшей.
    # --prefer-binary — только готовые сборки, без долгой компиляции из исходников.
    "$PYTHON" -m pip install --prefer-binary --progress-bar on -r requirements.txt \
        || err "pip install не прошёл. В корпоративной сети проверьте прокси/зеркало PyPI и повторите: pip install -r requirements.txt"
    echo "$DEPS_STAMP" > .deps-installed
    ok "Зависимости Python установлены"
fi

# ── Зависимости Node.js ───────────────────────────────────────
# Отметка = хэш package-lock.json: изменился (обновили проект) — доставляем, иначе не трогаем.
# npm ci — точно по lock-файлу и быстрее npm install; --no-audit/--no-fund убирают лишние
# запросы в интернет, которые в корпоративной сети висят до таймаута.
NODE_STAMP="$("$PYTHON" -c 'import hashlib; from pathlib import Path; print(hashlib.sha256(Path("frontend/package-lock.json").read_bytes()).hexdigest())')"
if [ ! -f "frontend/node_modules/next/dist/server/lib/start-server.js" ] || [ "$(cat frontend/.deps-installed 2>/dev/null)" != "$NODE_STAMP" ]; then
    info "Устанавливаю зависимости Node.js. Первый раз — 1–5 минут (около 370 МБ), дальше — секунды."
    npm ci --prefix frontend --no-audit --no-fund --loglevel=error \
        || err "npm ci не прошёл. В корпоративной сети проверьте прокси/зеркало npm и повторите: npm ci --prefix frontend"
    echo "$NODE_STAMP" > frontend/.deps-installed
    ok "Node.js зависимости установлены"
fi

# ── frontend/.env.local (WebSocket URL) ──────────────────────
if [ ! -f "frontend/.env.local" ]; then
    info "Создаю frontend/.env.local..."
    cp frontend/.env.local.example frontend/.env.local
    ok "frontend/.env.local создан"
fi

BACKEND_PID=""
FRONTEND_PID=""
BRIDGE_PID=""
stop_children() {
    local pid
    for pid in "$FRONTEND_PID" "$BACKEND_PID" "$BRIDGE_PID"; do
        if [[ -n "$pid" ]]; then
            kill "$pid" 2>/dev/null || true
        fi
    done
}
trap stop_children EXIT
trap 'exit 0' INT TERM

# ── Закрытая конфигурация контура ─────────────────────────────
# Порядок: SHARK_ENV_FILE из окружения → из .env → ~/.simpletest/shark-corp.env, если он есть.
# Отсюда же берутся PVS MCP (LOGS_MCP_*, OPENSEARCH_*) и ключ моста — бэкенд и мост читают тот же файл.
# bash 3.2 на macOS: без mapfile, читаем три строки.
{ read -r SHARK_ENV_FILE; read -r BRIDGE_PORT; read -r BRIDGE_KEY_SET; } < <("$PYTHON" - <<'PYENV'
import os
from pathlib import Path
from dotenv import dotenv_values, load_dotenv

load_dotenv(".env")
settings = os.getenv("SHARK_ENV_FILE", "").strip()
path = Path(settings).expanduser() if settings else Path.home() / ".simpletest" / "shark-corp.env"
if not settings and not path.is_file():
    path = None
values = dotenv_values(path) if path and path.is_file() else {}
key = (os.getenv("GIGACODE_BRIDGE_KEY") or values.get("GIGACODE_BRIDGE_KEY") or "").strip()
port = os.getenv("GIGACODE_BRIDGE_PORT") or values.get("GIGACODE_BRIDGE_PORT") or "8001"
print(path or "")
print(int(port))
print("yes" if key else "no")
PYENV
) || err "Не удалось прочитать .env / SHARK_ENV_FILE (нужен python-dotenv в окружении Shark)."
BRIDGE_PORT="${BRIDGE_PORT:-8001}"
BRIDGE_KEY_SET="${BRIDGE_KEY_SET:-no}"
if [[ -n "$SHARK_ENV_FILE" ]]; then
    [[ -r "$SHARK_ENV_FILE" ]] || err "SHARK_ENV_FILE не найден или не читается: $SHARK_ENV_FILE"
    export SHARK_ENV_FILE
    ok "Конфигурация контура: $SHARK_ENV_FILE"
else
    unset SHARK_ENV_FILE
    warn "Внешний SHARK_ENV_FILE не найден: PVS MCP и мост работают только с переменными окружения."
fi
export GIGACODE_BRIDGE_PORT="$BRIDGE_PORT"

if [[ "$WITH_GIGACODE" == auto ]]; then
    if [[ "$BRIDGE_KEY_SET" == yes ]]; then
        WITH_GIGACODE=true
    else
        WITH_GIGACODE=false
        warn "Мост GigaCode не запускается: нет GIGACODE_BRIDGE_KEY в окружении или SHARK_ENV_FILE."
    fi
fi
if "$WITH_GIGACODE"; then
    check_ports "$BRIDGE_PORT"
fi

if "$FRESH_NEXT"; then
    "$PYTHON" - <<'PYCACHE'
import shutil
from pathlib import Path

cache = Path("frontend/.next/dev")
if not cache.parent.is_symlink():
    if cache.is_symlink():
        cache.unlink()
    elif cache.is_dir():
        shutil.rmtree(cache)
PYCACHE
fi

if "$WITH_GIGACODE"; then
    info "Запускаю локальный мост GigaCode…"
    GIGACODE_BRIDGE_PY="${GIGACODE_BRIDGE_PY:-$PYTHON}" bash scripts/start-gigacode-bridge.sh &
    BRIDGE_PID=$!
    wait_http "$BRIDGE_PID" "http://127.0.0.1:$BRIDGE_PORT/health" 30 || err "Мост не ответил на /health."
fi

info "Запускаю бэкенд (порт 8000)..."
"$PYTHON" -m uvicorn backend.main:app --host 127.0.0.1 --port 8000 &
BACKEND_PID=$!
wait_http "$BACKEND_PID" http://127.0.0.1:8000/healthz 60 || err "Бэкенд не ответил на /healthz."

info "Запускаю фронтенд (порт 3000)..."
npm run dev --prefix frontend -- --hostname 127.0.0.1 --port 3000 &
FRONTEND_PID=$!
wait_http "$FRONTEND_PID" http://127.0.0.1:3000/ 120 || err "Фронтенд не ответил на HTTP-проверку."

ok "Shark запущен: http://localhost:3000"
if [[ -n "${SHARK_READY_FILE:-}" ]]; then
    : > "$SHARK_READY_FILE"
fi
if "$OPEN_BROWSER"; then
    if command -v xdg-open &>/dev/null; then
        xdg-open http://localhost:3000 &>/dev/null &
    elif command -v open &>/dev/null; then
        open http://localhost:3000 &>/dev/null &
    fi
fi

while kill -0 "$BACKEND_PID" "$FRONTEND_PID" 2>/dev/null; do
    if [[ -n "$BRIDGE_PID" ]] && ! kill -0 "$BRIDGE_PID" 2>/dev/null; then
        err "Мост GigaCode остановился."
    fi
    sleep 1
done
err "Бэкенд или фронтенд остановился."
