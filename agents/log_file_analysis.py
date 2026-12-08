"""Bounded sampling of uploaded text logs for a single model investigation.

Логи принимаются в любой кодировке и с любым расширением: кодировка определяется по BOM и содержимому
(UTF-8/16/32, cp1251, koi8-r, cp866, далее charset_normalizer, если установлен), архивы gz/bz2/xz/zip/tar
распаковываются потоком, 7z и RAR — системной утилитой bsdtar (libarchive). Отклоняются только файлы, которые после распаковки не похожи на текст.
"""
from __future__ import annotations

import bz2
import codecs
import gzip
import io
import lzma
import os
import shutil
import subprocess
import tarfile
import tempfile
import zipfile
import zlib
from collections import deque
from collections.abc import Iterator
from threading import Event
from typing import BinaryIO

from agents.logs_mcp import LOG_ERROR_LEVELS, Record, redact
from mcp_server.log_triage import LogEvent, normalize as normalize_message, parse_line

MAX_BYTES = 500 * 1024 * 1024
MAX_FILES = 12
MAX_ENTRIES = 200  # файлов внутри архивов за одну загрузку
_LINE_BYTES = 32 * 1024
_SAMPLE_LIMIT = 24
_SNIFF_BYTES = 64 * 1024
_MAX_DEPTH = 3
_TOO_BIG = "Общий объём файлов (после распаковки архивов) превышает 500 МБ."
_SUPPORTED = "Поддерживаются текстовые логи в любой кодировке и архивы gz, zip, tar, bz2, xz, 7z, rar."
_BINARY_MAGIC = {b"%PDF": "PDF", b"\x89PNG": "PNG", b"\xff\xd8\xff": "JPEG", b"GIF8": "GIF",
                 b"\xd0\xcf\x11\xe0": "документ Office"}
_EXTERNAL_MAGIC = {b"7z\xbc\xaf\x27\x1c": "7z", b"Rar!\x1a\x07": "RAR"}
_CYRILLIC_LOWER = set("абвгдеёжзийклмнопрстуфхцчшщъыьэюя")


class LogFileError(ValueError):
    pass


_UNPACK_ERRORS = (OSError, EOFError, zipfile.BadZipFile, tarfile.TarError, lzma.LZMAError, zlib.error, subprocess.SubprocessError, RuntimeError)


def _unpack_error(name: str) -> LogFileError:
    return LogFileError(f"Файл «{name}» не удалось распаковать: повреждённый или неподдерживаемый архив.")


class _Budget:
    """Общий счётчик распакованных байт всей загрузки."""

    def __init__(self, limit: int | None = None) -> None:
        self.size, self.limit = 0, limit

    def add(self, n: int) -> None:
        self.size += n
        if self.size > (self.limit or MAX_BYTES):
            raise LogFileError(_TOO_BIG if self.limit is None
                               else f"Распакованный лог больше {self.limit // (1024 * 1024)} МБ — приложите фрагмент.")


class _Reader(io.RawIOBase):
    """Поток «уже прочитанное начало + остаток», считает отданные байты в бюджет."""

    def __init__(self, head: bytes, stream: BinaryIO, budget: _Budget | None) -> None:
        self._head, self._stream, self._budget = head, stream, budget

    def readable(self) -> bool:
        return True

    def readinto(self, buffer) -> int:
        if self._head:
            data, self._head = self._head[:len(buffer)], self._head[len(buffer):]
        else:
            data = self._stream.read(len(buffer))
        if self._budget is not None:
            self._budget.add(len(data))
        buffer[:len(data)] = data
        return len(data)


def _read_exact(stream: BinaryIO, size: int) -> bytes:
    parts, left = [], size
    while left > 0 and (chunk := stream.read(left)):
        parts.append(chunk)
        left -= len(chunk)
    return b"".join(parts)


