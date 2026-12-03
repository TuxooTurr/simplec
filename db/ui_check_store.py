"""Хранилище «Проверки UI»: сценарии с версиями и прогоны с артефактами. Только локально, в DATA_DIR (вне git).

DATA_DIR/ui_check/
  scenarios/<id>.json          текущая версия сценария
  scenarios/<id>.v<N>.json     прежние версии (правка = новая версия; прогон ссылается на версию)
  runs/index.json              сводка прогонов, новые сверху; ротация — UI_CHECK_KEEP_RUNS
  runs/<run_id>/               report.json verdict.md console.jsonl network.jsonl mcp-stderr.log shots/*.png

Формат — JSON, как у соседних хранилищ (autotest_runs_store, model_bench_store).
"""
from __future__ import annotations

import json
import os
import re
import shutil
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from agents.ui_check_scenario import ID_RE, Scenario, slug
from db.paths import DATA_DIR

_lock = threading.RLock()
RUN_ID_RE = re.compile(r"^[0-9a-f]{12}$")
_FILE_RE = re.compile(r"^(report\.json|verdict\.md|console\.jsonl|network\.jsonl|inspect\.png|shots/[\w.-]+\.png)$")


def root() -> Path:
    return DATA_DIR / "ui_check"


def _scen_dir() -> Path:
    d = root() / "scenarios"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _runs_dir() -> Path:
    d = root() / "runs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _write_json(path: Path, data) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    os.replace(tmp, path)


