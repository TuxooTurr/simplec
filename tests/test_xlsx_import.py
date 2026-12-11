"""Чтение .xlsx без openpyxl: книга из нашего же генератора читается обратно (импорт списка Jira tool)."""
from fastapi.testclient import TestClient
from fastapi import FastAPI

from backend.api import xlsx_export
from backend.xlsx_reader import read_xlsx
from backend.xlsx_writer import build_xlsx, sheet_from_payload


def _book() -> bytes:
    columns = [{"title": "Ключ", "width": 12}, {"title": "Папка", "width": 12}, {"title": "Срок", "width": 12}, {"title": "Часы", "width": 8}]
    rows = [
        [{"v": "SBER911-1"}, {"v": "Android"}, {"v": 45658, "format": "date"}, {"v": 3}],
        [{"v": "SBER911-2"}, {"v": ""}, {"v": ""}, {"v": 2.5}],
    ]
    return build_xlsx([sheet_from_payload("Задачи", columns, rows)])


def test_чтение_книги_генератора():
    sheets = read_xlsx(_book())
    assert sheets[0]["name"] == "Задачи"
    rows = sheets[0]["rows"]
    assert rows[0] == ["Ключ", "Папка", "Срок", "Часы"]
    assert rows[1] == ["SBER911-1", "Android", "01.01.2025", "3"]
    assert rows[2] == ["SBER911-2", "", "", "2.5"]


def test_эндпоинт_импорта():
    app = FastAPI(); app.include_router(xlsx_export.router)
    client = TestClient(app)
    r = client.post("/api/import/xlsx", files={"file": ("a.xlsx", _book(), "application/octet-stream")})
    assert r.status_code == 200 and r.json()["sheets"][0]["rows"][1][0] == "SBER911-1"
    r = client.post("/api/import/xlsx", files={"file": ("a.xlsx", b"not a zip", "application/octet-stream")})
    assert r.status_code == 422 and "xlsx" in r.json()["detail"]
