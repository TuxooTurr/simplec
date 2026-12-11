"""
Диагностика подключения Метрик ОД к Kafka (mTLS) — по шагам, чтобы вместо «Unable to bootstrap» была причина.

kafka-python сводит любые сбои (DNS, сеть, TLS, неизвестный CA, отказ в доступе к топику) к одной ошибке
KafkaTimeoutError. Здесь каждый шаг проверяется отдельно:
  1. файлы: сертификат читается, ключ к нему подходит, ключ не зашифрован (иначе нужен пароль), срок действия;
  2. по каждому брокеру: DNS → TCP → TLS-рукопожатие тем же SSL-контекстом, что у продюсера (CA + клиентский серт);
  3. Kafka: метаданные кластера и наличие трёх топиков.

Цепочка CA: в клиентском сертификате (поле AIA, caIssuers) указаны адреса выпустившего центра. На корпоративной
машине build_ca_chain скачивает цепочку по этим адресам до корня — CA-файл не нужно искать вручную.
Секреты (ключ, пароли) наружу не отдаются: только факты «подходит / зашифрован / срок».
"""
from __future__ import annotations

import socket
import ssl
import time
import urllib.request
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

DNS_TIMEOUT = 5
TCP_TIMEOUT = 5
AIA_TIMEOUT = 10
MAX_CHAIN = 5


@dataclass
class Step:
    name: str
    ok: bool
    detail: str = ""
    hint: str = ""


@dataclass
class CertInfo:
    ok: bool
    subject: str = ""
    issuer: str = ""
    not_after: str = ""
    expired: bool = False
    days_left: Optional[int] = None
    key_matches: Optional[bool] = None
    key_encrypted: Optional[bool] = None
    aia: list[str] = field(default_factory=list)
    error: str = ""


def _cn(name) -> str:
    from cryptography.x509.oid import NameOID
    attrs = name.get_attributes_for_oid(NameOID.COMMON_NAME)
    return attrs[0].value if attrs else name.rfc4514_string()


def _load_certs(data: bytes) -> list:
    """Сертификаты из PEM (можно несколько) или одного DER."""
    from cryptography import x509
    if b"-----BEGIN CERTIFICATE-----" in data:
        return x509.load_pem_x509_certificates(data)
    try:
        return [x509.load_der_x509_certificate(data)]
    except ValueError:
        pass
    # PKCS#7 (.p7c/.p7b) — так иногда отдают caIssuers
    from cryptography.hazmat.primitives.serialization import pkcs7
    try:
        return list(pkcs7.load_der_pkcs7_certificates(data))
    except ValueError:
        return list(pkcs7.load_pem_pkcs7_certificates(data))


def _aia_urls(cert) -> list[str]:
    from cryptography import x509
    from cryptography.x509.oid import AuthorityInformationAccessOID, ExtensionOID
    try:
        aia = cert.extensions.get_extension_for_oid(ExtensionOID.AUTHORITY_INFORMATION_ACCESS).value
    except x509.ExtensionNotFound:
        return []
    return [d.access_location.value for d in aia
            if d.access_method == AuthorityInformationAccessOID.CA_ISSUERS
            and isinstance(d.access_location, x509.UniformResourceIdentifier)]


def cert_info(certfile: str, keyfile: str = "", key_password: str = "") -> CertInfo:
    """Что за клиентский сертификат и подходит ли к нему ключ. Секреты не возвращаются."""
    from cryptography.hazmat.primitives import serialization
    if not certfile:
        return CertInfo(ok=False, error="Клиентский сертификат не задан")
    try:
        certs = _load_certs(Path(certfile).read_bytes())
    except FileNotFoundError:
        return CertInfo(ok=False, error=f"Файл сертификата не найден: {certfile}")
    except Exception as e:  # noqa: BLE001
        return CertInfo(ok=False, error=f"Файл не похож на сертификат X.509 (PEM/DER): {type(e).__name__}")
    if not certs:
        return CertInfo(ok=False, error="В файле нет сертификатов")
    cert = certs[0]
    not_after = cert.not_valid_after_utc
    now = datetime.now(timezone.utc)
    info = CertInfo(ok=True, subject=_cn(cert.subject), issuer=_cn(cert.issuer),
                    not_after=not_after.strftime("%d.%m.%Y"), expired=not_after < now,
                    days_left=(not_after - now).days, aia=_aia_urls(cert))
    if keyfile:
        try:
            raw = Path(keyfile).read_bytes()
        except FileNotFoundError:
            info.ok, info.error = False, f"Файл ключа не найден: {keyfile}"
            return info
        info.key_encrypted = b"ENCRYPTED" in raw[:400]
        try:
            key = serialization.load_pem_private_key(raw, password=key_password.encode() if key_password else None)
        except TypeError:
            info.ok, info.error = False, "Ключ зашифрован — укажите пароль ключа"
            return info
        except ValueError as e:
            info.ok, info.error = False, ("Неверный пароль ключа" if info.key_encrypted else f"Ключ не читается: {e}")[:200]
            return info
        pub = lambda k: k.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)  # noqa: E731
        info.key_matches = pub(key.public_key()) == pub(cert.public_key())
        if not info.key_matches:
            info.ok, info.error = False, "Ключ не подходит к сертификату (это ключ от другого сертификата)"
    if info.expired:
        info.ok, info.error = False, f"Сертификат истёк {info.not_after}"
    return info