def _seekable(stream: BinaryIO, head: bytes) -> BinaryIO:
    try:
        if stream.seekable():
            stream.seek(0)
            return stream
    except (OSError, ValueError, AttributeError):
        pass
    spool = tempfile.SpooledTemporaryFile(max_size=32 * 1024 * 1024)
    spool.write(head)
    copied = len(head)
    while chunk := stream.read(1024 * 1024):
        copied += len(chunk)
        if copied > MAX_BYTES:
            raise LogFileError(_TOO_BIG)
        spool.write(chunk)
    spool.seek(0)
    return spool


def _entries(stream: BinaryIO, name: str, depth: int = 0) -> Iterator[tuple[str, bytes, BinaryIO]]:
    """Разворачивает сжатие и архивы; отдаёт (имя, первые байты, остаток потока) для каждого текстового файла."""
    head = _read_exact(stream, _SNIFF_BYTES)
    packed = None
    if head.startswith(b"\x1f\x8b"):
        packed = gzip.GzipFile(fileobj=io.BufferedReader(_Reader(head, stream, None)))
    elif head.startswith(b"BZh"):
        packed = bz2.BZ2File(io.BufferedReader(_Reader(head, stream, None)))
    elif head.startswith(b"\xfd7zXZ\x00"):
        packed = lzma.LZMAFile(io.BufferedReader(_Reader(head, stream, None)))
    if packed is not None:
        if depth >= _MAX_DEPTH:
            raise LogFileError(f"Файл «{name}»: слишком глубокая вложенность архивов.")
        inner = name.rsplit(".", 1)[0] if "." in name else name
        yield from _entries(packed, inner, depth + 1)
        return
    if head.startswith(b"PK\x03\x04") or head.startswith(b"PK\x05\x06"):
        if depth >= _MAX_DEPTH:
            raise LogFileError(f"Файл «{name}»: слишком глубокая вложенность архивов.")
        with zipfile.ZipFile(_seekable(stream, head)) as archive:
            for info in archive.infolist():
                if info.is_dir() or not info.file_size:
                    continue
                if info.flag_bits & 0x1:
                    raise LogFileError(f"Файл «{name}/{info.filename}» зашифрован паролем.")
                with archive.open(info) as member:
                    yield from _entries(member, f"{name}/{info.filename}", depth + 1)
        return
    if head[257:262] == b"ustar":
        if depth >= _MAX_DEPTH:
            raise LogFileError(f"Файл «{name}»: слишком глубокая вложенность архивов.")
        with tarfile.open(fileobj=io.BufferedReader(_Reader(head, stream, None)), mode="r|") as archive:
            for info in archive:
                member = archive.extractfile(info) if info.isfile() and info.size else None
                if member is not None:
                    yield from _entries(member, f"{name}/{info.name}", depth + 1)
        return
    for magic, kind in _EXTERNAL_MAGIC.items():
        if head.startswith(magic):
            if depth >= _MAX_DEPTH:
                raise LogFileError(f"Файл «{name}»: слишком глубокая вложенность архивов.")
            yield from _external(stream, head, name, kind, depth)
            return
    for magic, kind in _BINARY_MAGIC.items():
        if head.startswith(magic):
            raise LogFileError(f"Файл «{name}» — {kind}, а не текстовый лог. {_SUPPORTED}")
    yield name, head, stream


def _bsdtar() -> str | None:
    return os.getenv("SHARK_BSDTAR") or shutil.which("bsdtar")


