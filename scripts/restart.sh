#!/usr/bin/env bash
# Единая точка запуска Shark для людей и агентов (ГигаКод):
#   bash scripts/restart.sh          — перезапуск: мост (если есть ключ) + API + фронт + проверка статусов
#   bash scripts/restart.sh status   — состояние сессии
#   bash scripts/restart.sh check    — мост, API, фронт, bsdtar (логи 7z/RAR), LLM-провайдер моста, PVS MCP
#   bash scripts/restart.sh stop     — остановка своей сессии
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# Системный python3 на корпоративном macOS — заглушка Xcode CLT, поэтому окружение ищем сами.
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

if [[ "${CONDA_DEFAULT_ENV:-}" != "base" && -n "${CONDA_PREFIX:-}" ]]; then
    PYTHON="$CONDA_PREFIX/bin/python"
elif [[ -x "$ROOT/.venv/bin/python" ]]; then
    PYTHON="$ROOT/.venv/bin/python"
elif CONDA_FOUND="$(find_conda_env)"; then
    # start.sh и мост берут Python отсюда же.
    export CONDA_PREFIX="$CONDA_FOUND" CONDA_DEFAULT_ENV="$(basename "$CONDA_FOUND")"
    export PATH="$CONDA_PREFIX/bin:$PATH"
    PYTHON="$CONDA_PREFIX/bin/python"
elif [[ -n "${CONDA_PREFIX:-}" ]]; then
    PYTHON="$CONDA_PREFIX/bin/python"
else
    PYTHON=python3
fi
exec "$PYTHON" "$ROOT/scripts/shark_runtime.py" "$@"
