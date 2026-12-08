"""
Универсальный LLM клиент.

С 04.12.2026 (решение владельца) провайдер один — локальный мост GigaCode (BRIDGE_ID): OpenAI-совместимый
API на 127.0.0.1:GIGACODE_BRIDGE_PORT, ключ GIGACODE_BRIDGE_KEY — из ~/.simpletest/shark-corp.env, в интерфейсе
его заводить не нужно. Модель выбирается в «Настройки → LLM-провайдеры» из списка моста (/v1/models) и хранится
в DATA_DIR/llm_bridge.json; не выбрана — GIGACODE_BRIDGE_MODEL, затем BRIDGE_DEFAULT_MODEL. Любой другой id (в том числе сохранённый в браузере «gigachat») уходит в мост.

Код прежних провайдеров сохранён и включается LLM_ONLY_BRIDGE = False: три подключения GigaChat
(GIGA_PROFILES: Giga Личный и Giga Corp по ключу, Giga IFT по клиентскому сертификату) и пользовательские
chat/completions-совместимые провайдеры из настроек.
"""

import base64
import json
import logging
import os
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import List


logger = logging.getLogger(__name__)


# Кэш распакованных PEM: (путь+mtime) -> временный .pem файл
_PEM_CACHE: dict[str, str] = {}


def _gigachat_no_verify() -> bool:
    """Отключена ли проверка серверного сертификата для GigaChat.

    Учитываем и глобальный SSL_NO_VERIFY (общий для всех провайдеров), и
    gigachat-scoped GIGACHAT_NO_VERIFY (сохраняется из формы настроек GigaChat).
    Так «Загрузить модели», «Тест чата» и рабочий чат используют один флаг."""
    for name in ("SSL_NO_VERIFY", "GIGACHAT_NO_VERIFY"):
        if os.environ.get(name, "").lower() in ("1", "true", "yes"):
            return True
    return False


def _resolve_pem_path(path: str) -> str:
    """Возвращает путь к нормальному PEM-файлу.

    Сертификаты СберCA часто выгружаются как .txt, где содержимое — PEM, ещё раз
    завёрнутый в Base64 (одна длинная строка). Такой файл SSL не примет.
    Здесь: если файл уже PEM (`-----BEGIN`), возвращаем как есть; если это
    Base64-обёртка над PEM — декодируем во временный .pem (0600) и отдаём его путь.
    Иначе возвращаем исходный путь (пусть SSL сам ругнётся)."""
    if not path:
        return path
    p = Path(path)
    if not p.is_file():
        return path
    try:
        raw = p.read_bytes()
    except Exception:
        return path
    if b"-----BEGIN" in raw:
        return path  # уже нормальный PEM
    try:
        decoded = base64.b64decode("".join(raw.decode("utf-8", "ignore").split()), validate=True)
    except Exception:
        return path
    if b"-----BEGIN" not in decoded:
        return path

    key = f"{p.resolve()}::{p.stat().st_mtime_ns}"
    cached = _PEM_CACHE.get(key)
    if cached and os.path.exists(cached):
        return cached
    fd, tmp = tempfile.mkstemp(prefix="st_pem_", suffix=".pem")  # mkstemp -> права 0600
    with os.fdopen(fd, "wb") as f:
        f.write(decoded)
    _PEM_CACHE[key] = tmp
    return tmp


def _get_verify(no_verify: bool | None = None, ca: str = ""):
    """SSL verify для httpx: False / путь к CA / SSLContext.

    no_verify: True — не проверять сертификат; None — по SSL_NO_VERIFY (явно заданный CA важнее глобального флага).
    ca: свой CA (путь к PEM); пусто — SSL_CERT_FILE или certifi.
    SSL_MAX_TLS12=1 — потолок TLS 1.2 действует ВСЕГДА, в том числе без проверки сертификата: раньше при
    SSL_NO_VERIFY=1 возвращался голый False, и корпоративный прокси продолжал рвать рукопожатие TLS 1.3.
    """
    if no_verify is None:
        no_verify = os.environ.get("SSL_NO_VERIFY", "").lower() in ("1", "true", "yes") and not ca
    tls12 = os.environ.get("SSL_MAX_TLS12", "").lower() in ("1", "true", "yes")
    if no_verify and not tls12:
        return False
    if ca and not tls12:
        return ca

    import ssl

    env_ca = os.environ.get("SSL_CERT_FILE")
    cafile = ca or (env_ca if (env_ca and os.path.exists(env_ca)) else None)
    try:
        import certifi
        ctx = ssl.create_default_context(cafile=cafile or certifi.where())
    except Exception:
        if no_verify:
            return False
        return cafile or True

    if no_verify:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    if hasattr(ssl, "OP_LEGACY_SERVER_CONNECT"):
        ctx.options |= ssl.OP_LEGACY_SERVER_CONNECT
    if tls12:
        try:
            ctx.maximum_version = ssl.TLSVersion.TLSv1_2
        except AttributeError:
            pass
    return ctx


_RESET_HINT = (
    "Соединение сброшено сетью ([Errno 54] Connection reset by peer) — так корпоративный прокси рвёт TLS 1.3. "
    "Включите «Корпоративный прокси: TLS 1.2» в Настройки → LLM Провайдеры и повторите. "
    "Не помогло — проверьте VPN/прокси до провайдера."
)


