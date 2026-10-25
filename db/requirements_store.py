"""
Хранилище требований — простой локальный список (без ChromaDB/эмбеддингов).

Раньше "эталоны" держали требования только в связке с готовым результатом
(требование → тест-кейс/автотест/дефект) в векторном хранилище — чтобы
подставить требование как контекст в другом месте (например, при регистрации
дефекта), надо было тянуть чужой пример целиком через RAG. Здесь — отдельная,
самостоятельная библиотека требований: имя, фича, текст. Ничего не эмбеддится,
поиск похожести не нужен — пользователь сам выбирает нужное требование из
списка (с фильтром по фиче) или вводит текст свободно.

Файл: data/requirements.json — локально на той машине/сервере, где запущен
бэкенд (не в облаке, без внешних зависимостей вроде huggingface.co).

Дерево папок (блок → раздел → фича) — список путей «/Блок/Раздел/Фича» в
data/requirement_folders.json. Пока его нет, отдаётся стартовое дерево из
db/requirement_folders_default.json (в git — появляется сразу после клона);
рабочая копия создаётся при первой правке. У требования путь — в поле folder.
"""

import json
import logging
import os
import shutil
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

logger = logging.getLogger(__name__)

_ROOT = Path(__file__).resolve().parent.parent
_FILE = _ROOT / "data" / "requirements.json"
_FOLDERS_FILE = _ROOT / "data" / "requirement_folders.json"
_FOLDERS_DEFAULT = Path(__file__).resolve().parent / "requirement_folders_default.json"
_MAX_ITEMS = 500


def norm_path(path: str) -> str:
    """«A / B/» → «/A/B»: пустые и пробельные части отбрасываются; "" — корень."""
    parts = [p.strip() for p in (path or "").split("/") if p.strip()]
    return "/" + "/".join(parts) if parts else ""


def _inside(path: str, root: str) -> bool:
    return path == root or path.startswith(root + "/")


def _with_ancestors(paths: list[str]) -> set[str]:
    out: set[str] = set()
    for p in paths:
        parts = p.strip("/").split("/")
        out.update("/" + "/".join(parts[:i]) for i in range(1, len(parts) + 1))
    return out


