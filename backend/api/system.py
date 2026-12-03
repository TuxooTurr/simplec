"""
Системные эндпоинты: healthz, providers, stats.
"""
from fastapi import APIRouter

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
              "configured": bool(cfg["api_key"])}
    return {"gigachat_only": gigachat_only(), "only_bridge": LLM_ONLY_BRIDGE, "bridge": bridge}


@router.get("/api/system/stats")
def get_stats():
    try:
        from db.feedback_store import FeedbackStore
        store = FeedbackStore()
        return store.get_stats()
    except Exception:
        return {"total": 0, "positive": 0, "negative": 0}