def connection_reset_hint(e: BaseException) -> str:
    """Подсказка, если соединение сброшено сетью (ECONNRESET: 54 — macOS, 104 — Linux, 10054 — Windows); иначе ""."""
    msg = str(e).lower()
    chain = [e, getattr(e, "__cause__", None), getattr(e, "__context__", None)]
    codes = {getattr(x, "errno", None) for x in chain if x is not None}
    if codes & {54, 104, 10054} or any(s in msg for s in ("connection reset", "errno 54", "errno 104", "10054", "econnreset")):
        if os.environ.get("SSL_MAX_TLS12", "").lower() in ("1", "true", "yes"):
            return ("Соединение сброшено сетью (Connection reset by peer), хотя TLS 1.2 уже включён. "
                    "Похоже, прокси не пускает к провайдеру — проверьте VPN/прокси или доступ к адресу провайдера.")
        return _RESET_HINT
    return ""


def gigachat_only() -> bool:
    """True — контур ограничен только GigaChat (GIGACHAT_ONLY=1).

    Для продакшн-деплоев в закрытой корпоративной сети, где по политике
    безопасности запрещено подключение сторонних (некорпоративных) LLM —
    см. категорию "LLM" в Руководстве по доступу к внешним ресурсам."""
    return os.environ.get("GIGACHAT_ONLY", "").lower() in ("1", "true", "yes")


def _always_thinking_fixed_sampling(model: str) -> bool:
    """Модели, которые всегда рассуждают и не принимают temperature/top_p (Kimi K3-серия:
    kimi-k3, kimi-k3.1-pro, kimi-k3.1-pro-highspeed — platform.kimi.ai/docs/api/chat)."""
    return model.strip().lower().startswith("kimi-k3")


def _reasoning_eats_completion_budget(model: str) -> bool:
    """Thinking-модели, у которых внутреннее рассуждение расходует тот же completion-бюджет, что и ответ:
    фиксированный max_tokens из Shark заканчивается на рассуждении — finish_reason=length, content пустой
    (Qwen3.6, проверено 27.11.2026 на разборе логов PVS; GLM-5.3-Flash игнорирует флаги отключения рассуждения —
    проверено 08.12.2026). temperature такие модели принимают — снимаем только лимит ответа, бюджет задаёт провайдер."""
    return model.strip().lower().startswith(("qwen3.6", "glm-5.3", "qwen3.8-flash-next"))


def _reasoning_disabled_by_template(model: str) -> bool:
    """Thinking-модели, у которых шлюз GigaCode честно выключает рассуждение флагом шаблона
    chat_template_kwargs={"enable_thinking": false} (Qwen3.8-Flash-Next: reasoning=0, ответ за секунды —
    проверено 08.12.2026). Без флага контент пустой. Лимит ответа при этом сохраняется."""
    return model.strip().lower().startswith("qwen3.8-flash-next")


# ── Единственный провайдер — мост GigaCode ───────────────────────────────────
LLM_ONLY_BRIDGE = True
BRIDGE_ID = "gigacode"
BRIDGE_NAME = "GigaCode (мост)"
BRIDGE_DEFAULT_MODEL = "DeepSeek-V4.1-Flash-1017"   # как DEFAULT_MODEL в scripts/gigacode_bridge.py; Qwen3.6-35B выведена из ростера


def _bridge_model_file():
    from db.paths import DATA_DIR
    return DATA_DIR / "llm_bridge.json"


def saved_bridge_model() -> str:
    """Модель моста, выбранная в «Настройки → LLM». Пусто — не выбиралась."""
    try:
        return str(json.loads(_bridge_model_file().read_text(encoding="utf-8")).get("model", "")).strip()
    except (OSError, ValueError, AttributeError):
        return ""


def set_bridge_model(model: str) -> None:
    """Сохранить выбор модели моста; пустая строка — вернуться к GIGACODE_BRIDGE_MODEL / модели по умолчанию."""
    path = _bridge_model_file()
    model = model.strip()
    if not model:
        path.unlink(missing_ok=True)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps({"model": model}, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)


def bridge_config() -> dict:
    """Мост как chat/completions-провайдер: адрес и ключ — из окружения (shark-corp.env). Модель: выбранная в
    интерфейсе → GIGACODE_BRIDGE_MODEL → BRIDGE_DEFAULT_MODEL; model_source говорит, откуда она взята."""
    port = (os.getenv("GIGACODE_BRIDGE_PORT") or "8001").strip() or "8001"
    env_model = (os.getenv("GIGACODE_BRIDGE_MODEL") or "").strip()
    saved = saved_bridge_model()
    model, source = (saved, "ui") if saved else (env_model, "env") if env_model else (BRIDGE_DEFAULT_MODEL, "default")
    return {
        "id": BRIDGE_ID, "name": BRIDGE_NAME, "base_url": f"http://127.0.0.1:{port}/v1",
        "model": model, "model_source": source, "env_model": env_model or BRIDGE_DEFAULT_MODEL,
        "auth_type": "api_key", "api_key": (os.getenv("GIGACODE_BRIDGE_KEY") or "").strip(),
    }


def list_bridge_models() -> list[dict]:
    """Модели, которые мост реально отдаёт (GET /v1/models → список GigaCode): [{id, description}].
    Ошибка — исключение с понятным текстом: мост не запущен, нет ключа или GigaCode не дал список."""
    import httpx
    cfg = bridge_config()
    if not cfg["api_key"]:
        raise RuntimeError("Нет GIGACODE_BRIDGE_KEY в ~/.simpletest/shark-corp.env — мост не запущен")
    try:
        r = httpx.get(cfg["base_url"] + "/models", headers={"Authorization": f"Bearer {cfg['api_key']}"},
                      timeout=30.0, trust_env=False)
    except httpx.HTTPError as e:
        raise RuntimeError("Мост GigaCode не отвечает. Перезапустите Shark: bash scripts/restart.sh") from e
    if r.status_code >= 400:
        try:
            detail = str(r.json().get("detail", ""))
        except ValueError:
            detail = r.text
        raise RuntimeError(f"Мост вернул {r.status_code}: {detail[:200]}")
    items = (r.json() or {}).get("data") or []
    out = [{"id": str(m.get("id", "")).strip(), "description": str(m.get("description", "") or "").strip()}
           for m in items if isinstance(m, dict) and str(m.get("id", "")).strip()]
    if not out:
        raise RuntimeError("Мост вернул пустой список моделей")
    return out


