"""«Проверка UI»: сценарии и прогоны в SberBrowser через локальный MCP sberbro-devtools.

  GET    /api/ui-check/health                    доступность раздела и причина; активный прогон
  GET    /api/ui-check/config                    фактические флаги запуска MCP (суперпользователь)
  GET    /api/ui-check/scenarios                 список сценариев
  POST   /api/ui-check/scenarios                 создать
  GET    /api/ui-check/scenarios/{id}[?version]  сценарий (текущая или прежняя версия)
  PUT    /api/ui-check/scenarios/{id}            правка = новая версия
  DELETE /api/ui-check/scenarios/{id}
  GET    /api/ui-check/scenarios/{id}/versions
  POST   /api/ui-check/scenarios/validate        что мешает сохранить / запустить
  POST   /api/ui-check/scenarios/preset          пресет «smoke URL» (не сохраняется)
  POST   /api/ui-check/drafts                    202 — черновик из Zephyr / требований / текста (фоновая задача)
  POST   /api/ui-check/openapi/inspect           что в документе OpenAPI: сервер, теги, число методов
  POST   /api/ui-check/openapi/drafts            202 — сценарии из OpenAPI (фоновая задача, прогресс и отмена)
  GET    /api/ui-check/connection                подключение: способ авторизации (суперпользователь, без паролей)
  PUT    /api/ui-check/connection                сохранить (пароли шифруются)
  DELETE /api/ui-check/connection                убрать — способ «браузер»
  POST   /api/ui-check/connection/test           прочитать сертификат с паролем и, если задан адрес, запросить его
  POST   /api/ui-check/inspect                   202 — снять элементы страницы (фоновая задача, браузер)
  GET    /api/ui-check/jobs/{id}                 состояние задачи черновика / снятия элементов
  DELETE /api/ui-check/jobs/{id}                 отменить
  GET    /api/ui-check/jobs/{id}/screenshot      скриншот снятой страницы
  POST   /api/ui-check/runs                      202 — прогон {scenario_id, version?} или {inline}
  GET    /api/ui-check/runs                      история прогонов
  GET    /api/ui-check/runs/{id}                 статус, прогресс, текущий шаг; отчёт — по завершении
  POST   /api/ui-check/runs/{id}/cancel          отменить: оставшиеся шаги и дочерние процессы гасятся, артефакты сохраняются
  DELETE /api/ui-check/runs/{id}
  GET    /api/ui-check/runs/{id}/files/{name}    артефакт (report.json, verdict.md, *.jsonl, shots/*.png)

Задачи живут в памяти процесса (бэкенд — один worker). Браузер DevTools один на машину (порт 9222), поэтому
одновременно идёт не больше одной браузерной задачи (прогон или снятие элементов) на весь сервер — 409 иначе.
Сценарий только из запросов к API/БД браузер не занимает и идёт без SberBrowser.
"""
from __future__ import annotations

import asyncio
import logging
import shutil
import threading
from contextlib import AsyncExitStack
from dataclasses import dataclass, field
from time import monotonic
from typing import Awaitable, Callable, Literal, Optional
from uuid import uuid4

import anyio
from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field, SecretStr

from agents import ui_check_author as author
from agents import ui_check_db as uidb
from agents import ui_check_mcp as mcp
from agents import ui_check_openapi as openapi
from agents.ui_check_http import CertError, HttpClient, HttpFailed, cert_info
from agents.ui_check_runner import Runner, inspect_page
from agents.ui_check_scenario import MAX_STEPS, Scenario, Source, Step, needs_browser, problems, smoke_preset, var_refs
from backend.api.auth import require_superuser, require_user
from db import ui_check_auth as ui_auth
from db import ui_check_store as store
from webconnect.secrets import SecretError

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/ui-check", tags=["UI check"])

MAX_DRAFT_JOBS = 4
JOB_TTL = 600
INSPECT_KEEP = 10


@dataclass
class Job:
    kind: Literal["run", "inspect", "draft", "record"]
    owner: str
    label: str
    started_at: float = field(default_factory=monotonic)
    finished_at: float | None = None
    status: str = "running"              # queued | running | done | error | cancelled | timeout
    progress: int = 0
    text: str = ""
    result: dict | None = None
    detail: str = ""
    run_id: str = ""
    task: asyncio.Task | None = None
    browser: bool = False                # занимает браузер DevTools (прогон с шагами в браузере, снятие элементов)
    stop: bool = False                   # запись действий: человек нажал «Остановить»


