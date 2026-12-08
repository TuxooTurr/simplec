"""
Справочник «КЭ — сервисы» генерации тестовой модели: что видит модель и что можно дописать.

Источники одним списком:
- файл правил agents/tm_rules/ke-services.md (в репозитории, только чтение);
- свои строки Shark — DATA_DIR/ke_services.json (db/ke_services_store), с тем же кодом КЭ заменяют строку файла;
- живая таблица Confluence SERVICE_MAP_URL (только чтение, в моке пусто) — по ней проставляются КЭ кейсов.
"""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from backend.api.auth import require_user
from db import ke_services_store
from db.ke_store import ke_key

router = APIRouter()


class KeRow(BaseModel):
    title: str = Field(..., max_length=300)
    services: list[str] = Field(default_factory=list, max_length=500)


def _view(confluence_md: str) -> dict:
    from agents import tm_pipeline as tm
    custom = ke_services_store.load()
    custom_keys = {ke_key(r["title"]) for r in custom}
    rows = [{**r, "source": "file", "replaced": ke_key(r["title"]) in custom_keys} for r in tm.ke_file_rows()]
    rows += [{**r, "source": "shark", "replaced": False} for r in custom]
    grouped: dict[str, list[str]] = {}
    for service, title in tm.service_index(confluence_md).items():
        grouped.setdefault(title, []).append(service)
    rows += [{"title": t, "services": sorted(s), "source": "confluence", "replaced": False}
             for t, s in sorted(grouped.items(), key=lambda x: x[0].lower())]
    return {"rows": rows, "confluence": bool(confluence_md)}


async def _confluence() -> str:
    from backend.api.tm_gen import _service_catalog
    try:
        return await asyncio.to_thread(_service_catalog)
    except Exception:  # Confluence недоступен — показываем файл и свои строки
        return ""


@router.get("/api/tm/ke-services")
async def list_ke(user=Depends(require_user)) -> dict:
    return _view(await _confluence())


@router.post("/api/tm/ke-services")
async def add_ke(body: KeRow, user=Depends(require_user)) -> dict:
    try:
        ke_services_store.upsert(body.title, body.services)
    except ValueError as e:
        raise HTTPException(422, str(e))
    return _view(await _confluence())


@router.delete("/api/tm/ke-services/{code}")
async def delete_ke(code: str, user=Depends(require_user)) -> dict:
    ke_services_store.remove(code)
    return _view(await _confluence())
