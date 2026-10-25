"""Дерево папок из путей «/A/B» — общее для Zephyr Tool и дерева требований («Данные»)."""

from typing import Any, Optional


def tree_from_paths(paths: list[str], extra: Optional[list[str]] = None) -> list[dict]:
    """Пути элементов «/A/B» → дерево [{name, path, count, children}] (count — элементы в папке и вложенных).
    extra — пустые папки (созданы в SimpleTest, элементов ещё нет): узлы есть, счётчик не растёт."""
    root: dict[str, Any] = {"children": {}}
    for p in extra or []:
        node, acc = root, ""
        for part in [x for x in (p or "").split("/") if x]:
            acc += "/" + part
            node = node["children"].setdefault(part, {"name": part, "path": acc, "count": 0, "children": {}})
    for p in paths:
        node = root
        acc = ""
        for part in [x for x in (p or "").split("/") if x]:
            acc += "/" + part
            node = node["children"].setdefault(part, {"name": part, "path": acc, "count": 0, "children": {}})
            node["count"] += 1

    def out(n: dict) -> list[dict]:
        return [{"name": c["name"], "path": c["path"], "count": c["count"], "children": out(c)}
                for c in sorted(n["children"].values(), key=lambda x: x["name"].lower())]
    return out(root)
