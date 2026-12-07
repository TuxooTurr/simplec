"""
Системные эндпоинты: healthz, providers, stats.
"""
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

router = APIRouter()


@router.get("/healthz")
def healthz():
    return {"status": "ok"}


@router.get("/api/system/providers")
def get_providers():
    from agents.llm_client import LLMClient
    providers_raw = LLMClient.get_available_providers()
    result = []
    for p in providers_raw:
        if p.get("status") == "no_key":
            result.append({"id": p["id"], "name": p["name"], "status": "red", "message": p.get("message", "Нет ключа")})
        else:
            hc = LLMClient.health_check(p["id"])
            msg = hc["message"]
            if any(x in msg.lower() for x in ("ssl", "certificate", "certificate_verify_failed")):
                msg = "Ошибка SSL: запустите certs/build_bundle.sh для настройки корпоративных сертификатов"
                hc["status"] = "red"
            result.append({"id": p["id"], "name": p["name"], "status": hc["status"], "message": msg})
    return result


@router.get("/api/system/config")
def get_config():
    from agents.llm_client import LLM_ONLY_BRIDGE, bridge_config, gigachat_only
    cfg = bridge_config()
    # Ключ моста не отдаём — только факт, что он задан.
    bridge = {"id": cfg["id"], "name": cfg["name"], "base_url": cfg["base_url"], "model": cfg["model"],
              "model_source": cfg["model_source"], "env_model": cfg["env_model"],
              "configured": bool(cfg["api_key"])}
    return {"gigachat_only": gigachat_only(), "only_bridge": LLM_ONLY_BRIDGE, "bridge": bridge}


@router.get("/api/system/bridge/models")
def bridge_models():
    """Модели моста GigaCode для выбора в «Настройки → LLM» и текущая выбранная."""
    from agents.llm_client import bridge_config, list_bridge_models
    try:
        models = list_bridge_models()
    except RuntimeError as e:
        raise HTTPException(502, str(e))
    cfg = bridge_config()
    return {"models": models, "model": cfg["model"], "model_source": cfg["model_source"]}


class BridgeModelBody(BaseModel):
    model: str = Field(default="", max_length=200)   # пусто — вернуть модель из shark-corp.env


@router.put("/api/system/bridge/model")
def set_bridge_model(body: BridgeModelBody):
    """Выбрать модель моста для всех вызовов LLM в Shark. Модель проверяется по списку моста —
    опечатка или модель, которой нет в GigaCode, не сохраняется."""
    from agents import llm_client as lc
    model = body.model.strip()
    if model:
        try:
            known = {m["id"] for m in lc.list_bridge_models()}
        except RuntimeError as e:
            raise HTTPException(502, f"Не удалось проверить модель: {e}")
        if model not in known:
            raise HTTPException(400, f"Модель {model} недоступна в мосте. Доступные: {', '.join(sorted(known))}")
    lc.set_bridge_model(model)
    cfg = lc.bridge_config()
    return {"model": cfg["model"], "model_source": cfg["model_source"]}


@router.get("/api/system/stats")
def get_stats():
    try:
        from db.feedback_store import FeedbackStore
        store = FeedbackStore()
        return store.get_stats()
    except Exception:
        return {"total": 0, "positive": 0, "negative": 0}
