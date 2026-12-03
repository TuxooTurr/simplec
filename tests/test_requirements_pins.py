"""Закреплённые (==) версии requirements.txt не противоречат требованиям других закреплённых пакетов.

04.12.2026: idna==3.11 при httpx2==2.13.1 (требует idna>=3.18) — pip не мог разрешить конфликт, и установка падала
до старта служб. Проверяем по метаданным установленных пакетов той же версии, что закреплена."""
import re
from importlib import metadata
from pathlib import Path

from packaging.requirements import Requirement
from packaging.utils import canonicalize_name

ROOT = Path(__file__).resolve().parents[1]


def _pins() -> dict[str, str]:
    pins = {}
    for line in (ROOT / "requirements.txt").read_text(encoding="utf-8").splitlines():
        line = line.split(" #", 1)[0].strip()
        m = re.fullmatch(r"([A-Za-z0-9_.\-]+)==([^\s;]+)", line)
        if m:
            pins[canonicalize_name(m.group(1))] = m.group(2)
    return pins


def test_закреплённые_версии_совместимы():
    pins = _pins()
    conflicts = []
    for name, version in pins.items():
        try:
            dist = metadata.distribution(name)
        except metadata.PackageNotFoundError:
            continue
        if dist.version != version:            # метаданные другой версии — не про эту закрепку
            continue
        for raw in dist.requires or []:
            req = Requirement(raw)
            if req.marker and not req.marker.evaluate({"extra": ""}):
                continue
            dep = canonicalize_name(req.name)
            if dep in pins and not req.specifier.contains(pins[dep], prereleases=True):
                conflicts.append(f"{name}=={version} требует {req.name}{req.specifier}, а закреплено {dep}=={pins[dep]}")
    assert not conflicts, "\n".join(conflicts)


def test_idna_совместима_с_httpx2():
    pins = _pins()
    assert Requirement("idna>=3.18").specifier.contains(pins["idna"])