def bridge_timeout() -> float:
    """Сколько мост ждёт ответ GigaCode (как TIMEOUT в scripts/gigacode_bridge.py)."""
    try:
        return max(30.0, float((os.getenv("GIGACODE_BRIDGE_TIMEOUT") or "300").strip() or "300"))
    except ValueError:
        return 300.0


def bridge_status() -> dict:
    cfg = bridge_config()
    ready = bool(cfg["api_key"])
    return {"id": BRIDGE_ID, "name": BRIDGE_NAME, "status": "ready" if ready else "no_key",
            "message": "OK" if ready else "Не настроено: нет GIGACODE_BRIDGE_KEY в ~/.simpletest/shark-corp.env"}


def resolve_provider(provider_id: str = "") -> str:
    """Провайдер, который реально вызовется: при LLM_ONLY_BRIDGE — всегда мост."""
    if LLM_ONLY_BRIDGE:
        return BRIDGE_ID
    return (provider_id or "gigachat").strip().lower()


def _load_custom_providers() -> list[dict]:
    """Custom LLM providers from CUSTOM_LLM_PROVIDERS JSON env."""
    if gigachat_only() or LLM_ONLY_BRIDGE:
        return []
    raw = os.getenv("CUSTOM_LLM_PROVIDERS", "[]")
    try:
        data = json.loads(raw)
    except Exception:
        return []
    if not isinstance(data, list):
        return []
    result: list[dict] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        provider_id = str(item.get("id", "")).strip().lower()
        if not provider_id.startswith("custom_"):
            continue
        result.append(item)
    return result


def _get_custom_provider(provider_id: str) -> dict | None:
    provider_id = provider_id.lower()
    if provider_id == BRIDGE_ID:
        return bridge_config()
    for cfg in _load_custom_providers():
        if str(cfg.get("id", "")).lower() == provider_id:
            return cfg
    return None


def _env(name: str, default: str = "") -> str:
    return str(os.getenv(name, default) or "").strip()


def _gigachat_ssl_context(ca_cert: str, no_verify: bool):
    """SSLContext для GigaChat SDK с потолком TLS 1.2 — лечит 'Connection reset by
    peer' от старых BIG IP, которые не умеют TLS 1.3 и рвут рукопожатие."""
    import ssl

    try:
        import certifi
        ctx = ssl.create_default_context(cafile=ca_cert or certifi.where())
    except Exception:
        ctx = ssl.create_default_context()

    if no_verify and not ca_cert:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    if hasattr(ssl, "OP_LEGACY_SERVER_CONNECT"):
        ctx.options |= ssl.OP_LEGACY_SERVER_CONNECT
    try:
        ctx.maximum_version = ssl.TLSVersion.TLSv1_2
    except AttributeError:
        pass
    return ctx


# ── Три подключения GigaChat ─────────────────────────────────────────────────
# Личный и Corp — публичный API по ключу (OAuth-токен через ngw), разница только в scope.
# IFT — стенд по клиентскому сертификату (mTLS); id "gigachat" исторический: так он назывался,
# когда подключение было одно, и так сохранён в настройках (gigachat_*) и в коде вызова.

GIGA_PUBLIC_URL = "https://gigachat.devices.sberbank.ru/api/v1"
GIGA_IFT_URL = "https://gigachat-ift.sberdevices.delta.sbrf.ru/api/v1"
GIGA_CORP_SCOPES = ("GIGACHAT_API_CORP", "GIGACHAT_API_B2B")

GIGA_PROFILES: dict[str, dict] = {
    "gigachat_pers": {"name": "Giga Личный", "env": "GIGACHAT_PERS", "auth": "api_key", "scope": "GIGACHAT_API_PERS"},
    "gigachat_corp": {"name": "Giga Corp", "env": "GIGACHAT_CORP", "auth": "api_key", "scope": "GIGACHAT_API_CORP"},
    "gigachat":      {"name": "Giga IFT", "env": "GIGACHAT", "auth": "certificate"},
}


def _giga_profile(provider_id: str) -> dict:
    prof = GIGA_PROFILES.get((provider_id or "gigachat").lower())
    if not prof:
        raise ValueError(f"Неизвестное подключение GigaChat: {provider_id}")
    return prof


def _giga_key_scope(prof: dict, credentials: str = "", scope: str = "") -> tuple[str, str]:
    """Ключ и scope подключения по ключу: из формы, иначе из сохранённых настроек."""
    key = (credentials or _env(prof["env"] + "_AUTH_KEY")).strip()
    if not key:
        raise ValueError(f"Не задан ключ авторизации {prof['name']}")
    if prof["scope"] == "GIGACHAT_API_PERS":
        return key, "GIGACHAT_API_PERS"
    sc = (scope or _env(prof["env"] + "_SCOPE") or prof["scope"]).strip().upper()
    return key, sc if sc in GIGA_CORP_SCOPES else prof["scope"]


def _giga_sdk(credentials: str, scope: str, model: str = "", timeout: float | None = None):
    """SDK GigaChat для публичного API по ключу. Клиентский сертификат IFT сюда не передаётся."""
    from gigachat import GigaChat
    kwargs = {"credentials": credentials, "scope": scope, "base_url": GIGA_PUBLIC_URL,
              **_gigachat_tls_kwargs(client_cert=False)}
    auth_url = _env("GIGACHAT_AUTH_URL", "https://ngw.devices.sberbank.ru:9443/api/v2/oauth")
    if auth_url:
        kwargs["auth_url"] = auth_url
    if model:
        kwargs["model"] = model
    if timeout:
        kwargs["timeout"] = timeout
    return GigaChat(**kwargs)