_jobs: dict[str, Job] = {}


def _login(user: dict) -> str:
    return str(user.get("login") or "")


def _browser_job() -> tuple[str, Job] | None:
    return next(((i, j) for i, j in _jobs.items() if j.browser and j.finished_at is None), None)


def _start(job: Job, work: Callable[[Job], Awaitable[dict]], *, on_done: Callable[[Job], None] | None = None) -> str:
    job_id = job.run_id or uuid4().hex
    _jobs[job_id] = job
    loop = asyncio.get_running_loop()

    async def runner() -> None:
        try:
            job.result = await work(job)
            if job.status == "running":
                job.status = "done"
        except asyncio.CancelledError:
            job.status = "cancelled"
            raise
        except mcp.UiCheckError as exc:
            job.status, job.detail = "error", str(exc)
        except HTTPException as exc:
            job.status, job.detail = "error", str(exc.detail)
        except Exception as exc:                       # noqa: BLE001 — показываем безопасный текст, детали в лог
            logger.warning("ui-check %s: %s", job.kind, exc, exc_info=True)
            job.status, job.detail = "error", "Задача завершилась с ошибкой. Подробности — в журнале бэкенда Shark."

    def finish(task: asyncio.Task) -> None:
        if task.cancelled():
            job.status = "cancelled"
        job.finished_at = monotonic()
        if on_done:
            try:
                on_done(job)
            except Exception:                          # noqa: BLE001
                logger.warning("ui-check: не удалось записать итог задачи", exc_info=True)
        if job.kind != "run":
            loop.call_later(JOB_TTL, _jobs.pop, job_id, None)

    job.task = loop.create_task(runner())
    job.task.add_done_callback(finish)
    return job_id


def startup() -> None:
    """Прогоны, оставшиеся «running» после перезапуска Shark, — прерванные."""
    try:
        store.mark_interrupted(set())
    except OSError:
        logger.warning("ui-check: индекс прогонов недоступен", exc_info=True)


async def stop_jobs() -> None:
    tasks = [j.task for j in _jobs.values() if j.task and not j.task.done()]
    for t in tasks:
        t.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    _jobs.clear()


# ── Health / config ──────────────────────────────────────────────────────────

@router.get("/health")
def health(_: dict = Depends(require_user)) -> dict:
    h = mcp.health()
    active = _browser_job()
    h["busy"] = ({"kind": active[1].kind, "label": active[1].label, "owner": active[1].owner,
                  "run_id": active[1].run_id or None} if active else None)
    h["auth"] = ui_auth.summary()
    return h


@router.get("/config", dependencies=[Depends(require_superuser)])
def config() -> dict:
    s = mcp.settings()
    return {"node": s.node, "entry": str(s.entry), "browser": s.browser, "mode": s.mode, "attach_url": s.attach_url,
            "args": s.args()[1:], "child_env": sorted(mcp.child_env(s)), "keep_runs": mcp.keep_runs(),
            "env": ["UI_CHECK_ENABLED", "UI_CHECK_MCP_ENTRY", "UI_CHECK_NODE", "UI_CHECK_BROWSER_PATH", "UI_CHECK_MODE",
                    "UI_CHECK_ATTACH_URL", "UI_CHECK_EXTRA_ARGS", "UI_CHECK_TIMEOUT", "UI_CHECK_CALL_TIMEOUT", "UI_CHECK_KEEP_RUNS"]}


# ── Сценарии ─────────────────────────────────────────────────────────────────

def _not_found() -> HTTPException:
    return HTTPException(404, "Сценарий не найден.")


@router.get("/scenarios")
def scenarios(_: dict = Depends(require_user)) -> list[dict]:
    return store.list_scenarios()


@router.post("/scenarios/validate")
def validate(sc: Scenario, _: dict = Depends(require_user)) -> dict:
    return {"save": problems(sc, for_run=False), "run": problems(sc, for_run=True)}


class PresetBody(BaseModel):
    url: str = Field(min_length=1, max_length=2000)
    name: str = Field(default="", max_length=200)


