"""
FastAPI точка входа.

Запуск (dev):
    uvicorn backend.main:app --reload --port 8000

Запуск (prod):
    uvicorn backend.main:app --host 127.0.0.1 --port 8000 --workers 1
"""

import logging
import sys
import warnings
from contextlib import asynccontextmanager
from pathlib import Path

# Добавляем корень проекта (SimpleC/) в sys.path, чтобы импортировать agents/ и db/
_ROOT = Path(__file__).resolve().parent.parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

# uvicorn настраивает только свои логгеры (uvicorn/uvicorn.access/uvicorn.error) —
# логгеры наших модулей (logging.getLogger(__name__)) без явного basicConfig молчат
# при вызове logger.info(...), т.к. root-логгер по умолчанию на уровне WARNING.
# Без этого трейсы вроде backend/api/jira_defects.py не попадают в терминал.
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)

from dotenv import load_dotenv
load_dotenv(_ROOT / ".env")
# Дополнительная конфигурация контура — локальный файл, не отслеживаемый Git.
import os as _env_os
_corp_env = _env_os.getenv("SHARK_ENV_FILE", "").strip()
if _corp_env:
    _corp_path = Path(_corp_env).expanduser()
    if not _corp_path.is_file():
        raise RuntimeError("Файл SHARK_ENV_FILE не найден. Проверьте путь к конфигурации контура.")
    load_dotenv(_corp_path, override=True)

# ── Мок-режим (SHARK_MOCK=1): без корпоративной сети, данные в data_mock/ — см. backend/mock ─────────────────
from db.paths import MOCK as _MOCK
if _MOCK:
    from backend.mock import install as _mock_install
    _mock_install()

# ── Корпоративные SSL-сертификаты (Sber BIG IP proxy) ────────────────────────
import os as _os
_CERTS_BUNDLE = _ROOT / "certs" / "ca-bundle.pem"
if _CERTS_BUNDLE.exists():
    _CERTS_PATH = str(_CERTS_BUNDLE)
    _os.environ.setdefault("SSL_CERT_FILE",      _CERTS_PATH)
    _os.environ.setdefault("REQUESTS_CA_BUNDLE", _CERTS_PATH)
    _os.environ.setdefault("CURL_CA_BUNDLE",     _CERTS_PATH)
# ─────────────────────────────────────────────────────────────────────────────

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request as StarletteRequest

from backend.api import (
    auth, generation, bugs, system, alerts, kernel,
    metrics_systems, metrics_settings, metrics_builder,
    revisor, autotests_gen, autotest_runs, app_settings,
    testdata, jobs, logs, mcp_logs, kafka_explorer, jira_defects, jira_views, jira_tool, zephyr, confluence, people, stands, backup, xlsx_export, model_bench, requirements,
    datagen, hub_tiles, incident_gen, corp_auth, aqa_tracking, tm_gen, dashboard, jira_edit, ether_connect, pixso,
    ui_check, mpr_gen, ke_services, incident_chat,
)

# Веб-коннекторы (Playwright) и MCP-сервер для GigaCode временно отключены.
# (13.10.2026): тяжёлые зависимости, функционал пока не нужен. Код сохранён в webconnect/, mcp_server/,
# backend/api/webconnect.py. Вернуть: True здесь, зависимости в requirements.txt, флаг во frontend/lib/features.ts.
WEB_CONNECTORS_ENABLED = False
from db.postgres import init_db

# Инициализировать таблицы PostgreSQL (идемпотентно)
try:
    init_db()
except Exception as _e:
    warnings.warn(f"PostgreSQL недоступен, Генератор метрик не будет работать: {_e}")
if _MOCK:
    from backend.mock import seed_settings as _mock_seed
    _mock_seed()


