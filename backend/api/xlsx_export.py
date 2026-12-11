"""
Выгрузка таблицы в Excel (.xlsx): фронт присылает колонки и строки, бэкенд собирает файл (backend/xlsx_writer.py).

Эндпоинт:
  POST /api/export/xlsx  {filename, sheets: [{name, columns: [{title, width, group?}], rows: [[{v, link?, fill?, ink?, format?}]]}]} → .xlsx
                         (один лист можно и без sheets: {filename, sheet, columns, rows})
  POST /api/import/xlsx  multipart file=.xlsx → {sheets: [{name, rows: [[str]]}]} — чтение книги для импорта
                         списка Jira tool (backend/xlsx_reader.py, до 5000 строк на лист, до 10 МБ)
"""

from __future__ import annotations

import re
from urllib.parse import quote

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field

from backend.xlsx_reader import read_xlsx
from backend.xlsx_writer import build_xlsx, sheet_from_payload

router = APIRouter()

XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
MAX_COLUMNS = 512


class XlsxSheet(BaseModel):
    name: str = "Лист1"
    id: str = Field(default="", max_length=160)
    columns: list[dict] = Field(..., min_length=1, max_length=MAX_COLUMNS)
    rows: list[list[dict]] = Field(default_factory=list, max_length=20000)
    headerFill: str = "1F3864"
    headerInk: str = "FFFFFF"
    frozenCols: int = Field(default=0, ge=0, le=MAX_COLUMNS)
    sectionRows: list[int] = Field(default_factory=list, max_length=20000)


class XlsxBody(BaseModel):
    filename: str = "Shark.xlsx"
    sheets: list[XlsxSheet] = Field(default_factory=list, max_length=1000)
    # один лист — без sheets
    sheet: str = "Лист1"
    columns: list[dict] = Field(default_factory=list, max_length=MAX_COLUMNS)
    rows: list[list[dict]] = Field(default_factory=list, max_length=20000)


@router.post("/api/export/xlsx")
def export_xlsx(body: XlsxBody) -> Response:
    sheets = body.sheets or ([XlsxSheet(name=body.sheet, columns=body.columns, rows=body.rows)] if body.columns else [])
    if not sheets:
        raise HTTPException(422, "Нет колонок")
    data = build_xlsx([sheet_from_payload(s.name, s.columns, s.rows, s.headerFill, s.headerInk, s.frozenCols, s.sectionRows, s.id) for s in sheets])
    name = re.sub(r'[\\/:*?"<>|]+', "_", body.filename).strip() or "Shark.xlsx"
    if not name.lower().endswith(".xlsx"):
        name += ".xlsx"
    return Response(content=data, media_type=XLSX_TYPE,
                    headers={"Content-Disposition": f"attachment; filename=\"export.xlsx\"; filename*=UTF-8''{quote(name)}"})


MAX_IMPORT_BYTES = 10 * 1024 * 1024


@router.post("/api/import/xlsx")
async def import_xlsx(file: UploadFile = File(...)) -> dict:
    data = await file.read(MAX_IMPORT_BYTES + 1)
    if len(data) > MAX_IMPORT_BYTES:
        raise HTTPException(413, "Файл больше 10 МБ")
    try:
        sheets = read_xlsx(data)
    except (ValueError, KeyError) as e:
        raise HTTPException(422, str(e) or "Книга Excel не читается") from e
    except Exception as e:  # noqa: BLE001 — битый XML внутри книги
        raise HTTPException(422, f"Книга Excel не читается: {type(e).__name__}") from e
    if not any(s["rows"] for s in sheets):
        raise HTTPException(422, "В книге нет заполненных листов")
    return {"sheets": sheets}