@router.post("/scenarios/preset")
def preset(body: PresetBody, _: dict = Depends(require_user)) -> dict:
    sc = smoke_preset(body.url.strip(), body.name.strip())
    errs = problems(sc, for_run=True)
    if errs:
        raise HTTPException(400, errs[0])
    return sc.model_dump()


@router.post("/scenarios")
def create(sc: Scenario, user: dict = Depends(require_user)) -> dict:
    errs = problems(sc, for_run=False)
    if errs:
        raise HTTPException(400, " ".join(errs))
    return store.create_scenario(sc, _login(user)).model_dump()


@router.get("/scenarios/{sid}")
def scenario(sid: str, version: Optional[int] = Query(None, ge=1), _: dict = Depends(require_user)) -> dict:
    try:
        sc = store.get_scenario(sid, version)
    except KeyError:
        raise _not_found()
    if not sc:
        raise _not_found()
    return sc.model_dump()


@router.put("/scenarios/{sid}")
def update(sid: str, sc: Scenario, user: dict = Depends(require_user)) -> dict:
    errs = problems(sc, for_run=False)
    if errs:
        raise HTTPException(400, " ".join(errs))
    try:
        return store.update_scenario(sid, sc, _login(user)).model_dump()
    except KeyError:
        raise _not_found()


@router.delete("/scenarios/{sid}")
def delete(sid: str, _: dict = Depends(require_user)) -> dict:
    try:
        if not store.delete_scenario(sid):
            raise _not_found()
    except KeyError:
        raise _not_found()
    return {"ok": True}


@router.get("/scenarios/{sid}/versions")
def scenario_versions(sid: str, _: dict = Depends(require_user)) -> list[dict]:
    try:
        return store.versions(sid)
    except KeyError:
        raise _not_found()


# ── Черновики (Zephyr / требования / текст) ──────────────────────────────────

class DraftBody(BaseModel):
    source: Literal["zephyr", "requirement", "text"]
    ref: str = Field(default="", max_length=200)          # ключ кейса Zephyr или id документа требований
    project: str = Field(default="", max_length=40)
    text: str = Field(default="", max_length=60000)
    base_url: str = Field(default="", max_length=2000)
    hints: str = Field(default="", max_length=4000)
    provider: str = Field(default="gigachat", max_length=100)
    use_ai: bool = True
    elements: list[dict] = Field(default_factory=list, max_length=600)


def _zephyr_case(key: str, project: str) -> dict:
    from backend.api import zephyr
    from db.postgres import SessionLocal
    db = SessionLocal()
    try:
        return zephyr.case(key, project, db)
    finally:
        db.close()


def _requirement(req_id: str) -> dict:
    from db.requirements_store import RequirementsStore
    item = RequirementsStore.get_requirement(req_id)
    if not item:
        raise HTTPException(404, "Документ требований не найден.")
    return item


@router.post("/drafts", status_code=202)
async def start_draft(body: DraftBody, user: dict = Depends(require_user)) -> dict:
    if body.source != "text" and not body.ref.strip():
        raise HTTPException(400, "Укажите ключ кейса Zephyr или документ требований.")
    if body.source == "text" and not body.text.strip():
        raise HTTPException(400, "Опишите проверку текстом.")
    if sum(j.kind == "draft" and j.finished_at is None for j in _jobs.values()) >= MAX_DRAFT_JOBS:
        raise HTTPException(429, "Сейчас составляется несколько черновиков. Повторите чуть позже.")
    elements = [{"role": str(e.get("role", ""))[:40], "name": str(e.get("name", ""))[:200]} for e in body.elements]

    async def work(job: Job) -> dict:
        ref = body.ref.strip()
        if body.source == "zephyr":
            job.text = f"Читаю кейс {ref} из Zephyr"
            case = await asyncio.to_thread(_zephyr_case, ref, body.project.strip())
            if not body.use_ai:
                return {"scenario": author.skeleton(case, base_url=body.base_url).model_dump(),
                        "warnings": ["Черновик без ИИ: каждый шаг кейса — заготовка, выберите действие и элемент."]}
            material, title = author.zephyr_material(case), f"{case.get('key', '')} {case.get('name', '')}".strip()
            source = Source(kind="zephyr", ref=str(case.get("key") or ref), title=str(case.get("name", ""))[:500])
        elif body.source == "requirement":
            item = _requirement(ref)
            material, title = author.requirement_material(item), str(item.get("name", ""))
            source = Source(kind="requirement", ref=ref, title=title[:500])
        else:
            material, title = body.text, "Сценарий по описанию"
            source = Source(kind="manual", title="по описанию")
        job.text = "Модель составляет шаги"
        job.progress = 40
        try:
            return await asyncio.to_thread(author.draft, body.source, material, provider=body.provider, source=source,
                                           base_url=body.base_url.strip(), hints=body.hints, elements=elements,
                                           fallback_name=title or "Новый сценарий")
        except ValueError as exc:
            raise mcp.UiCheckError(f"{exc} Повторите или составьте шаги вручную.") from exc
        except Exception as exc:                       # ошибки провайдера LLM — человеческим текстом
            from agents.llm_client import LLMClient
            _, friendly = LLMClient.classify_error(exc)
            raise mcp.UiCheckError(f"Модель не ответила: {friendly}") from exc

    label = {"zephyr": f"Черновик из {body.ref}", "requirement": "Черновик из требований", "text": "Черновик по описанию"}[body.source]
    return {"id": _start(Job("draft", _login(user), label), work)}