class RequirementsStore:

    @staticmethod
    def _load() -> list[dict]:
        if not _FILE.exists():
            return []
        try:
            with open(_FILE, encoding="utf-8") as f:
                return json.load(f)
        except json.JSONDecodeError:
            backup = _FILE.with_suffix(f".json.corrupted-{int(datetime.now().timestamp())}")
            try:
                shutil.move(str(_FILE), str(backup))
                logger.warning("requirements.json битый, перемещён в %s", backup)
            except OSError:
                logger.warning("requirements.json битый и не удалось сохранить копию")
            return []

    @staticmethod
    def _save(items: list[dict]) -> None:
        _FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = _FILE.with_suffix(".json.tmp")
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(items, f, ensure_ascii=False, indent=2)
        os.replace(tmp_path, _FILE)

    @classmethod
    def list_requirements(cls, feature: str = "") -> list[dict]:
        items = cls._load()
        if feature:
            f = feature.strip().lower()
            items = [i for i in items if f in str(i.get("feature", "")).lower()]
        return sorted(items, key=lambda i: i.get("created_at", ""), reverse=True)

    @classmethod
    def get_requirement(cls, req_id: str) -> Optional[dict]:
        for i in cls._load():
            if i.get("id") == req_id:
                return i
        return None

    @classmethod
    def add_requirement(cls, name: str, feature: str, text: str,
                         qa_doc: str = "", qa_doc_truncated: bool = False, folder: str = "") -> dict:
        now = datetime.now(timezone.utc).isoformat()
        item = {
            "id": uuid.uuid4().hex[:12],
            "name": name.strip(),
            "feature": feature.strip(),
            "folder": norm_path(folder),
            "text": text,
            # Переработанный документ (Layer 1 QA-документации) — либо генерируется
            # отдельно по требованию (POST /api/requirements/{id}/generate-doc), либо
            # приходит уже готовым (например, из "Ручного тестирования" — там QA-doc
            # уже посчитан генерацией кейсов, повторный вызов LLM не нужен). Хранится
            # вместе с исходником в этой же записи: исходник и результат всегда рядом.
            "qa_doc": qa_doc,
            "qa_doc_truncated": qa_doc_truncated,
            "created_at": now,
            "updated_at": now,
        }
        items = cls._load()
        items.insert(0, item)
        items = items[:_MAX_ITEMS]
        cls._save(items)
        return item

    @classmethod
    def update_requirement(cls, req_id: str, **fields) -> Optional[dict]:
        items = cls._load()
        for i in items:
            if i.get("id") == req_id:
                i.update(fields)
                i["updated_at"] = datetime.now(timezone.utc).isoformat()
                cls._save(items)
                return i
        return None

    @classmethod
    def delete_requirement(cls, req_id: str) -> bool:
        items = cls._load()
        before = len(items)
        items = [i for i in items if i.get("id") != req_id]
        if len(items) == before:
            return False
        cls._save(items)
        return True

    # ── Дерево папок ──────────────────────────────────────────────────────────

    @staticmethod
    def _load_folders() -> list[str]:
        src = _FOLDERS_FILE if _FOLDERS_FILE.exists() else _FOLDERS_DEFAULT
        try:
            with open(src, encoding="utf-8") as f:
                return json.load(f)
        except (OSError, json.JSONDecodeError):
            if src == _FOLDERS_FILE:
                backup = _FOLDERS_FILE.with_suffix(f".json.corrupted-{int(datetime.now().timestamp())}")
                try:
                    shutil.move(str(_FOLDERS_FILE), str(backup))
                    logger.warning("requirement_folders.json битый, перемещён в %s", backup)
                except OSError:
                    logger.warning("requirement_folders.json битый и не удалось сохранить копию")
            return []

    @staticmethod
    def _save_folders(paths: set[str]) -> None:
        _FOLDERS_FILE.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = _FOLDERS_FILE.with_suffix(".json.tmp")
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(sorted(paths), f, ensure_ascii=False, indent=2)
        os.replace(tmp_path, _FOLDERS_FILE)

    @classmethod
    def list_folders(cls) -> list[str]:
        return cls._load_folders()

    @classmethod
    def create_folder(cls, path: str) -> str:
        """Новая папка; недостающие родители создаются вместе с ней."""
        path = norm_path(path)
        if not path:
            raise ValueError("Пустое имя папки")
        cls._save_folders(_with_ancestors([*cls._load_folders(), path]))
        return path

    @classmethod
    def move_folder(cls, source: str, target: str) -> str:
        """Папку со всем содержимым — по новому пути (переименование — тот же родитель, другое имя).
        Требования внутри переезжают вместе с ней."""
        source, target = norm_path(source), norm_path(target)
        folders = cls._load_folders()
        if source not in folders:
            raise KeyError(source)
        if not target or _inside(target, source):
            raise ValueError("Папку нельзя перенести в саму себя")
        if target in folders:
            raise ValueError(f"Папка {target} уже есть")
        moved = lambda p: target + p[len(source):] if _inside(p, source) else p   # noqa: E731
        cls._save_folders(_with_ancestors([moved(p) for p in folders]))
        items = cls._load()
        hit = [i for i in items if _inside(i.get("folder", ""), source)]
        for i in hit:
            i["folder"] = moved(i["folder"])
        if hit:
            cls._save(items)
        return target

    @classmethod
    def delete_folder(cls, path: str) -> None:
        """Удаляет папку с подпапками. Папку с требованиями не удаляет — текст требований не теряется молча."""
        path = norm_path(path)
        folders = cls._load_folders()
        if path not in folders:
            raise KeyError(path)
        n = sum(1 for i in cls._load() if _inside(i.get("folder", ""), path))
        if n:
            raise ValueError(f"Внутри есть требования ({n}) — перенесите или удалите их, затем удалите папку")
        cls._save_folders({p for p in folders if not _inside(p, path)})

    @classmethod
    def move_requirements(cls, ids: list[str], folder: str) -> int:
        """Требования — в папку ("" — без папки). Возвращает, сколько переехало."""
        folder = norm_path(folder)
        if folder and folder not in cls._load_folders():
            raise KeyError(folder)
        now = datetime.now(timezone.utc).isoformat()
        items, want, n = cls._load(), set(ids), 0
        for i in items:
            if i.get("id") in want and i.get("folder", "") != folder:
                i["folder"], i["updated_at"] = folder, now
                n += 1
        if n:
            cls._save(items)
        return n