def _read_json(path: Path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return default


# ── Сценарии ─────────────────────────────────────────────────────────────────

def _check_id(sid: str) -> str:
    if not ID_RE.match(sid):
        raise KeyError(sid)
    return sid


def list_scenarios() -> list[dict]:
    out = []
    with _lock:
        for p in sorted(_scen_dir().glob("*.json")):
            if ".v" in p.stem:
                continue
            d = _read_json(p, None)
            if not isinstance(d, dict):
                continue
            out.append({k: d.get(k) for k in ("id", "version", "name", "folder", "description", "base_url", "updated_at", "author")}
                       | {"steps": len(d.get("steps") or []), "source": d.get("source") or {},
                          "todo": sum((s or {}).get("action") == "todo" for s in d.get("steps") or [])})
    out.sort(key=lambda x: ((x["folder"] or "").lower(), (x["name"] or "").lower()))
    return out


def get_scenario(sid: str, version: Optional[int] = None) -> Optional[Scenario]:
    _check_id(sid)
    with _lock:
        cur = _read_json(_scen_dir() / f"{sid}.json", None)
        if cur is None:
            return None
        if version and version != cur.get("version"):
            old = _read_json(_scen_dir() / f"{sid}.v{int(version)}.json", None)
            return Scenario.model_validate(old) if old else None
        return Scenario.model_validate(cur)


def versions(sid: str) -> list[dict]:
    _check_id(sid)
    out = []
    with _lock:
        for p in _scen_dir().glob(f"{sid}*.json"):
            if p.stem != sid and not re.fullmatch(rf"{re.escape(sid)}\.v\d+", p.stem):
                continue
            d = _read_json(p, {})
            out.append({"version": d.get("version"), "updated_at": d.get("updated_at"), "author": d.get("author"),
                        "steps": len(d.get("steps") or [])})
    return sorted(out, key=lambda x: -(x["version"] or 0))


def create_scenario(sc: Scenario, author: str) -> Scenario:
    with _lock:
        base = _check_id(sc.id) if sc.id else slug(sc.name)
        sid, n = base, 2
        while (_scen_dir() / f"{sid}.json").exists():
            sid, n = f"{base[:60]}-{n}", n + 1
        now = _now()
        saved = sc.model_copy(update={"id": sid, "version": 1, "author": author, "created_at": now, "updated_at": now})
        _write_json(_scen_dir() / f"{sid}.json", saved.model_dump())
        return saved


def update_scenario(sid: str, sc: Scenario, author: str) -> Scenario:
    """Правка = новая версия: текущая переезжает в <id>.v<N>.json, прогоны по старой версии остаются читаемыми."""
    _check_id(sid)
    with _lock:
        path = _scen_dir() / f"{sid}.json"
        cur = _read_json(path, None)
        if cur is None:
            raise KeyError(sid)
        old_v = int(cur.get("version") or 1)
        _write_json(_scen_dir() / f"{sid}.v{old_v}.json", cur)
        saved = sc.model_copy(update={"id": sid, "version": old_v + 1, "author": author,
                                      "created_at": cur.get("created_at") or _now(), "updated_at": _now()})
        _write_json(path, saved.model_dump())
        return saved


def delete_scenario(sid: str) -> bool:
    """Удаляет сценарий и его версии. Прогоны остаются (в них есть копия названия и вердикт)."""
    _check_id(sid)
    with _lock:
        found = False
        for p in _scen_dir().glob(f"{sid}*.json"):
            if p.stem == sid or re.fullmatch(rf"{re.escape(sid)}\.v\d+", p.stem):
                p.unlink(missing_ok=True)
                found = True
        return found


# ── Прогоны ──────────────────────────────────────────────────────────────────

def new_run_id() -> str:
    return uuid.uuid4().hex[:12]


def run_dir(run_id: str) -> Path:
    if not RUN_ID_RE.match(run_id):
        raise KeyError(run_id)
    return _runs_dir() / run_id


def _index() -> list[dict]:
    d = _read_json(_runs_dir() / "index.json", [])
    return d if isinstance(d, list) else []


def list_runs(limit: int = 200) -> list[dict]:
    with _lock:
        return _index()[:limit]


def get_run(run_id: str) -> Optional[dict]:
    with _lock:
        return next((r for r in _index() if r.get("run_id") == run_id), None)


def put_run(entry: dict, keep: int) -> list[str]:
    """Добавить/обновить запись прогона. Новая запись — сверху; сверх keep самые старые завершённые удаляются
    вместе с папками. Возвращает id удалённых."""
    with _lock:
        idx = _index()
        pos = next((i for i, r in enumerate(idx) if r.get("run_id") == entry["run_id"]), None)
        if pos is None:
            idx.insert(0, entry)
        else:
            idx[pos] = {**idx[pos], **entry}
        removed = []
        while len(idx) > keep:
            victim = next((r for r in reversed(idx) if r.get("status") not in ("queued", "running")), None)
            if not victim:
                break
            idx.remove(victim)
            removed.append(victim["run_id"])
            shutil.rmtree(_runs_dir() / victim["run_id"], ignore_errors=True)
        _write_json(_runs_dir() / "index.json", idx)
        return removed


def delete_run(run_id: str) -> bool:
    with _lock:
        idx = _index()
        keep = [r for r in idx if r.get("run_id") != run_id]
        if len(keep) == len(idx):
            return False
        _write_json(_runs_dir() / "index.json", keep)
        shutil.rmtree(run_dir(run_id), ignore_errors=True)
        return True


def mark_interrupted(live: set[str]) -> None:
    """Прогоны «running» без живой задачи (Shark перезапущен посреди прогона) — помечаем прерванными."""
    with _lock:
        idx = _index()
        changed = False
        for r in idx:
            if r.get("status") in ("queued", "running") and r.get("run_id") not in live:
                r.update(status="failed", verdict="BLOCKED", detail="Прогон прерван перезапуском Shark.")
                changed = True
        if changed:
            _write_json(_runs_dir() / "index.json", idx)


def report(run_id: str) -> Optional[dict]:
    return _read_json(run_dir(run_id) / "report.json", None)


def file_path(run_id: str, name: str) -> Optional[Path]:
    """Артефакт прогона по имени. Только белый список имён внутри папки прогона — локальные пути наружу не уходят."""
    if not _FILE_RE.match(name):
        return None
    base = run_dir(run_id).resolve()
    p = (base / name).resolve()
    if base not in p.parents or not p.is_file():
        return None
    return p