def _gigachat_tls_kwargs(client_cert: bool = True) -> dict:
    """Translate shared env/cert settings into kwargs accepted by gigachat SDK."""
    kwargs: dict = {}
    explicit_ca = _env("GIGACHAT_CA_CERT_PATH")
    global_ca = _env("SSL_CERT_FILE")
    ca_cert = explicit_ca or (global_ca if global_ca and os.path.exists(global_ca) else "")
    no_verify = os.environ.get("SSL_NO_VERIFY", "").lower() in ("1", "true", "yes")

    if os.environ.get("SSL_MAX_TLS12", "").lower() in ("1", "true", "yes"):
        # Явный SSLContext доходит и до auth-, и до chat-клиента GigaChat SDK
        # (verify_ssl_certs/ca_bundle_file при заданном ssl_context игнорируются).
        # Проверка — как без потолка: есть CA — проверяем по нему, нет — не проверяем (сертификат Сбера
        # не из certifi; иначе включённый по умолчанию TLS 1.2 сломал бы GigaChat).
        kwargs["ssl_context"] = _gigachat_ssl_context(ca_cert, no_verify or not ca_cert)
    elif ca_cert:
        kwargs["ca_bundle_file"] = ca_cert
        kwargs["verify_ssl_certs"] = True
    else:
        # Preserve the previous project behavior for GigaChat: local/corp setups
        # often rely on disabled verification unless a CA bundle is configured.
        kwargs["verify_ssl_certs"] = False

    if not client_cert:
        return kwargs
    cert_file = _env("GIGACHAT_CLIENT_CERT_PATH")
    key_file = _env("GIGACHAT_CLIENT_KEY_PATH")
    if cert_file:
        kwargs["cert_file"] = cert_file
    if key_file:
        kwargs["key_file"] = key_file
    return kwargs


def list_gigachat_models(
    provider: str = "gigachat",
    base_url: str = "",
    client_cert_path: str = "",
    client_key_path: str = "",
    ca_cert_path: str = "",
    no_verify: bool | None = None,
    credentials: str = "",
    scope: str = "",
) -> list[str]:
    """Список моделей подключения GigaChat (`GET /models`) — «дозвониться» до выбора модели.
    Пустые аргументы берутся из сохранённых настроек (env). IFT — прямой httpx (mTLS) на свой стенд,
    Личный и Corp — OAuth-токен по ключу через SDK. Возвращает id моделей, отсортированные."""
    import httpx

    prof = _giga_profile(provider)
    auth_type = prof["auth"]
    base_url = (base_url or _env("GIGACHAT_BASE_URL", GIGA_IFT_URL)).rstrip("/") if auth_type == "certificate" else GIGA_PUBLIC_URL
    ca = ca_cert_path or _env("GIGACHAT_CA_CERT_PATH")
    if no_verify is None:
        no_verify = _gigachat_no_verify()

    logger.info("GigaChat /models: base_url=%s auth_type=%s no_verify=%s", base_url, auth_type, no_verify)

    def _extract(data) -> list[str]:
        items = data.get("data", data) if isinstance(data, dict) else data
        out = [str(m.get("id")) for m in items if isinstance(m, dict) and m.get("id")]
        return sorted(set(out))

    if auth_type == "certificate":
        cert_file = client_cert_path or _env("GIGACHAT_CLIENT_CERT_PATH")
        key_file = client_key_path or _env("GIGACHAT_CLIENT_KEY_PATH")
        if not cert_file:
            raise ValueError("Не указан путь к клиентскому сертификату")
        cert_file = _resolve_pem_path(cert_file)
        key_file = _resolve_pem_path(key_file)
        verify = _get_verify(no_verify or None, _resolve_pem_path(ca) if ca else "")
        cert = (cert_file, key_file) if key_file else cert_file
        with httpx.Client(timeout=30.0, verify=verify, cert=cert) as c:
            r = c.get(base_url + "/models", headers={"Content-Type": "application/json"})
            r.raise_for_status()
            return _extract(r.json())

    # api_key: получить токен через SDK и дёрнуть список моделей
    key, sc = _giga_key_scope(prof, credentials, scope)
    models = _giga_sdk(key, sc).get_models()
    return sorted({str(getattr(m, "id_", getattr(m, "id", ""))) for m in models.data if getattr(m, "id_", getattr(m, "id", ""))})