def build_ca_chain(certfile: str, fetch=None) -> tuple[str, list[str]]:
    """Цепочка CA по полю AIA (caIssuers) клиентского сертификата: от выпустившего центра до корня.
    → (PEM цепочки, подписи «CN центра»). fetch(url) → bytes подменяется в тестах."""
    from cryptography.hazmat.primitives import serialization
    fetch = fetch or (lambda url: urllib.request.urlopen(url, timeout=AIA_TIMEOUT).read())  # noqa: S310 — адреса из сертификата
    cert = _load_certs(Path(certfile).read_bytes())[0]
    chain, names, errors = [], [], []
    current = cert
    for _ in range(MAX_CHAIN):
        if current.issuer == current.subject:
            break                                      # корень
        urls = [u for u in _aia_urls(current) if u.lower().startswith(("http://", "https://"))]
        got = None
        for url in urls:
            try:
                got = _load_certs(fetch(url))[0]
                break
            except Exception as e:  # noqa: BLE001 — пробуем следующий адрес
                errors.append(f"{url}: {type(e).__name__}: {str(e)[:120]}")
        if got is None:
            if not chain:
                raise RuntimeError("Не удалось скачать сертификат центра «" + _cn(current.issuer) + "» по адресам из сертификата"
                                   + (": " + "; ".join(errors) if errors else " (в сертификате нет адресов AIA)"))
            break                                      # промежуточный есть, корня по AIA нет — отдаём что есть
        chain.append(got)
        names.append(_cn(got.subject))
        current = got
    pem = "".join(c.public_bytes(serialization.Encoding.PEM).decode() for c in chain)
    return pem, names


def _ssl_context(cfg: dict) -> ssl.SSLContext:
    """Тот же контекст, что строит kafka-python: проверка брокера по CA (или системным), клиентский серт."""
    ctx = ssl.create_default_context(cafile=cfg.get("kafka_ssl_cafile") or None)
    ctx.check_hostname = True
    if cfg.get("kafka_ssl_certfile"):
        ctx.load_cert_chain(cfg["kafka_ssl_certfile"], cfg.get("kafka_ssl_keyfile") or None,
                            password=cfg.get("kafka_ssl_password") or None)
    return ctx


def _brokers(cfg: dict) -> list[tuple[str, int]]:
    out = []
    for item in str(cfg.get("kafka_bootstrap_servers") or "").split(","):
        item = item.strip()
        if not item:
            continue
        host, _, port = item.rpartition(":")
        out.append((host or item, int(port) if port.isdigit() else 9092))
    return out


def _tls_hint(e: Exception) -> str:
    text = str(e)
    if "CERTIFICATE_VERIFY_FAILED" in text or "unable to get local issuer" in text:
        return ("Сертификат брокера выпущен центром, которого нет в CA-файле. Нажмите «Получить цепочку CA из сертификата» "
                "или загрузите цепочку тестового центра (SberCA Test Ext G2 + SberCA Test Root Ext).")
    if "Hostname mismatch" in text or "doesn't match" in text:
        return "Имя брокера не совпадает с его сертификатом — укажите хосты так, как они записаны в сертификате брокера."
    if "EOF" in text or "reset by peer" in text.lower():
        return ("Соединение оборвалось во время TLS: на этом адресе не TLS-порт Kafka, трафик режет прокси/VPN, "
                "или брокер сбросил соединение без клиентского сертификата.")
    if "alert" in text.lower() and ("certificate" in text.lower() or "handshake" in text.lower()):
        return "Брокер отклонил клиентский сертификат: нет прав у этой учётки (CN) или сертификат не того стенда."
    return ""