def _external(stream: BinaryIO, head: bytes, name: str, kind: str, depth: int) -> Iterator[tuple[str, bytes, BinaryIO]]:
    """7z и RAR: bsdtar перепаковывает архив в tar-поток (`@archive`), дальше — обычный потоковый разбор tar.

    Распакованные данные не пишутся на диск и считаются в общий лимит, как у остальных архивов.
    """
    tool = _bsdtar()
    if not tool:
        raise LogFileError(f"Файл «{name}» — архив {kind}. Для его распаковки на сервере Shark нужна утилита bsdtar "
                           "(пакет libarchive-tools или bsdtar). Пока можно перепаковать логи в zip или tar.gz.")
    with tempfile.TemporaryDirectory(prefix="shark-arc-") as tmp:
        path = os.path.join(tmp, "archive")
        with open(path, "wb") as out:
            out.write(head)
            copied = len(head)
            while chunk := stream.read(1024 * 1024):
                copied += len(chunk)
                if copied > MAX_BYTES:
                    raise LogFileError(_TOO_BIG)
                out.write(chunk)
        with open(os.path.join(tmp, "stderr"), "w+b") as err:
            # Своя сессия без терминала: bsdtar не сможет повиснуть на запросе пароля зашифрованного архива.
            proc = subprocess.Popen([tool, "-cf", "-", "--format", "pax", "@" + path], stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=err, start_new_session=True)
            broken = False
            try:
                try:
                    with tarfile.open(fileobj=proc.stdout, mode="r|") as archive:
                        for info in archive:
                            member = archive.extractfile(info) if info.isfile() and info.size else None
                            if member is not None:
                                yield from _entries(member, f"{name}/{info.name}", depth + 1)
                except tarfile.TarError:
                    broken = True
                code = proc.wait(timeout=60)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()
                proc.stdout.close()
            if code or broken:
                err.seek(0)
                detail = err.read(4000).decode("utf-8", errors="replace").lower()
                if "encrypt" in detail or "passphrase" in detail or "password" in detail:
                    raise LogFileError(f"Файл «{name}» зашифрован паролем.")
                raise _unpack_error(name)


def _cyrillic_score(text: str) -> int:
    lower = sum(ch in _CYRILLIC_LOWER for ch in text)
    junk = sum(1 for ch in text if ord(ch) > 127 and not ch.isalpha() and ch not in "«»—–№…“”„’ ")
    return lower - 3 * junk


def detect_encoding(sample: bytes) -> str:
    """Кодировка текста по BOM и содержимому. Обрезанный в конце образца многобайтный символ не мешает."""
    for bom, encoding in ((b"\xef\xbb\xbf", "utf-8-sig"), (b"\xff\xfe\x00\x00", "utf-32"), (b"\x00\x00\xfe\xff", "utf-32"),
                          (b"\xff\xfe", "utf-16"), (b"\xfe\xff", "utf-16")):
        if sample.startswith(bom):
            return encoding
    if len(sample) >= 4:
        even, odd = sample[0::2], sample[1::2]
        if odd.count(0) >= len(odd) * 0.1 and even.count(0) <= len(even) * 0.02:
            return "utf-16-le"
        if even.count(0) >= len(even) * 0.1 and odd.count(0) <= len(odd) * 0.02:
            return "utf-16-be"
    if sample.isascii():
        return "utf-8"
    decoded = codecs.getincrementaldecoder("utf-8")(errors="replace").decode(sample, final=False)
    bad = decoded.count("�")
    wide = sum(ord(ch) > 127 for ch in decoded) - bad
    if wide and bad * 20 <= wide:
        return "utf-8"
    scores = {encoding: _cyrillic_score(sample.decode(encoding, errors="replace")) for encoding in ("cp1251", "koi8_r", "cp866")}
    best = max(scores, key=scores.__getitem__)
    if scores[best] > 0:
        return best
    try:
        from charset_normalizer import from_bytes
        match = from_bytes(sample).best()
        if match is not None and match.encoding:
            return match.encoding
    except Exception:  # noqa: BLE001 — необязательная библиотека, при сбое берём latin-1
        pass
    return "latin-1"


def _check_text(name: str, sample: bytes, encoding: str) -> None:
    text = sample.decode(encoding, errors="replace")
    if not text:
        return
    bad = sum(1 for ch in text if ch == "�" or (ord(ch) < 32 and ch not in "\t\n\r\f\v\x1b"))
    if bad > len(text) * 0.1:
        raise LogFileError(f"Файл «{name}» не похож на текстовый лог (двоичные данные). {_SUPPORTED}")


