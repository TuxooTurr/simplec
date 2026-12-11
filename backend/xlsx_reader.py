"""
Чтение .xlsx на стандартной библиотеке (zipfile + XML) — пара к backend/xlsx_writer.py, без openpyxl.

Возвращает листы как таблицы строк: значения — текст (числа без «.0», даты Excel — ДД.ММ.ГГГГ [ЧЧ:ММ]),
гиперссылки ячеек не нужны. Пустые хвостовые строки и колонки отрезаются.
"""
from __future__ import annotations

import io
import posixpath
import re
import zipfile
from datetime import datetime, timedelta
from xml.etree import ElementTree as ET

NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
REL_NS = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
MAX_ROWS = 5000
MAX_COLS = 200
# Встроенные форматы дат Excel (numFmtId) и признаки своих форматов дат.
_DATE_FMT_IDS = set(range(14, 23)) | {45, 46, 47}
_DATE_CODE = re.compile(r"(?<![\\\"])[dmyhs]", re.I)


def _col_index(ref: str) -> int:
    n = 0
    for ch in ref:
        if not ch.isalpha():
            break
        n = n * 26 + (ord(ch.upper()) - 64)
    return n - 1


def _text(el) -> str:
    """Текст строки: <t> или набор <r><t> (форматированные куски)."""
    if el is None:
        return ""
    return "".join(t.text or "" for t in el.iter(f"{{{NS['m']}}}t"))


def _date_styles(z: zipfile.ZipFile) -> set[int]:
    """Индексы стилей ячеек (s="…"), у которых формат — дата/время."""
    try:
        root = ET.fromstring(z.read("xl/styles.xml"))
    except KeyError:
        return set()
    custom = {int(f.get("numFmtId", "0")): f.get("formatCode", "") for f in root.findall("m:numFmts/m:numFmt", NS)}
    out: set[int] = set()
    for i, xf in enumerate(root.findall("m:cellXfs/m:xf", NS)):
        fid = int(xf.get("numFmtId", "0"))
        code = re.sub(r"\[[^\]]*\]", "", custom.get(fid, ""))
        if fid in _DATE_FMT_IDS or (fid in custom and _DATE_CODE.search(code)):
            out.add(i)
    return out


def _excel_date(value: str) -> str:
    try:
        serial = float(value)
    except ValueError:
        return value
    dt = datetime(1899, 12, 30) + timedelta(days=serial)
    return dt.strftime("%d.%m.%Y %H:%M") if serial % 1 else dt.strftime("%d.%m.%Y")


def _number(value: str) -> str:
    try:
        f = float(value)
    except ValueError:
        return value
    return str(int(f)) if f.is_integer() and abs(f) < 1e15 else value


def read_xlsx(data: bytes) -> list[dict]:
    """[{name, rows: [[str]]}] по всем листам в порядке книги."""
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as e:
        raise ValueError("Файл не похож на .xlsx (книга Excel 2007+)") from e
    with z:
        shared: list[str] = []
        if "xl/sharedStrings.xml" in z.namelist():
            shared = [_text(si) for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall("m:si", NS)]
        dates = _date_styles(z)
        wb = ET.fromstring(z.read("xl/workbook.xml"))
        rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
        targets = {r.get("Id"): r.get("Target", "") for r in rels}
        sheets = []
        for sh in wb.findall("m:sheets/m:sheet", NS):
            target = targets.get(sh.get(REL_NS), "")
            path = target.lstrip("/") if target.startswith("/") else posixpath.normpath(posixpath.join("xl", target))
            try:
                root = ET.fromstring(z.read(path))
            except KeyError:
                continue
            rows: list[list[str]] = []
            for r in root.iterfind("m:sheetData/m:row", NS):
                if len(rows) >= MAX_ROWS:
                    break
                idx = int(r.get("r", len(rows) + 1)) - 1
                while len(rows) < idx and len(rows) < MAX_ROWS:
                    rows.append([])
                row: list[str] = []
                for c in r.findall("m:c", NS):
                    col = _col_index(c.get("r", "")) if c.get("r") else len(row)
                    if col >= MAX_COLS:
                        continue
                    kind, v = c.get("t"), c.find("m:v", NS)
                    raw = v.text if v is not None and v.text is not None else ""
                    if kind == "s":
                        val = shared[int(raw)] if raw.isdigit() and int(raw) < len(shared) else ""
                    elif kind == "inlineStr":
                        val = _text(c.find("m:is", NS))
                    elif kind in ("str", "e"):
                        val = raw
                    elif kind == "b":
                        val = "Да" if raw == "1" else "Нет"
                    elif raw and int(c.get("s", "0")) in dates:
                        val = _excel_date(raw)
                    else:
                        val = _number(raw)
                    row.extend([""] * (col - len(row)))
                    row.append(val.strip())
                rows.append(row)
            while rows and not any(rows[-1]):
                rows.pop()
            width = max((len(x) for x in rows), default=0)
            while width and not any(len(x) >= width and x[width - 1] for x in rows):
                width -= 1
            sheets.append({"name": sh.get("name", f"Лист {len(sheets) + 1}"),
                           "rows": [(x + [""] * width)[:width] for x in rows]})
        return sheets