def probe_gigachat_chat(
    model: str,
    provider: str = "gigachat",
    base_url: str = "",
    client_cert_path: str = "",
    client_key_path: str = "",
    ca_cert_path: str = "",
    no_verify: bool | None = None,
    credentials: str = "",
    scope: str = "",
    prompt: str = "ping",
) -> str:
    """Пробный чат к стенду GigaChat теми же параметрами, что и «Загрузить модели».

    Используется кнопкой «Тест чата» до сохранения настроек: источник — живая форма,
    а не os.environ. Возвращает текст ответа модели (или бросает исключение).
    Пустые аргументы берутся из сохранённых настроек (env)."""
    import httpx

    prof = _giga_profile(provider)
    auth_type = prof["auth"]
    base_url = (base_url or _env("GIGACHAT_BASE_URL", GIGA_IFT_URL)).rstrip("/") if auth_type == "certificate" else GIGA_PUBLIC_URL
    model = (model or _env(prof["env"] + "_MODEL", "GigaChat")).strip()
    if not base_url:
        raise ValueError("Не указан base_url стенда")
    if not model:
        raise ValueError("Не выбрана модель")
    if no_verify is None:
        no_verify = _gigachat_no_verify()

    logger.info("GigaChat test-chat: base_url=%s model=%s auth_type=%s no_verify=%s",
                base_url, model, auth_type, no_verify)

    payload = {"model": model, "messages": [{"role": "user", "content": prompt}], "max_tokens": 8}

    if auth_type == "certificate":
        cert_file = client_cert_path or _env("GIGACHAT_CLIENT_CERT_PATH")
        key_file = client_key_path or _env("GIGACHAT_CLIENT_KEY_PATH")
        if not cert_file:
            raise ValueError("Не указан путь к клиентскому сертификату")
        cert_file = _resolve_pem_path(cert_file)
        key_file = _resolve_pem_path(key_file)
        ca = ca_cert_path or _env("GIGACHAT_CA_CERT_PATH")
        verify = _get_verify(no_verify or None, _resolve_pem_path(ca) if ca else "")
        cert = (cert_file, key_file) if key_file else cert_file
        with httpx.Client(timeout=60.0, verify=verify, cert=cert) as c:
            r = c.post(base_url + "/chat/completions", json=payload,
                       headers={"Content-Type": "application/json"})
            r.raise_for_status()
            data = r.json()
        return str(data["choices"][0]["message"]["content"])

    # api_key: через SDK (OAuth-токен), модель из формы.
    from gigachat.models import Chat, Messages
    key, sc = _giga_key_scope(prof, credentials, scope)
    resp = _giga_sdk(key, sc, model).chat(Chat(model=model, messages=[Messages(role="user", content=prompt)], max_tokens=8))
    return str(resp.choices[0].message.content)


def _builtin_status(provider_id: str) -> dict:
    """Return readiness without making a network request."""
    prof = GIGA_PROFILES.get(provider_id)
    if not prof:
        return {"id": provider_id, "name": provider_id, "status": "no_key", "message": "Неизвестный провайдер"}
    missing = []
    if not _env(prof["env"] + "_MODEL"):
        missing.append("модель")
    if prof["auth"] == "api_key" and not _env(prof["env"] + "_AUTH_KEY"):
        missing.append("ключ авторизации")
    if prof["auth"] == "certificate":
        if not _env("GIGACHAT_BASE_URL"):
            missing.append("URL стенда")
        if not _env("GIGACHAT_CLIENT_CERT_PATH"):
            missing.append("клиентский сертификат")
    return {
        "id": provider_id,
        "name": prof["name"],
        "status": "ready" if not missing else "no_key",
        "message": "OK" if not missing else "Не настроено: " + ", ".join(missing),
    }


@dataclass
class Message:
    role: str
    content: str


@dataclass
class LLMResponse:
    content: str
    model: str = ""
    usage: dict = None
    finish_reason: str = "stop"

    def __post_init__(self):
        if self.usage is None:
            self.usage = {}