# ── Снять элементы страницы ──────────────────────────────────────────────────

class InspectBody(BaseModel):
    url: str = Field(min_length=1, max_length=2000)


def _busy_error() -> HTTPException:
    active = _browser_job()
    who = f" (запустил {active[1].owner})" if active and active[1].owner else ""
    what = active[1].label if active else "другая задача"
    return HTTPException(409, f"Браузер DevTools занят: «{what}»{who}. Дождитесь окончания или отмените её.")


def _inspect_dir(job_id: str):
    base = store.root() / "inspect"
    base.mkdir(parents=True, exist_ok=True)
    old = sorted((p for p in base.iterdir() if p.is_dir()), key=lambda p: p.stat().st_mtime)
    for p in old[:-INSPECT_KEEP]:
        shutil.rmtree(p, ignore_errors=True)
    return base / job_id


@router.post("/inspect", status_code=202)
async def start_inspect(body: InspectBody, user: dict = Depends(require_user)) -> dict:
    url = body.url.strip()
    if not url.startswith(("http://", "https://")):
        raise HTTPException(400, "Нужен полный http(s)-адрес страницы.")
    if not mcp.health()["enabled"]:
        raise HTTPException(503, mcp.health()["reason"])
    if _browser_job():
        raise _busy_error()
    job_id = uuid4().hex

    async def work(job: Job) -> dict:
        job.text = "Открываю страницу"
        with anyio.fail_after(mcp.call_timeout() * 3):
            async with mcp.open_browser(_inspect_dir(job_id)) as s:
                return await inspect_page(s, url, _inspect_dir(job_id))

    job = Job("inspect", _login(user), f"Снять элементы {url}", run_id=job_id, browser=True)
    _start(job, work)
    return {"id": job_id}


class RecordBody(BaseModel):
    url: str = Field(..., min_length=8, max_length=2000)


RECORD_MAX_S = 30 * 60


@router.post("/record", status_code=202)
async def start_record(body: RecordBody, user: dict = Depends(require_user)) -> dict:
    """Запись действий: видимый браузер на адресе стенда; шаги копятся в result.steps, пока не нажата «Остановить»."""
    from agents.ui_check_recorder import record
    url = body.url.strip()
    if not url.startswith(("http://", "https://")):
        raise HTTPException(400, "Нужен полный http(s)-адрес страницы.")
    if not mcp.health()["enabled"]:
        raise HTTPException(503, mcp.health()["reason"])
    if _browser_job():
        raise _busy_error()
    job_id = uuid4().hex

    def on_steps(steps: list[dict], href: str) -> None:
        job.result = {"steps": steps, "url": href}
        job.text = f"Записано шагов: {len(steps)}"

    async def work(job: Job) -> dict:
        job.text = "Открываю браузер"
        async with mcp.open_browser(_inspect_dir(job_id), visible=True) as s:
            steps = await record(s, url, on_steps, lambda: job.stop, RECORD_MAX_S)
        return {"steps": steps, "url": (job.result or {}).get("url", url)}

    job = Job("record", _login(user), f"Запись действий {url}", run_id=job_id, browser=True)
    _start(job, work)
    return {"id": job_id}


