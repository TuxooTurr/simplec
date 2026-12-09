"""HTTP для шагов «Запрос к API» и проверки подключения «Проверки UI»: клиентский сертификат и пароль к нему.

Сертификат: .p12/.pfx (сертификат + ключ в одном файле, пароль обязателен, если файл зашифрован) или .pem/.crt +
отдельный ключ (пароль — если ключ зашифрован). TLS-проверка сервера не отключается: CA — свой файл из подключения,
иначе SSL_CERT_FILE, иначе certifi. SSL_MAX_TLS12=1 — потолок TLS 1.2, как у остальных клиентов Shark.

Для .p12 ssl-модулю нужен PEM на диске: сертификат и ключ пишутся во временные файлы 0600 в DATA_DIR, ключ —
ЗАШИФРОВАННЫМ тем же паролем, и удаляются сразу после загрузки в SSLContext.
"""
from __future__ import annotations

import os
import ssl
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

import httpx

from db.ui_check_auth import AuthConfig

MAX_RESPONSE_CHARS = 200_000


class CertError(Exception):
    """Сертификат не прочитан: файл, пароль, формат. Текст — для пользователя."""


@dataclass
class HttpResult:
    status: int
    text: str
    content_type: str
    ms: int


class HttpFailed(Exception):
    """Запрос без HTTP-ответа: соединение, TLS, таймаут."""


def _p12(data: bytes) -> bool:
    return not data.lstrip().startswith(b"-----BEGIN")


def cert_info(auth: AuthConfig) -> dict:
    """Прочитать сертификат и проверить пароль: владелец, издатель, срок. Ошибка — CertError с понятной причиной."""
    from cryptography import x509
    from cryptography.hazmat.primitives.serialization import load_pem_private_key, pkcs12

    path = Path(auth.cert_path).expanduser()
    if not path.is_file():
        raise CertError(f"Файл сертификата не найден: {path.name or auth.cert_path}.")
    data = path.read_bytes()
    pw = auth.cert_password.encode() if auth.cert_password else None
    try:
        if _p12(data):
            key, cert, _ = pkcs12.load_key_and_certificates(data, pw)
            if cert is None or key is None:
                raise CertError("В файле .p12/.pfx нет сертификата или закрытого ключа.")
        else:
            cert = x509.load_pem_x509_certificate(data)
            key_data = Path(auth.key_path).expanduser().read_bytes() if auth.key_path else data
            if b"PRIVATE KEY" not in key_data:
                raise CertError("Для .pem/.crt укажите файл закрытого ключа (или PEM, где есть и сертификат, и ключ).")
            load_pem_private_key(key_data, pw)
    except CertError:
        raise
    except FileNotFoundError:
        raise CertError("Файл закрытого ключа не найден.")
    except (ValueError, TypeError) as exc:
        low = str(exc).lower()
        if "password" in low or "decrypt" in low or "mac" in low or "encrypted" in low:
            raise CertError("Пароль сертификата не подошёл (или не указан для зашифрованного ключа).") from exc
        raise CertError("Файл не читается как сертификат PEM или .p12/.pfx.") from exc
    after = getattr(cert, "not_valid_after_utc", None) or cert.not_valid_after
    days = int((after.timestamp() - time.time()) // 86400)
    return {"subject": cert.subject.rfc4514_string(), "issuer": cert.issuer.rfc4514_string(),
            "valid_to": after.date().isoformat(), "days_left": days, "expired": days < 0}


def _base_context(ca_path: str) -> ssl.SSLContext:
    env_ca = os.environ.get("SSL_CERT_FILE", "")
    cafile = ca_path or (env_ca if env_ca and os.path.exists(env_ca) else "")
    if not cafile:
        try:
            import certifi
            cafile = certifi.where()
        except ImportError:
            cafile = ""
    if ca_path and not Path(ca_path).expanduser().is_file():
        raise CertError("Файл CA из подключения не найден.")
    ctx = ssl.create_default_context(cafile=str(Path(cafile).expanduser()) if cafile else None)
    if os.environ.get("SSL_MAX_TLS12", "").lower() in ("1", "true", "yes"):
        ctx.maximum_version = ssl.TLSVersion.TLSv1_2
    return ctx


def ssl_context(auth: AuthConfig, tmp_root: Path) -> ssl.SSLContext:
    """SSLContext с клиентским сертификатом подключения (если способ — сертификат и пароль)."""
    ctx = _base_context(auth.ca_path if auth.method == "cert_password" else "")
    if not auth.uses_cert:
        return ctx
    cert_info(auth)                       # понятная ошибка про файл/пароль раньше невнятной ssl.SSLError
    path = Path(auth.cert_path).expanduser()
    data = path.read_bytes()
    pw = auth.cert_password or None
    try:
        if not _p12(data):
            ctx.load_cert_chain(str(path), str(Path(auth.key_path).expanduser()) if auth.key_path else None, password=pw)
            return ctx
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.serialization import pkcs12
        key, cert, extra = pkcs12.load_key_and_certificates(data, pw.encode() if pw else None)
        tmp_root.mkdir(parents=True, exist_ok=True)
        os.chmod(tmp_root, 0o700)
        temp_pw = pw or os.urandom(16).hex()
        enc = serialization.BestAvailableEncryption(temp_pw.encode())
        chain = cert.public_bytes(serialization.Encoding.PEM) + b"".join(
            c.public_bytes(serialization.Encoding.PEM) for c in (extra or []))
        key_pem = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, enc)
        files = []
        try:
            for content in (chain, key_pem):
                fd, name = tempfile.mkstemp(dir=tmp_root, suffix=".pem")
                files.append(name)
                with os.fdopen(fd, "wb") as f:
                    f.write(content)
            ctx.load_cert_chain(files[0], files[1], password=temp_pw)
        finally:
            for name in files:
                Path(name).unlink(missing_ok=True)
    except ssl.SSLError as exc:
        raise CertError(f"Сертификат не подходит для TLS: {exc.reason or exc}.") from exc
    return ctx


