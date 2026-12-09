"""Подключение «Проверки UI»: способ авторизации на стенде. Файл `DATA_DIR/ui_check/auth.json`, вне git.

Способы:
  browser        — как раньше: сертификаты и вход берутся из самого SberBrowser (режим attach/visible);
  cert_password  — клиентский сертификат (.p12/.pfx или .pem + ключ) и пароль к нему; необязательно — логин и
                   пароль учётной записи стенда (Basic для запросов к API и подстановки {{auth.login}}/{{auth.password}}).

Пароли хранятся только зашифрованными (webconnect.secrets — тот же ключ, что у PVS и веб-коннекторов).
Наружу (`public()`) уходят пути к файлам и признаки «пароль задан», но не сами пароли.
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass
from datetime import datetime, timezone
from tempfile import NamedTemporaryFile
from typing import Literal

from db import ui_check_store
from webconnect.secrets import SecretError, decrypt, encrypt

Method = Literal["browser", "cert_password"]
METHODS = ("browser", "cert_password")


@dataclass(frozen=True)
class AuthConfig:
    """Расшифрованное подключение — только в памяти процесса на время прогона/проверки."""
    method: str = "browser"
    cert_path: str = ""
    key_path: str = ""
    ca_path: str = ""
    cert_password: str = ""
    login: str = ""
    password: str = ""
    basic_auth: bool = False

    @property
    def uses_cert(self) -> bool:
        return self.method == "cert_password" and bool(self.cert_path)

    def secrets(self) -> list[str]:
        """Значения, которые нельзя показывать в отчёте."""
        return [s for s in (self.password, self.cert_password) if s]


def _file():
    return ui_check_store.root() / "auth.json"


def _read() -> dict:
    try:
        data = json.loads(_file().read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:
        raise SecretError("Не удалось прочитать подключение «Проверки UI». Задайте его заново.") from exc
    return data if isinstance(data, dict) else {}


def _write(data: dict) -> None:
    path = _file()
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as tmp:
        try:
            json.dump(data, tmp, ensure_ascii=False, indent=1)
            tmp.close()
            os.chmod(tmp.name, 0o600)
            os.replace(tmp.name, path)
        finally:
            if os.path.exists(tmp.name):
                os.unlink(tmp.name)


def public() -> dict:
    """Состояние для формы: без паролей. `source` — saved | none | unavailable."""
    try:
        d = _read()
    except SecretError:
        return {"method": "browser", "source": "unavailable", "cert_path": "", "key_path": "", "ca_path": "",
                "has_cert_password": False, "login": "", "has_password": False, "basic_auth": False, "updated_at": "",
                "updated_by": ""}
    return {
        "method": d.get("method") if d.get("method") in METHODS else "browser",
        "source": "saved" if d else "none",
        "cert_path": d.get("cert_path", ""), "key_path": d.get("key_path", ""), "ca_path": d.get("ca_path", ""),
        "has_cert_password": bool(d.get("cert_password_enc")), "login": d.get("login", ""),
        "has_password": bool(d.get("password_enc")), "basic_auth": bool(d.get("basic_auth")),
        "updated_at": d.get("updated_at", ""), "updated_by": d.get("updated_by", ""),
    }


def summary() -> dict:
    """Коротко для health раздела (видят все): способ и готовность, без путей."""
    p = public()
    ready = p["method"] == "browser" or bool(p["cert_path"])
    return {"method": p["method"], "ready": ready, "has_login": bool(p["login"] and p["has_password"]),
            "unavailable": p["source"] == "unavailable"}


def save(*, method: str, cert_path: str = "", key_path: str = "", ca_path: str = "", login: str = "",
         basic_auth: bool = False, cert_password: str | None = None, password: str | None = None, by: str = "") -> dict:
    """Сохранить подключение. Пароль None — оставить сохранённый, "" — убрать, иначе — новый (шифруется)."""
    if method not in METHODS:
        raise ValueError("Неизвестный способ авторизации.")
    try:
        cur = _read()
    except SecretError:
        cur = {}
    data = {"method": method, "cert_path": cert_path.strip(), "key_path": key_path.strip(), "ca_path": ca_path.strip(),
            "login": login.strip(), "basic_auth": bool(basic_auth),
            "cert_password_enc": cur.get("cert_password_enc", ""), "password_enc": cur.get("password_enc", ""),
            "updated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"), "updated_by": by}
    if cert_password is not None:
        data["cert_password_enc"] = encrypt(cert_password) if cert_password else ""
    if password is not None:
        data["password_enc"] = encrypt(password) if password else ""
    if not data["login"]:
        data["password_enc"] = ""
    _write(data)
    return public()


def clear() -> None:
    _file().unlink(missing_ok=True)


def resolve() -> AuthConfig:
    """Подключение с расшифрованными паролями. Нет файла — способ «браузер». Ошибка ключа — SecretError."""
    d = _read()
    if not d:
        return AuthConfig()
    return AuthConfig(
        method=d.get("method") if d.get("method") in METHODS else "browser",
        cert_path=d.get("cert_path", ""), key_path=d.get("key_path", ""), ca_path=d.get("ca_path", ""),
        cert_password=decrypt(d["cert_password_enc"]) if d.get("cert_password_enc") else "",
        login=d.get("login", ""), password=decrypt(d["password_enc"]) if d.get("password_enc") else "",
        basic_auth=bool(d.get("basic_auth")),
    )