@router.post("/record/{job_id}/stop")
def stop_record(job_id: str, user: dict = Depends(require_user)) -> dict:
    job = _job(job_id, user)
    if job.kind != "record":
        raise HTTPException(400, "Это не запись действий.")
    job.stop = True
    return {"ok": True}


def _job(job_id: str, user: dict) -> Job:
    job = _jobs.get(job_id)
    if not job or job.kind == "run" or (job.owner != _login(user) and user.get("role") != "superuser"):
        raise HTTPException(404, "Задача не найдена. Запустите её снова.")
    return job


@router.get("/jobs/{job_id}")
def get_job(job_id: str, response: Response, user: dict = Depends(require_user)) -> dict:
    job = _job(job_id, user)
    response.headers["Cache-Control"] = "no-store"
    out = {"kind": job.kind, "status": job.status, "progress": job.progress, "text": job.text,
           "seconds": int((job.finished_at or monotonic()) - job.started_at)}
    if job.status == "done" or (job.kind == "record" and job.result):
        out["result"] = job.result       # запись действий отдаёт шаги и во время записи
    elif job.detail:
        out["detail"] = job.detail
    return out


@router.delete("/jobs/{job_id}")
def cancel_job(job_id: str, user: dict = Depends(require_user)) -> dict:
    job = _job(job_id, user)
    if job.task and not job.task.done():
        job.task.cancel()
    return {"ok": True}


@router.get("/jobs/{job_id}/screenshot")
def job_screenshot(job_id: str, user: dict = Depends(require_user)) -> FileResponse:
    job = _job(job_id, user)
    shot = (job.result or {}).get("screenshot")
    path = store.root() / "inspect" / job_id / "inspect.png"
    if job.kind != "inspect" or not shot or not path.is_file():
        raise HTTPException(404, "Скриншота нет.")
    return FileResponse(path, media_type="image/png", headers={"Cache-Control": "no-store"})


# ── Сценарии из OpenAPI ──────────────────────────────────────────────────────

MAX_SPEC_CHARS = openapi.MAX_SPEC_BYTES


class SpecBody(BaseModel):
    spec: str = Field(min_length=2, max_length=MAX_SPEC_CHARS)


class OpenApiDraftBody(SpecBody):
    base_url: str = Field(default="", max_length=2000)
    name: str = Field(default="", max_length=200)
    tags: list[str] = Field(default_factory=list, max_length=500)
    include_unsafe: bool = False
    negative: bool = False
    split_by_tag: bool = False
    prepend: list[Step] = Field(default_factory=list, max_length=5)   # «Запрос к БД» из «Тестовых данных» первым шагом


def _parse_spec(text: str) -> dict:
    try:
        return openapi.load(text)
    except openapi.SpecError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/openapi/inspect")
async def openapi_inspect(body: SpecBody, _: dict = Depends(require_user)) -> dict:
    spec = await asyncio.to_thread(_parse_spec, body.spec)
    return openapi.summary(spec)