class HttpClient:
    """Асинхронный клиент на прогон: один SSLContext, cookie между шагами не сохраняются."""

    def __init__(self, auth: AuthConfig, tmp_root: Path, timeout: float = 30):
        self.auth = auth
        self.ctx = ssl_context(auth, tmp_root)
        self.timeout = timeout
        self._client: httpx.AsyncClient | None = None

    async def __aenter__(self) -> "HttpClient":
        self._client = httpx.AsyncClient(verify=self.ctx, timeout=self.timeout, follow_redirects=False)
        return self

    async def __aexit__(self, *exc) -> None:
        if self._client:
            await self._client.aclose()

    async def request(self, method: str, url: str, *, headers: dict[str, str], body: str, use_auth: bool,
                      timeout: float | None = None) -> HttpResult:
        assert self._client is not None
        hdrs = dict(headers)
        auth = None
        if use_auth and self.auth.method == "cert_password" and self.auth.basic_auth and self.auth.login \
                and not any(k.lower() == "authorization" for k in hdrs):
            auth = httpx.BasicAuth(self.auth.login, self.auth.password)
        if body and not any(k.lower() == "content-type" for k in hdrs):
            hdrs["Content-Type"] = "application/json" if body.lstrip()[:1] in ("{", "[") else "text/plain"
        t0 = time.monotonic()
        try:
            resp = await self._client.request(method or "GET", url, headers=hdrs, content=body.encode() if body else None,
                                              auth=auth, timeout=timeout or self.timeout)
        except httpx.TimeoutException as exc:
            raise HttpFailed(f"нет ответа за {timeout or self.timeout:.0f} с") from exc
        except httpx.HTTPError as exc:
            reason = str(exc) or exc.__class__.__name__
            if "CERTIFICATE" in reason.upper() or "SSL" in reason.upper():
                reason = f"ошибка TLS ({reason[:200]}) — проверьте CA и клиентский сертификат подключения"
            raise HttpFailed(reason[:400]) from exc
        return HttpResult(resp.status_code, resp.text[:MAX_RESPONSE_CHARS], resp.headers.get("content-type", ""),
                          int((time.monotonic() - t0) * 1000))