class LLMClient:
    # Встроенные провайдеры — три подключения GigaChat (GIGA_PROFILES).
    # DeepSeek и прочие подключаются пользователем как custom (OpenAI-совместимый эндпоинт).
    BUILTIN_PROVIDERS = list(GIGA_PROFILES)
    SUPPORTED_PROVIDERS = BUILTIN_PROVIDERS

    def __init__(self, provider: str = "", timeout: float | None = None):
        """timeout — переопределение HTTP-таймаута клиента (сек). По умолчанию — старые
        значения per-provider (120с GigaChat / 180с custom). Используется, например,
        в model-bench: локальные/однопоточные модели могут быть заняты чужим запросом
        и отвечать заметно дольше обычного чата."""
        self.provider = resolve_provider(provider)
        self.custom_config = None
        self._timeout_override = timeout
        if self.provider not in self.BUILTIN_PROVIDERS:
            self.custom_config = _get_custom_provider(self.provider)
            if not self.custom_config:
                raise ValueError(
                    "Unknown provider: " + self.provider +
                    ". Built-in: " + ", ".join(self.BUILTIN_PROVIDERS) +
                    ". Custom providers must be configured in Settings."
                )
        self._init_client()

    def _init_client(self):
        if self.provider in GIGA_PROFILES:
            self._init_gigachat()
        else:
            self._init_custom()

    def _init_gigachat(self):
        prof = _giga_profile(self.provider)
        self.auth_type = prof["auth"]
        self.model = _env(prof["env"] + "_MODEL", "GigaChat") or "GigaChat"
        self.base_url = (_env("GIGACHAT_BASE_URL", GIGA_IFT_URL) if self.auth_type == "certificate" else GIGA_PUBLIC_URL).rstrip("/")

        # Certificate (mTLS): ходим НАПРЯМУЮ по httpx, как рабочий curl — без SDK и без OAuth.
        # SDK в ряде версий даже в cert-режиме пытается получить токен; прямой путь надёжнее.
        if self.auth_type == "certificate":
            import httpx
            cert_file = _env("GIGACHAT_CLIENT_CERT_PATH")
            key_file = _env("GIGACHAT_CLIENT_KEY_PATH")
            if not cert_file:
                raise ValueError("GIGACHAT_CLIENT_CERT_PATH not found for certificate auth")
            # .txt с Base64-PEM (СберCA) автоматически распаковываются в нормальный PEM
            cert_file = _resolve_pem_path(cert_file)
            key_file = _resolve_pem_path(key_file)
            ca = _resolve_pem_path(_env("GIGACHAT_CA_CERT_PATH"))
            no_verify = _gigachat_no_verify()
            # SSL_NO_VERIFY / GIGACHAT_NO_VERIFY / SSL_MAX_TLS12 / CA учитываются.
            # Порядок как в list_gigachat_models — чат и /models ходят одинаково.
            verify = _get_verify(no_verify or None, ca or "")
            cert = (cert_file, key_file) if key_file else cert_file
            logger.info(
                "GigaChat init (certificate): base_url=%s model=%s no_verify=%s ca=%s",
                self.base_url, self.model, no_verify, bool(ca),
            )
            self._giga_http = httpx.Client(timeout=self._timeout_override or 120.0, verify=verify, cert=cert)
            self.client = None
            return

        # API key (Личный / Corp): через SDK (OAuth-токен), scope — по подключению.
        key, scope = _giga_key_scope(prof)
        logger.info("GigaChat init (%s): model=%s scope=%s", self.provider, self.model, scope)
        self.client = _giga_sdk(key, scope, self.model, self._timeout_override or 120.0)

    def _init_custom(self):
        import httpx
        cfg = self.custom_config or {}
        self.base_url = str(cfg.get("base_url", "")).rstrip("/")
        self.model = str(cfg.get("model", "")).strip()
        self.auth_type = str(cfg.get("auth_type", "api_key")).strip() or "api_key"
        self.api_key = str(cfg.get("api_key", "")).strip()
        if self.auth_type not in ("api_key", "certificate"):
            raise ValueError("Custom LLM auth_type must be api_key or certificate")
        if not self.base_url:
            raise ValueError("Custom LLM base_url is empty")
        if not self.model:
            raise ValueError("Custom LLM model is empty")
        if self.auth_type == "api_key" and not self.api_key:
            raise ValueError("Custom LLM API key is empty")

        ca_path = str(cfg.get("ca_cert_path", "")).strip()
        verify = _get_verify(None, _resolve_pem_path(ca_path) if ca_path else "")
        client_cert = _resolve_pem_path(str(cfg.get("client_cert_path", "")).strip())
        client_key = _resolve_pem_path(str(cfg.get("client_key_path", "")).strip())
        if self.auth_type == "certificate" and not client_cert:
            raise ValueError("Custom LLM client certificate path is empty")
        cert = (client_cert, client_key) if client_cert and client_key else (client_cert or None)
        # Модели с обязательным рассуждением отвечают дольше: длинный документ QA не должен обрываться таймаутом.
        default_timeout = 600.0 if _always_thinking_fixed_sampling(self.model) else 180.0
        if self.provider == BRIDGE_ID:
            # Мост сам ждёт GigaCode GIGACODE_BRIDGE_TIMEOUT (300 с) и отвечает 504 с понятным текстом. Клиент с
            # прежними 180 с обрывал длинный ответ thinking-модели раньше моста — ReadTimeout на больших промтах ТМ.
            default_timeout = max(default_timeout, bridge_timeout() + 30.0)
        # Локальный мост на 127.0.0.1 не должен уходить в прокси из переменных окружения,
        # иначе проверки статуса и запросы к нему падают или висят до таймаута.
        loopback = self.base_url.startswith(("http://127.0.0.1", "http://localhost",
                                             "https://127.0.0.1", "https://localhost"))
        self.client = httpx.Client(timeout=self._timeout_override or default_timeout, verify=verify, cert=cert,
                                   trust_env=not loopback)

    def chat(self, messages: List[Message],
             temperature: float = 0.7,
             max_tokens: int = 4000,
             model: str = "") -> LLMResponse:
        if self.provider in GIGA_PROFILES:
            return self._chat_gigachat(messages, temperature, max_tokens, model)
        return self._chat_custom(messages, temperature, max_tokens, model)

    def chat_continued(
        self,
        messages: List[Message],
        *,
        temperature: float = 0.7,
        max_tokens: int = 4000,
        max_continuations: int = 3,
        continuation_instruction: str = (
            "Продолжи точно с того места, где текст оборвался. "
            "НЕ повторяй уже написанное — только продолжение."
        ),
        model: str = "",
    ) -> LLMResponse:
        """chat() с автоматическим бесшовным продолжением при обрыве по лимиту токенов.

        Раньше в разных генераторах обрыв ответа либо был не виден пользователю
        (текст просто заканчивался на середине), либо чинился вручную и по-разному
        в каждом месте. Здесь — один общий, переиспользуемый механизм:
        - finish_reason == "length" (обрыв по лимиту) → продолжаем диалог обычным
          ходом (ответ модели как assistant-реплика + новая user-реплика с просьбой
          продолжить), склеиваем текст. До max_continuations раз.
        - Пустой ответ при finish_reason != "length" — это не обрыв, а деградация
          модели (см. run_model_batch/generate_case_markdown) — там нужен СВЕЖИЙ
          повтор, а не продолжение; это чинится в местах, где уже есть своя
          обработка, здесь не трогаем, чтобы не путать два разных случая.

        Не годится там, где сырое поведение модели — сам измеряемый результат
        (например, тестовые прогоны в model_bench) — там обрыв должен быть виден.
        """
        response = self.chat(messages, temperature=temperature, max_tokens=max_tokens, model=model)
        text = response.content
        last = response
        history = list(messages)
        for _ in range(max_continuations):
            if last.finish_reason != "length":
                break
            history = history + [
                Message(role="assistant", content=last.content),
                Message(role="user", content=continuation_instruction),
            ]
            cont = self.chat(history, temperature=temperature, max_tokens=max_tokens, model=model)
            if not cont.content.strip():
                # Пусто при length — модель израсходовала лимит на рассуждение, невидимое клиенту
                # (reasoning_content до нас не доходит). Это случайность, а не конец текста:
                # один свежий повтор того же хода вместо немедленной сдачи.
                cont = self.chat(history, temperature=temperature, max_tokens=max_tokens, model=model)
                if not cont.content.strip():
                    break
            text = text + cont.content
            last = cont
        return LLMResponse(content=text, model=last.model, usage=last.usage, finish_reason=last.finish_reason)

    def _chat_gigachat(self, messages, temperature, max_tokens, model_override: str = ""):
        model = model_override or self.model
        # Certificate (mTLS): прямой POST /chat/completions по httpx (как curl), без SDK/OAuth.
        if self.auth_type == "certificate":
            payload = {
                "model": model,
                "messages": [{"role": m.role, "content": m.content} for m in messages],
            }
            if temperature is not None:
                payload["temperature"] = temperature
            if max_tokens:
                payload["max_tokens"] = max_tokens
            resp = self._giga_http.post(
                self.base_url + "/chat/completions",
                json=payload,
                headers={"Content-Type": "application/json"},
            )
            resp.raise_for_status()
            data = resp.json()
            choice = data["choices"][0]
            return LLMResponse(
                content=choice["message"]["content"],
                model=data.get("model", model),
                usage=data.get("usage", {}),
                finish_reason=str(choice.get("finish_reason") or "stop"),
            )

        import time
        from gigachat.models import Chat, Messages
        chat = Chat(
            model=model,
            messages=[Messages(role=m.role, content=m.content) for m in messages],
            temperature=temperature,
            max_tokens=max_tokens
        )
        transient = ("peer closed", "incomplete chunked", "remoteprotocol",
                     "remote protocol", "connection reset", "server disconnected",
                     "incomplete read", "chunked encoding")
        last_err = None
        for attempt in range(3):
            try:
                response = self.client.chat(chat)
                usage = response.usage
                return LLMResponse(
                    content=response.choices[0].message.content,
                    model=response.model,
                    usage={
                        "prompt_tokens": usage.prompt_tokens,
                        "completion_tokens": usage.completion_tokens,
                        "total_tokens": usage.total_tokens,
                    } if usage else {},
                    finish_reason=str(response.choices[0].finish_reason or "stop"),
                )
            except Exception as e:
                emsg = str(e).lower()
                if any(x in emsg for x in transient):
                    last_err = e
                    if attempt < 2:
                        time.sleep(1.5 * (attempt + 1))
                        continue
                raise
        raise last_err

    def _custom_headers(self) -> dict:
        headers = {"Content-Type": "application/json"}
        if self.auth_type == "api_key":
            headers["Authorization"] = "Bearer " + self.api_key
        return headers

    def _chat_custom(self, messages, temperature, max_tokens, model_override: str = ""):
        model = model_override or self.model
        payload = {
            "model": model,
            "messages": [{"role": m.role, "content": m.content} for m in messages],
            "temperature": temperature,
            "max_tokens": max_tokens,
            "stream": False,
        }
        if _always_thinking_fixed_sampling(model):
            # Kimi K3: temperature зафиксирована (любое значение → ошибка API), а рассуждение
            # (reasoning_content) расходует тот же лимит, что и ответ. Лимиты Shark в 1500–4000
            # оставили бы ответ пустым — берём лимит провайдера по умолчанию (131 072).
            payload.pop("temperature")
            payload.pop("max_tokens")
        elif _reasoning_disabled_by_template(model):
            # Qwen3.8-Flash-Next: рассуждение выключается флагом шаблона — лимит ответа оставляем.
            payload["chat_template_kwargs"] = {"enable_thinking": False}
        elif _reasoning_eats_completion_budget(model):
            payload.pop("max_tokens")
        import time
        # Ретраи как у GigaChat-пути: моргание шлюза (502/503/504) и обрывы соединения лечатся повтором.
        transient = ("peer closed", "incomplete chunked", "remoteprotocol", "remote protocol",
                     "connection reset", "server disconnected", "incomplete read", "chunked encoding")
        last_err: Exception | None = None
        for attempt in range(3):
            try:
                response = self.client.post(
                    self.base_url + "/chat/completions",
                    json=payload,
                    headers=self._custom_headers(),
                )
                response.raise_for_status()
                data = response.json()
                choice = data["choices"][0]
                content = choice.get("message", {}).get("content") or choice.get("text", "")
                return LLMResponse(
                    content=content,
                    model=data.get("model", model_override or self.model),
                    usage=data.get("usage", {}),
                    finish_reason=str(choice.get("finish_reason") or "stop"),
                )
            except Exception as e:
                emsg = str(e).lower()
                if any(x in emsg for x in transient) or "server error '50" in emsg:
                    last_err = e
                    if attempt < 2:
                        time.sleep(1.5 * (attempt + 1))
                        continue
                raise
        raise last_err

    # ========================================================
    # ERROR CLASSIFIER — friendly messages for LLM errors
    # ========================================================
    @staticmethod
    def is_transient(e: BaseException) -> bool:
        """Обрыв, который лечится повтором того же запроса: таймаут, разрыв соединения, 429, 5xx шлюза или моста.
        Авторизация, квота, переполнение контекста и ошибки самих данных — не транзиентные."""
        try:
            import httpx
            if isinstance(e, httpx.TimeoutException | httpx.TransportError):
                return True
            if isinstance(e, httpx.HTTPStatusError):
                code = e.response.status_code
                return code == 429 or code >= 500
        except ImportError:   # pragma: no cover — httpx есть всегда
            pass
        if isinstance(e, TimeoutError | ConnectionError):
            return True
        msg = str(e).lower()
        if any(x in msg for x in ("context_length", "context length", "too many tokens", "401", "403", "402",
                                  "unauthorized", "forbidden", "quota", "insufficient", "invalid api key")):
            return False
        return any(x in msg for x in ("timeout", "timed out", "не ответил за", "connection reset", "connection refused",
                                      "connection error", "peer closed", "server disconnected", "remoteprotocol",
                                      "remote protocol", "incomplete chunked", "incomplete read", "chunked encoding",
                                      "429", "too many requests", "rate limit", "502", "503", "504",
                                      "bad gateway", "service unavailable", "gateway timeout"))

    @staticmethod
    def classify_error(e: Exception) -> tuple[bool, str]:
        """Returns (is_llm_error, friendly_russian_message)."""
        msg = str(e).lower()
        hint = connection_reset_hint(e)
        if hint:
            return True, hint
        if "402" in msg or "payment" in msg or "quota" in msg or "insufficient" in msg or "balance" in msg:
            return True, "Ой! Закончились средства или квота у LLM-провайдера. Пополните баланс или смените провайдера в настройках."
        if "401" in msg or "403" in msg or "unauthorized" in msg or "forbidden" in msg or "authentication" in msg or "invalid api key" in msg:
            return True, "Ой! Ошибка авторизации LLM-провайдера. Проверьте API-ключ или смените провайдера в настройках."
        if "429" in msg or "rate limit" in msg or "too many requests" in msg or "ratelimit" in msg:
            return True, "Ой! Превышен лимит запросов к LLM-провайдеру. Подождите немного или смените провайдера."
        if any(x in msg for x in ("context_length_exceeded", "maximum context length", "context length",
                                   "too many tokens", "превышена максимальная длина", "превышен лимит токенов")):
            return True, "Ой! Промпт + транскрибация не помещаются в контекст модели. Сократите текст или смените модель на другую с большим контекстом."
        if ("ssl" in msg or "certificate" in msg or "certificate_verify_failed" in msg
                or "unexpected_eof" in msg or "eof occurred" in msg):
            return True, (
                "Ошибка SSL (корпоративный прокси). Быстрый способ: добавьте SSL_NO_VERIFY=1 в файл .env. "
                "Или запустите certs/build_bundle.sh и перезапустите сервер. "
                "Если ошибка повторяется — добавьте SSL_MAX_TLS12=1 в .env."
            )
        if any(x in msg for x in ("connectionerror", "connection refused", "connection error",
                                   "econnrefused", "timeout", "timed out", "read timeout",
                                   "connect timeout", "connection reset",
                                   "peer closed connection", "incomplete chunked read",
                                   "remoteprotocol", "remote protocol", "server disconnected",
                                   "chunked encoding", "incomplete read")):
            return True, "Ой! Не удалось подключиться к LLM-провайдеру. Проверьте настройки соединения или смените провайдера."
        if "500" in msg or "502" in msg or "503" in msg or "504" in msg or "bad gateway" in msg or "service unavailable" in msg:
            return True, "Ой! LLM-провайдер временно недоступен. Попробуйте позже или смените провайдера."
        return False, str(e)

    # ========================================================
    # HEALTH CHECK
    # ========================================================
    @staticmethod
    def health_check(provider_id: str) -> dict:
        """
        Returns: {"status": "green"|"yellow"|"red", "message": "..."}
        """
        provider_id = resolve_provider(provider_id)
        try:
            if provider_id == BRIDGE_ID:
                status = bridge_status()
                if status["status"] != "ready":
                    return {"status": "red", "message": status["message"]}
            if provider_id in LLMClient.BUILTIN_PROVIDERS:
                status = _builtin_status(provider_id)
                if status["status"] != "ready":
                    return {"status": "red", "message": status["message"]}
                response = LLMClient(provider_id).chat([Message(role="user", content="ping")], max_tokens=5)
                if response.content is not None:
                    return {"status": "green", "message": "OK"}
                return {"status": "yellow", "message": "Пустой ответ"}

            cfg = _get_custom_provider(provider_id)
            if cfg:
                client = LLMClient(provider_id)
                response = client.chat([Message(role="user", content="ping")], max_tokens=5)
                if response.content is not None:
                    return {"status": "green", "message": "OK"}
                return {"status": "yellow", "message": "Пустой ответ"}

            return {"status": "red", "message": "Неизвестный провайдер"}

        except Exception as e:
            errmsg = str(e)
            lower = errmsg.lower()
            hint = connection_reset_hint(e)
            if hint:
                return {"status": "red", "message": hint}
            if "402" in errmsg or "payment" in lower or "quota" in lower or "balance" in lower:
                return {"status": "yellow", "message": "Нет средств (402) — пополните баланс"}
            if "429" in errmsg or "rate limit" in lower or "too many requests" in lower:
                return {"status": "yellow", "message": "Rate limit (429)"}
            if "401" in errmsg or "403" in errmsg or "unauthorized" in lower:
                return {"status": "red", "message": "Ошибка авторизации"}
            return {"status": "red", "message": errmsg[:80]}

    @staticmethod
    def get_available_providers():
        """
        Returns built-in providers plus user-configured custom providers.
        Built-in providers are shown always with connection readiness.
        """
        if LLM_ONLY_BRIDGE:
            return [bridge_status()]
        providers = []

        for provider_id in GIGA_PROFILES:
            providers.append(_builtin_status(provider_id))

        for cfg in _load_custom_providers():
            provider_id = str(cfg.get("id", "")).strip().lower()
            name = str(cfg.get("name", "")).strip() or provider_id
            base_url = str(cfg.get("base_url", "")).strip()
            model = str(cfg.get("model", "")).strip()
            auth_type = str(cfg.get("auth_type", "api_key")).strip() or "api_key"
            api_key = str(cfg.get("api_key", "")).strip()
            client_cert = str(cfg.get("client_cert_path", "")).strip()
            ready = bool(
                base_url
                and model
                and (
                    (auth_type == "api_key" and api_key)
                    or (auth_type == "certificate" and client_cert)
                )
            )
            missing = []
            if not base_url:
                missing.append("URL")
            if not model:
                missing.append("модель")
            if auth_type == "api_key" and not api_key:
                missing.append("API key")
            if auth_type == "certificate" and not client_cert:
                missing.append("клиентский сертификат")
            providers.append({
                "id": provider_id,
                "name": name,
                "status": "ready" if ready else "no_key",
                "message": "OK" if ready else "Не настроено: " + ", ".join(missing),
            })

        return providers