@router.post("/openapi/drafts", status_code=202)
async def openapi_draft(body: OpenApiDraftBody, user: dict = Depends(require_user)) -> dict:
    """Фоновая задача: разбор документа → шаги по методам. Один сценарий — черновик в редактор;
    несколько (по тегам или больше 200 шагов) — сохраняются сразу, чтобы результат не потерялся при закрытой форме."""
    if sum(j.kind == "draft" and j.finished_at is None for j in _jobs.values()) >= MAX_DRAFT_JOBS:
        raise HTTPException(429, "Сейчас составляется несколько черновиков. Повторите чуть позже.")
    if body.base_url.strip() and not body.base_url.strip().startswith(("http://", "https://")):
        raise HTTPException(400, "Базовый адрес — полный http(s)-адрес стенда.")
    stop = threading.Event()
    owner = _login(user)

    async def work(job: Job) -> dict:
        job.text = "Читаю документ OpenAPI"
        spec = await asyncio.to_thread(_parse_spec, body.spec)

        def progress(i: int, total: int) -> None:
            job.progress, job.text = 10 + int(80 * i / max(total, 1)), f"Метод {i} из {total}"

        try:
            out = await asyncio.to_thread(openapi.build, spec, base_url=body.base_url, tags=body.tags,
                                          include_unsafe=body.include_unsafe, negative=body.negative,
                                          split_by_tag=body.split_by_tag, name=body.name, progress=progress, stop=stop)
        except asyncio.CancelledError:
            stop.set()
            raise
        except openapi.SpecError as exc:
            raise mcp.UiCheckError(str(exc)) from exc
        scenarios = [Scenario.model_validate(x) for x in out["scenarios"]]
        for sc in scenarios:
            sc.steps = [*body.prepend, *sc.steps][:MAX_STEPS]
        if len(scenarios) == 1:
            return {"scenario": scenarios[0].model_dump(), "warnings": out["warnings"]}
        job.text, job.progress = "Сохраняю сценарии", 95
        saved = [store.create_scenario(sc, owner) for sc in scenarios]
        return {"saved": [{"id": s.id, "name": s.name, "steps": len(s.steps)} for s in saved],
                "folder": saved[0].folder if saved else "", "warnings": out["warnings"]}

    return {"id": _start(Job("draft", owner, "Сценарии из OpenAPI"), work)}


# ── Подключение: способ авторизации ──────────────────────────────────────────

class ConnectionBody(BaseModel):
    method: Literal["browser", "cert_password"] = "browser"
    cert_path: str = Field(default="", max_length=1000)
    key_path: str = Field(default="", max_length=1000)
    ca_path: str = Field(default="", max_length=1000)
    cert_password: Optional[SecretStr] = Field(default=None, max_length=4096)   # None — не менять, "" — убрать
    login: str = Field(default="", max_length=200)
    password: Optional[SecretStr] = Field(default=None, max_length=4096)
    basic_auth: bool = False


def _secret(v: Optional[SecretStr]) -> Optional[str]:
    return None if v is None else v.get_secret_value()


@router.get("/connection", dependencies=[Depends(require_superuser)])
def connection() -> dict:
    return ui_auth.public() | {"demo": mcp.MOCK}


@router.put("/connection")
def save_connection(body: ConnectionBody, user: dict = Depends(require_superuser)) -> dict:
    if body.method == "cert_password" and not body.cert_path.strip():
        raise HTTPException(422, "Укажите файл клиентского сертификата (.p12/.pfx или .pem).")
    try:
        saved = ui_auth.save(method=body.method, cert_path=body.cert_path, key_path=body.key_path, ca_path=body.ca_path,
                             login=body.login, basic_auth=body.basic_auth, cert_password=_secret(body.cert_password),
                             password=_secret(body.password), by=_login(user))
    except (OSError, SecretError, ValueError) as exc:
        raise HTTPException(503, "Не удалось зашифровать и сохранить подключение на сервере Shark.") from exc
    return saved | {"demo": mcp.MOCK}


@router.delete("/connection", dependencies=[Depends(require_superuser)])
def clear_connection() -> dict:
    try:
        ui_auth.clear()
    except OSError as exc:
        raise HTTPException(503, "Не удалось удалить подключение.") from exc
    return ui_auth.public() | {"demo": mcp.MOCK}


class ConnectionTestBody(BaseModel):
    url: str = Field(default="", max_length=2000)


@router.post("/connection/test", dependencies=[Depends(require_superuser)])
async def test_connection(body: ConnectionTestBody) -> dict:
    """Сохранённое подключение: сертификат читается с паролем (владелец, срок), затем — GET по адресу, если задан."""
    try:
        cfg = ui_auth.resolve()
    except SecretError as exc:
        return {"ok": False, "message": str(exc)}
    lines, cert = [], None
    if cfg.method == "browser":
        lines.append("Способ «браузер»: сертификат и вход берутся из SberBrowser — проверяются прогоном.")
    else:
        try:
            cert = await asyncio.to_thread(cert_info, cfg)
        except CertError as exc:
            return {"ok": False, "message": str(exc)}
        lines.append(f"Сертификат прочитан: {cert['subject']}, действует до {cert['valid_to']}.")
        if cert["expired"]:
            return {"ok": False, "message": f"Сертификат истёк {cert['valid_to']}.", "cert": cert}
    url = body.url.strip()
    status = None
    if url:
        if not url.startswith(("http://", "https://")):
            return {"ok": False, "message": "Адрес проверки — полный http(s)-адрес.", "cert": cert}
        try:
            async with HttpClient(cfg, store.root() / ".tls", timeout=float(mcp.call_timeout())) as client:
                r = await client.request("GET", url, headers={}, body="", use_auth=True)
        except CertError as exc:
            return {"ok": False, "message": str(exc), "cert": cert}
        except HttpFailed as exc:
            return {"ok": False, "message": f"{url}: {exc}", "cert": cert}
        status = r.status
        lines.append(f"GET {url} → {r.status} за {r.ms} мс." + (" Сервер не принял учётные данные." if r.status in (401, 403) else ""))
        if r.status in (401, 403, 495, 496):
            return {"ok": False, "message": " ".join(lines), "cert": cert, "status": status}
    return {"ok": True, "message": " ".join(lines), "cert": cert, "status": status}


