"""Мок стенда для шагов «Запрос к API» «Проверки UI» (`SHARK_MOCK=1`): хост `demo-api.shark.mock`.

Документ OpenAPI к нему — docs/examples/ui-check-demo-openapi.yaml. Есть и ошибка: /reports отвечает 500,
чтобы в демо было видно находку. Клиентский сертификат мок не проверяет (транспорт httpx подменён).
"""
from __future__ import annotations

from typing import Any

from backend.mock.common import Reply

HOST = "demo-api.shark.mock"
_CLIENTS = [
    {"id": 1, "name": "Иван Петров", "phone": "+79990000001", "status": "active"},
    {"id": 2, "name": "Мария Соколова", "phone": "+79990000002", "status": "active"},
    {"id": 3, "name": "Олег Смирнов", "phone": "+79990000003", "status": "blocked"},
]


def handle(method: str, path: str, q: dict, body: Any) -> Reply:
    p = path.rstrip("/")
    if not p.startswith("/api/v1"):
        return Reply(404, {"error": "not found"})
    p = p[len("/api/v1"):]
    if p == "/health" and method in ("GET", "HEAD"):
        return Reply(200, {"status": "UP", "version": "1.4.2"})
    if p == "/clients" and method == "GET":
        items = [c for c in _CLIENTS if not q.get("status") or c["status"] == q["status"]]
        return Reply(200, {"items": items, "total": len(items)})
    if p == "/clients" and method == "POST":
        if not isinstance(body, dict) or not body.get("name"):
            return Reply(400, {"error": "name is required"})
        return Reply(201, {"id": 4, "name": body["name"], "phone": body.get("phone", ""), "status": "active"})
    if p.startswith("/clients/") and method == "GET":
        cid = p.split("/")[2]
        c = next((c for c in _CLIENTS if str(c["id"]) == cid), None)
        return Reply(200, c) if c else Reply(404, {"error": f"client {cid} not found"})
    if p == "/search" and method == "GET":
        if not q.get("q"):
            return Reply(400, {"error": "query parameter q is required"})
        return Reply(200, {"items": [c for c in _CLIENTS if q["q"].lower() in c["name"].lower()]})
    if p == "/reports" and method == "GET":
        return Reply(500, {"error": "Internal error", "traceId": "demo-trace-api-1"})
    return Reply(404, {"error": "not found"})