def _text_files(files: list[BinaryIO], names: list[str] | None,
                budget: _Budget) -> Iterator[tuple[str, io.TextIOWrapper]]:
    count = 0
    for index, file in enumerate(files):
        name = (names[index] if names and index < len(names) and names[index] else f"Файл {index + 1}")
        try:
            for entry, head, rest in _entries(file, name):
                count += 1
                if count > MAX_ENTRIES:
                    raise LogFileError(f"В загрузке больше {MAX_ENTRIES} файлов с логами (с учётом архивов).")
                encoding = detect_encoding(head)
                _check_text(entry, head, encoding)
                reader = io.BufferedReader(_Reader(head, rest, budget))
                yield entry, io.TextIOWrapper(reader, encoding=encoding, errors="replace", newline=None)
        except LogFileError:
            raise
        except _UNPACK_ERRORS as exc:
            raise _unpack_error(name) from exc


def decode_log_bytes(raw: bytes, name: str = "logs", limit: int = 64 * 1024 * 1024) -> str:
    """Текст лога из байтов любой кодировки; архив разворачивается, файлы склеиваются с заголовками."""
    budget = _Budget(limit)
    parts = []
    for entry, text in _text_files([io.BytesIO(raw)], [name], budget):
        try:
            parts.append((entry, text.read()))
        except _UNPACK_ERRORS as exc:
            raise _unpack_error(entry) from exc
    if len(parts) == 1:
        return parts[0][1].replace("\x00", "")
    return "\n".join(f"===== {entry} =====\n{text}" for entry, text in parts).replace("\x00", "")


def _sample_event(event: LogEvent, file_number: int, error: bool) -> Record:
    return Record(service=f"Файл {file_number}", timestamp=(event.ts or "")[:70], level=event.level[:32],
                  message=redact(event.message)[:850], stack=[redact(line)[:200] for line in event.stack[:2]],
                  error=error)


def scan_files(files: list[BinaryIO], errors_only: bool, stop: Event,
               names: list[str] | None = None) -> tuple[list[Record], dict]:
    budget = _Budget()
    lines, events, errors, long_lines, file_number = 0, 0, 0, 0, 0
    samples: list[list[Record]] = []
    for name, text in _text_files(files, names, budget):
        file_number += 1
        head: list[Record] = []
        tail: deque[tuple[int, LogEvent, bool]] = deque(maxlen=3)
        representatives: dict[str, tuple[int, Record]] = {}
        pending: LogEvent | None = None
        file_count = 0

        def collect(event: LogEvent) -> None:
            nonlocal events, errors, file_count
            error = event.is_error or event.level in LOG_ERROR_LEVELS
            events += 1
            errors += error
            if errors_only and not error:
                return
            file_count += 1
            if error and len(representatives) < 3:
                key = normalize_message(event.message[:850])
                if key not in representatives:
                    representatives[key] = (file_count, _sample_event(event, file_number, error))
            if file_count <= 3:
                head.append(_sample_event(event, file_number, error))
            else:
                tail.append((file_count, event, error))

        def read() -> str:
            try:
                return text.readline(_LINE_BYTES)
            except _UNPACK_ERRORS as exc:
                raise _unpack_error(name) from exc

        while not stop.is_set() and (line := read()):
            lines += 1
            if len(line) == _LINE_BYTES and not line.endswith("\n"):
                long_lines += 1
                while not stop.is_set() and (chunk := read()):
                    if chunk.endswith("\n"):
                        break
            if "\x00" in line:
                line = line.replace("\x00", "")
            event = parse_line(line, None, pending)
            if event is not None:
                if pending is not None:
                    collect(pending)
                pending = event
            if pending and len(pending.stack) > 4:
                del pending.stack[4:]
        if stop.is_set():
            raise InterruptedError
        if pending is not None:
            collect(pending)
        ordered = dict(representatives.values())
        for i, record in enumerate(head, 1):
            ordered.setdefault(i, record)
        for i, event, error in reversed(tail):
            ordered.setdefault(i, _sample_event(event, file_number, error))
        samples.append(list(ordered.values()))

    records = [sample[i] for i in range(max(map(len, samples), default=0)) for sample in samples if i < len(sample)][:_SAMPLE_LIMIT]
    return records, {"fileCount": file_number, "sizeBytes": budget.size, "lineCount": lines, "eventCount": events,
                     "errorCount": errors, "sampleCount": len(records), "longLines": long_lines, "errorsOnly": errors_only}