def _run_auth(sc: Scenario):
    """Подключение для прогона: расшифровка и HttpClient, если в сценарии есть запросы к API или {{auth.*}}."""
    uses_api = any(st.action == "api" for st in sc.steps)
    uses_vars = any(r.startswith("auth.") for st in sc.steps for r in var_refs(st.url, st.value, st.text, st.body, st.sql,
                                                                              *st.headers.values()))
    if not uses_api and not uses_vars:
        return ui_auth.AuthConfig(), None
    try:
        cfg = ui_auth.resolve()
    except SecretError as exc:
        raise HTTPException(409, f"Подключение «Проверки UI»: {exc}") from exc
    if uses_vars and not cfg.login:
        raise HTTPException(400, "В шагах есть {{auth.login}}/{{auth.password}}, а логин в подключении «Проверки UI» не задан.")
    if not uses_api:
        return cfg, None
    try:
        return cfg, HttpClient(cfg, store.root() / ".tls", timeout=float(mcp.call_timeout()))
    except CertError as exc:
        raise HTTPException(400, f"Подключение «Проверки UI»: {exc}") from exc


# ── Прогоны ──────────────────────────────────────────────────────────────────

class RunBody(BaseModel):
    scenario_id: str = Field(default="", max_length=64)
    version: Optional[int] = Field(default=None, ge=1)
    inline: Optional[Scenario] = None


def _index_entry(run_id: str, sc: Scenario, owner: str, inline: bool) -> dict:
    return {"run_id": run_id, "scenario_id": sc.id, "scenario_version": sc.version if sc.id else None,
            "scenario_name": sc.name, "inline": inline, "owner": owner, "started_at": "", "duration_s": None,
            "status": "running", "verdict": "", "counts": {}, "url": "", "detail": ""}


