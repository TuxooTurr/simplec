"""Загрузка логов: любая кодировка, любое расширение, архивы."""
from __future__ import annotations

import bz2
import gzip
import io
import lzma
import shutil
import struct
import subprocess
import tarfile
import zipfile
import zlib
from threading import Event

import pytest

from agents import log_file_analysis as lfa

RU = "2026-12-08 10:00:01 ERROR Ошибка подключения к базе данных: превышено время ожидания\n" \
     "2026-12-08 10:00:02 INFO Повторная попытка соединения\n"


def scan(*blobs: bytes, names: list[str] | None = None):
    return lfa.scan_files([io.BytesIO(b) for b in blobs], False, Event(), names)


def messages(records) -> str:
    return " ".join(r.message for r in records)


@pytest.mark.parametrize("encoding", ["utf-8", "utf-8-sig", "cp1251", "koi8_r", "cp866", "utf-16", "utf-16-le", "utf-16-be", "utf-32"])
def test_cyrillic_log_in_any_encoding(encoding):
    records, stats = scan(RU.encode(encoding))
    assert "Ошибка подключения" in messages(records)
    assert stats["errorCount"] == 1 and stats["lineCount"] == 2


def test_detect_encoding_short_utf8_cut_mid_char():
    data = "ошибка".encode("utf-8")
    assert lfa.detect_encoding(data[:-1]) == "utf-8"


def test_latin_and_mixed_bytes_do_not_fail():
    records, _ = scan(b"ERROR caf\xe9 failed\n", b"ERROR ok \xff\xfe broken utf8 \xc3\n")
    assert len(records) == 2


def test_archives_are_unpacked():
    raw = RU.encode("cp1251")
    zbuf = io.BytesIO()
    with zipfile.ZipFile(zbuf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("a/app.log", raw)
        z.writestr("b/", b"")
        z.writestr("b/other.txt", b"ERROR second file\n")
    tbuf = io.BytesIO()
    with tarfile.open(fileobj=tbuf, mode="w:gz") as t:
        info = tarfile.TarInfo("srv.out")
        info.size = len(raw)
        t.addfile(info, io.BytesIO(raw))
    records, stats = scan(gzip.compress(raw), bz2.compress(raw), lzma.compress(raw), zbuf.getvalue(), tbuf.getvalue(),
                          names=["x.log.gz", "y.bz2", "z.xz", "logs.zip", "t.tgz"])
    assert stats["fileCount"] == 6
    assert stats["errorCount"] == 6
    assert "second file" in messages(records)


def test_any_extension_names_in_errors():
    with pytest.raises(lfa.LogFileError, match="pic.jpg"):
        scan(b"\x89PNG\r\n\x1a\n" + bytes(range(256)) * 10, names=["pic.jpg"])
    with pytest.raises(lfa.LogFileError, match="blob.bin"):
        scan(bytes(range(32)) * 200, names=["blob.bin"])


def test_broken_archive_and_size_limit(monkeypatch):
    with pytest.raises(lfa.LogFileError, match="распаковать"):
        scan(b"\x1f\x8b\x08\x00broken-gzip", names=["bad.gz"])
    monkeypatch.setattr(lfa, "MAX_BYTES", 1000)
    with pytest.raises(lfa.LogFileError, match="500 МБ"):
        scan(gzip.compress(b"INFO line\n" * 500), names=["big.gz"])


def test_decode_log_bytes_for_single_file_analysis():
    assert "Ошибка" in lfa.decode_log_bytes(RU.encode("koi8_r"), "a.log")
    zbuf = io.BytesIO()
    with zipfile.ZipFile(zbuf, "w") as z:
        z.writestr("one.log", "первый".encode("cp1251"))
        z.writestr("two.log", "второй".encode("utf-16"))
    text = lfa.decode_log_bytes(zbuf.getvalue(), "x.zip")
    assert "===== x.zip/one.log =====" in text and "первый" in text and "второй" in text


def _rar4(files: list[tuple[str, bytes]]) -> bytes:
    """Минимальный RAR 4 без сжатия (метод store) — достаточно, чтобы проверить разбор без утилиты rar."""
    def block(kind: int, flags: int, body: bytes) -> bytes:
        rest = struct.pack("<BHH", kind, flags, 7 + len(body)) + body
        return struct.pack("<H", zlib.crc32(rest) & 0xFFFF) + rest
    out = b"Rar!\x1a\x07\x00" + block(0x73, 0, bytes(6))
    for name, data in files:
        raw = name.encode()
        body = struct.pack("<IIBIIBBHI", len(data), len(data), 0, zlib.crc32(data), 0x5A210000, 20, 0x30, len(raw), 0x20)
        out += block(0x74, 0x8000, body + raw) + data
    return out + block(0x7B, 0x4000, b"")


needs_bsdtar = pytest.mark.skipif(not shutil.which("bsdtar"), reason="нет bsdtar")


@needs_bsdtar
def test_rar_and_7z_via_bsdtar(tmp_path):
    rar = _rar4([("dir/a.log", RU.encode("cp1251")), ("b.txt", b"ERROR from rar\n")])
    (tmp_path / "s.log").write_bytes(RU.encode("utf-16"))
    subprocess.run(["bsdtar", "--format", "7zip", "-cf", str(tmp_path / "x.7z"), "-C", str(tmp_path), "s.log"], check=True)
    records, stats = scan(rar, (tmp_path / "x.7z").read_bytes(), names=["logs.rar", "logs.7z"])
    assert stats["fileCount"] == 3 and stats["errorCount"] == 3
    assert "Ошибка подключения" in messages(records) and "from rar" in messages(records)
    assert "from rar" in lfa.decode_log_bytes(rar, "a.rar")


@needs_bsdtar
def test_broken_rar_names_file():
    with pytest.raises(lfa.LogFileError, match="bad.rar"):
        scan(b"Rar!\x1a\x07\x00" + b"garbage" * 50, names=["bad.rar"])


def test_7z_without_bsdtar_explains_what_to_install(monkeypatch):
    monkeypatch.setattr(lfa, "_bsdtar", lambda: None)
    with pytest.raises(lfa.LogFileError, match="bsdtar"):
        scan(b"7z\xbc\xaf\x27\x1c" + bytes(100), names=["x.7z"])