@asynccontextmanager
async def lifespan(app_: FastAPI):
    # Startup: применить настройки из БД к os.environ
    try:
        from db.postgres import SessionLocal
        _db = SessionLocal()
        app_settings.apply_saved_settings_to_env(_db)
        _db.close()
    except Exception as _e:
        warnings.warn(f"Settings load failed: {_e}")
    # Startup: запустить планировщик метрик
    try:
        from agents.metrics_scheduler import scheduler
        await scheduler.start_all()
    except Exception as _e:
        warnings.warn(f"Scheduler failed to start: {_e}")
    # Startup: запустить монитор автозапуска автотестов
    try:
        await autotest_runs.start_autorun_monitor()
    except Exception as _e:
        warnings.warn(f"Autotest autorun monitor failed to start: {_e}")
    # Startup: папка «MCP-серверы» в «Генераторах событий» — из каталога, один раз на версию каталога
    try:
        from agents import mcp_scripts
        mcp_scripts.seed()
    except Exception as _e:
        warnings.warn(f"MCP scripts seed failed: {_e}")
    from agents import stand_sync
    await stand_sync.start()
    await dashboard.start()
    ui_check.startup()
    yield
    # Shutdown: остановить все задачи
    await mcp_logs.stop_log_jobs()
    await stand_sync.stop()
    await dashboard.stop()
    await jira_edit.stop_jobs()
    await ui_check.stop_jobs()
    from agents import ether_login
    await ether_login.shutdown()
    try:
        from agents.metrics_scheduler import scheduler
        await scheduler.stop_all()
    except Exception:
        pass
    try:
        await autotest_runs.stop_autorun_monitor()
    except Exception:
        pass
    # Окна веб-коннекторов: сохранить сессии и закрыть браузеры.
    if WEB_CONNECTORS_ENABLED:
        try:
            from webconnect.browser import windows
            await windows.close_all()
        except Exception:
            pass


app = FastAPI(
    title="Shark API",
    description="AI-генератор тест-кейсов для Jira Zephyr Scale",
    version="3.1.0",
    lifespan=lifespan,
    # Отключаем автогенерацию документации на проде (опционально)
    # docs_url=None, redoc_url=None,
)


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    """Добавляет стандартные security-заголовки ко всем ответам."""
    async def dispatch(self, request: StarletteRequest, call_next):
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["X-XSS-Protection"] = "1; mode=block"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Permissions-Policy"] = "geolocation=(), microphone=(), camera=()"
        return response


class AuthMiddleware(BaseHTTPMiddleware):
    """Проверяет Bearer-токен на всех /api/ путях, кроме публичных."""

    _PUBLIC = frozenset({"/api/auth/login", "/api/auth/me", "/healthz"})

    async def dispatch(self, request: StarletteRequest, call_next):
        path = request.url.path
        if path in self._PUBLIC or not path.startswith("/api/"):
            return await call_next(request)
        if request.headers.get("upgrade", "").lower() == "websocket":
            return await call_next(request)
        from backend.api.auth import get_current_user
        user = get_current_user(request)
        if not user:
            from starlette.responses import JSONResponse
            return JSONResponse(status_code=401, content={"detail": "Не авторизован"})
        request.state.user = user
        return await call_next(request)


app.add_middleware(AuthMiddleware)
app.add_middleware(SecurityHeadersMiddleware)

# CORS — разрешаем только свой домен + localhost для разработки
app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "https://simpletest.pro",
        "https://www.simpletest.pro",
        "http://localhost:3000",
    ],
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allow_headers=["Content-Type", "Authorization", "X-Requested-With"],
)

# ─── Роутеры приложения ──────────────────────────────────────────────────────
app.include_router(auth.router)
app.include_router(system.router)
app.include_router(generation.router)
app.include_router(tm_gen.router)
app.include_router(ke_services.router)
app.include_router(bugs.router)
app.include_router(alerts.router)
app.include_router(kernel.router)
app.include_router(metrics_systems.router)
app.include_router(metrics_settings.router)
app.include_router(metrics_builder.router)
app.include_router(revisor.router)
app.include_router(autotests_gen.router)
app.include_router(autotest_runs.router)
app.include_router(app_settings.router)
app.include_router(jira_defects.router)
app.include_router(jira_views.router)
app.include_router(jira_tool.router)
if WEB_CONNECTORS_ENABLED:
    from backend.api import webconnect
    app.include_router(webconnect.router)
app.include_router(hub_tiles.router)
app.include_router(testdata.router)
app.include_router(jobs.router)
app.include_router(logs.router)
app.include_router(mcp_logs.router)
app.include_router(kafka_explorer.router)
app.include_router(model_bench.router)
app.include_router(zephyr.router)
app.include_router(confluence.router)
app.include_router(people.router)
app.include_router(backup.router)
app.include_router(xlsx_export.router)
app.include_router(stands.router)
app.include_router(dashboard.router)
app.include_router(jira_edit.router)
app.include_router(ether_connect.router)
app.include_router(datagen.router)
app.include_router(pixso.router)
app.include_router(requirements.router)
app.include_router(incident_gen.router)
app.include_router(incident_chat.router)
app.include_router(mpr_gen.router)
app.include_router(corp_auth.router)
app.include_router(aqa_tracking.router)
app.include_router(ui_check.router)

# Раздача Next.js static build (если собран)
_FRONTEND_OUT = _ROOT / "frontend" / "out"
if _FRONTEND_OUT.exists():
    app.mount("/", StaticFiles(directory=str(_FRONTEND_OUT), html=True), name="static")