def diagnose(cfg: dict, topics: list[str], kafka_check=None) -> list[Step]:
    """Пошаговая проверка. kafka_check(cfg, topics) → {topic: bool} подменяется в тестах."""
    steps: list[Step] = []
    protocol = (cfg.get("kafka_security_protocol") or "PLAINTEXT").upper()
    brokers = _brokers(cfg)
    if not brokers:
        return [Step("Адреса брокеров", False, "Bootstrap servers не заданы")]
    use_tls = protocol in ("SSL", "SASL_SSL")
    ctx = None
    if use_tls:
        if cfg.get("kafka_ssl_certfile"):
            ci = cert_info(cfg["kafka_ssl_certfile"], cfg.get("kafka_ssl_keyfile", ""), cfg.get("kafka_ssl_password", ""))
            steps.append(Step("Клиентский сертификат", ci.ok,
                              f"{ci.subject} · выпущен {ci.issuer} · до {ci.not_after}" if ci.subject else "", ci.error))
            if not ci.ok:
                return steps
        if cfg.get("kafka_ssl_cafile") and not Path(cfg["kafka_ssl_cafile"]).is_file():
            steps.append(Step("CA-файл", False, cfg["kafka_ssl_cafile"], "Файл не найден — загрузите его заново"))
            return steps
        try:
            ctx = _ssl_context(cfg)
        except Exception as e:  # noqa: BLE001
            steps.append(Step("SSL-контекст", False, str(e)[:200]))
            return steps
    reachable = 0
    for host, port in brokers:
        where = f"{host}:{port}"
        t0 = time.monotonic()
        try:
            socket.setdefaulttimeout(DNS_TIMEOUT)
            socket.getaddrinfo(host, port)
        except OSError as e:
            steps.append(Step(f"DNS {host}", False, str(e)[:160], "Имя не резолвится — нужна корпоративная сеть/VPN или проверьте адрес"))
            continue
        finally:
            socket.setdefaulttimeout(None)
        try:
            sock = socket.create_connection((host, port), timeout=TCP_TIMEOUT)
        except OSError as e:
            steps.append(Step(f"TCP {where}", False, str(e)[:160], "Порт недоступен: сетевой доступ (заявка на доступ) или неверный порт"))
            continue
        if not use_tls:
            sock.close()
            steps.append(Step(f"Брокер {where}", True, f"TCP за {int((time.monotonic() - t0) * 1000)} мс"))
            reachable += 1
            continue
        try:
            with ctx.wrap_socket(sock, server_hostname=host) as tls:
                peer = tls.getpeercert() or {}
                issuer = dict(x[0] for x in peer.get("issuer", ())).get("commonName", "")
                steps.append(Step(f"TLS {where}", True, f"{tls.version()} · сертификат брокера от {issuer or '—'}"))
                reachable += 1
        except Exception as e:  # noqa: BLE001
            sock.close()
            steps.append(Step(f"TLS {where}", False, str(e)[:200], _tls_hint(e)))
    if not reachable:
        return steps
    try:
        present = (kafka_check or _kafka_topics)(cfg, topics)
        steps.append(Step("Kafka: метаданные кластера", True, "подключение продюсера установлено"))
        for t in topics:
            steps.append(Step(f"Топик {t}", present.get(t, False), "" if present.get(t) else "не найден или нет прав на запись",
                              "" if present.get(t) else "Проверьте имя топика и права учётки сертификата (CN) на запись"))
    except Exception as e:  # noqa: BLE001
        steps.append(Step("Kafka: метаданные кластера", False, f"{type(e).__name__}: {str(e)[:200]}"))
    return steps


def _kafka_topics(cfg: dict, topics: list[str]) -> dict[str, bool]:
    from kafka import KafkaProducer  # type: ignore
    from agents.kafka_client import KafkaClient
    producer = KafkaProducer(**KafkaClient._build_producer_kwargs(cfg))
    out: dict[str, bool] = {}
    try:
        for t in topics:
            if not t:
                continue
            try:
                out[t] = bool(producer.partitions_for(t))
            except Exception:  # noqa: BLE001 — нет топика или прав: KafkaTimeoutError после max_block_ms
                out[t] = False
        return out
    finally:
        producer.close(timeout=5)


def steps_json(steps: list[Step]) -> list[dict]:
    return [asdict(s) for s in steps]