@router.post("/runs", status_code=202)
async def start_run(body: RunBody, user: dict = Depends(require_user)) -> dict:
    if body.inline is not None:
        sc = body.inline
    elif body.scenario_id:
        try:
            sc = store.get_scenario(body.scenario_id, body.version)
        except KeyError:
            raise _not_found()
        if not sc:
            raise _not_found()
    else:
        raise HTTPException(400, "Укажите сценарий.")
    errs = problems(sc, for_run=True)
    if errs:
        raise HTTPException(400, " ".join(errs))
    browser = needs_browser(sc)
    if browser:
        h = mcp.health()
        if not h["enabled"]:
            raise HTTPException(503, h["reason"])
        if _browser_job():
            raise _busy_error()
    auth_cfg, http = _run_auth(sc)

    run_id = store.new_run_id()
    owner = _login(user)
    rdir = store.run_dir(run_id)
    rdir.mkdir(parents=True, exist_ok=True)
    entry = _index_entry(run_id, sc, owner, body.inline is not None)
    from datetime import datetime, timezone
    entry["started_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    store.put_run(entry, mcp.keep_runs())
    # Сессия появится после запуска MCP; отчёт пишется и при сбое запуска.
    runner = Runner(sc, None, rdir, http=http, db_exec=uidb.execute, auth=auth_cfg)

    def progress(p: int, text: str) -> None:
        job.progress, job.text = max(job.progress, min(p, 99)), text

    runner.progress = progress

    async def work(job: Job) -> dict:
        limit = mcp.run_timeout()
        try:
            with anyio.fail_after(limit):
                async with AsyncExitStack() as stack:
                    if http is not None:
                        await stack.enter_async_context(http)
                    if not browser:
                        return await runner.run()
                    runner.s = await stack.enter_async_context(mcp.open_browser(rdir))
                    return await runner.run()
        except TimeoutError:
            return runner.finish(blocked_reason=f"Прогон превысил общий лимит {limit} с (UI_CHECK_TIMEOUT).")
        except mcp.BrowserUnavailable as exc:
            return runner.finish(blocked_reason=str(exc))
        except asyncio.CancelledError:
            runner.finish(cancelled=True)
            raise

    def on_done(job: Job) -> None:
        rep = job.result or store.report(run_id) or {}
        status = {"done": "done", "cancelled": "cancelled"}.get(job.status, "failed")
        store.put_run({"run_id": run_id, "status": status, "verdict": rep.get("status", "BLOCKED" if status != "done" else ""),
                       "verdict_line": rep.get("verdict", ""), "counts": rep.get("counts", {}), "url": rep.get("url", ""),
                       "duration_s": rep.get("duration_s"), "detail": job.detail or rep.get("blocked_reason", ""),
                       "problems": len(rep.get("problems") or [])}, mcp.keep_runs())
        _jobs.pop(run_id, None)

    job = Job("run", owner, f"Прогон «{sc.name}»", run_id=run_id, text="В очереди", browser=browser)
    _start(job, work, on_done=on_done)
    return {"run_id": run_id}


@router.get("/runs")
def runs(_: dict = Depends(require_user)) -> list[dict]:
    out = store.list_runs()
    for r in out:
        live = _jobs.get(r.get("run_id", ""))
        if live and live.finished_at is None:
            r.update(progress=live.progress, text=live.text)
    return out


@router.get("/runs/{run_id}")
def run(run_id: str, response: Response, _: dict = Depends(require_user)) -> dict:
    response.headers["Cache-Control"] = "no-store"
    try:
        entry = store.get_run(run_id)
    except KeyError:
        entry = None
    if not entry:
        raise HTTPException(404, "Прогон не найден.")
    live = _jobs.get(run_id)
    out = dict(entry)
    if live and live.finished_at is None:
        out.update(status="running", progress=live.progress, text=live.text,
                   seconds=int(monotonic() - live.started_at))
    else:
        out["report"] = store.report(run_id)
    return out


@router.post("/runs/{run_id}/cancel")
def cancel_run(run_id: str, user: dict = Depends(require_user)) -> dict:
    live = _jobs.get(run_id)
    if not live or live.kind != "run":
        raise HTTPException(404, "Прогон уже завершён.")
    if live.owner != _login(user) and user.get("role") != "superuser":
        raise HTTPException(403, "Отменить прогон может тот, кто его запустил, или администратор.")
    if live.task and not live.task.done():
        live.text = "Отмена…"
        live.task.cancel()
    return {"ok": True}


@router.delete("/runs/{run_id}")
def delete_run(run_id: str, user: dict = Depends(require_user)) -> dict:
    if run_id in _jobs:
        raise HTTPException(409, "Прогон ещё идёт — сначала отмените его.")
    try:
        entry = store.get_run(run_id)
        if not entry:
            raise HTTPException(404, "Прогон не найден.")
        if entry.get("owner") and entry["owner"] != _login(user) and user.get("role") != "superuser":
            raise HTTPException(403, "Удалить прогон может тот, кто его запустил, или администратор.")
        store.delete_run(run_id)
    except KeyError:
        raise HTTPException(404, "Прогон не найден.")
    return {"ok": True}


@router.get("/runs/{run_id}/files/{name:path}")
def run_file(run_id: str, name: str, _: dict = Depends(require_user)) -> FileResponse:
    try:
        path = store.file_path(run_id, name)
    except KeyError:
        path = None
    if not path:
        raise HTTPException(404, "Файл не найден.")
    media = {"png": "image/png", "json": "application/json", "md": "text/markdown; charset=utf-8",
             "jsonl": "application/x-ndjson"}.get(path.suffix.lstrip("."), "application/octet-stream")
    return FileResponse(path, media_type=media, headers={"Cache-Control": "no-store"})

