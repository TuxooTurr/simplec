"""Генератор ТМ на больших моделях (07.12.2026): порции карты и проверки, релевантные фрагменты требований,
файлы к ответам на вопросы и автодозапуск этапа с чекпоинта после обрыва вызова модели."""
import asyncio
import json
import re
import uuid

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import backend.api.tm_gen as T
from agents import tm_pipeline as tm
from agents.llm_client import LLMClient, bridge_timeout
from backend.api.auth import require_user


# ── Мок модели: ответ по метке [[TM:…]], журнал промтов, обрыв по заказу ─────

class _Resp:
    def __init__(self, content):
        self.content, self.finish_reason = content, "stop"


class FakeLLM:
    def __init__(self, fail_on: dict | None = None, plan_pages: int = 1, rows_per_page: int = 3):
        self.prompts: list[str] = []
        self.calls: dict[str, int] = {}
        self.fail_on = dict(fail_on or {})      # {"CASE": 3} — третий вызов CASE обрывается таймаутом (один раз)
        self.plan_pages, self.rows = plan_pages, rows_per_page

    def chat_continued(self, messages, **_):
        prompt = messages[0].content
        kind = re.match(r"\[\[TM:(\w+)\]\]", prompt).group(1)
        self.calls[kind] = self.calls.get(kind, 0) + 1
        self.prompts.append(prompt)
        if self.fail_on.get(kind) == self.calls[kind]:
            self.fail_on.pop(kind)
            raise httpx.ReadTimeout("timed out")
        return _Resp(json.dumps(getattr(self, kind.lower())(prompt), ensure_ascii=False))

    def plan(self, prompt):
        part = re.search(r"ПОРЦИЯ ТРЕБОВАНИЙ (\d+)", prompt)
        tag = f"p{part.group(1) if part else 1}"
        known = prompt.split("=== УЖЕ В КАРТЕ", 1)[1] if "УЖЕ В КАРТЕ" in prompt else ""
        page = len(re.findall(rf"^- \[W\].* {tag} стр", known, re.M)) // self.rows
        rows = [{"scenario": "Создать инцидент", "type": "Позитивные сценарии", "name": f"[W][Фича] Создание. {tag} стр{page} №{i}",
                 "platform": "W", "checks": "проверка", "steps": 4} for i in range(self.rows)]
        return {"section": ["Инциденты"], "folders": ["Создать инцидент"], "scenarios": rows,
                "coverage": [{"item": "Создание", "cases": [rows[0]["name"]]}],
                "questions": [{"unknown": "Метод", "where": "API", "question": "Какой метод создаёт инцидент?"}],
                "contradictions": [], "more": page + 1 < self.plan_pages}

    def case(self, prompt):
        name = re.search(r"Кейс: (.*)", prompt).group(1)
        return {"name": name, "objective": "Цель", "precondition": "1. AT_данные", "system": "", "labels": [],
                "steps": [{"action": "Открыть раздел", "test_data": "", "ui": "Открыт", "api": "", "db": ""}]}

    fix = case

    def review(self, prompt):
        first = re.search(r"=== НАБОР ===\n\[(\d+)\] (.*)", prompt)
        return {"verdict": "fixes", "remarks": [{"what": f"Замечание к {first.group(1)}", "where": "", "fix": "исправить",
                                                 "case": first.group(2)}],
                "questions": [{"question": "Кто создаёт инцидент?", "priority": "блокирует"}]}


# ── Порции и фрагменты ───────────────────────────────────────────────────────

def test_split_text_держит_лимит_и_не_теряет_текст():
    text = "\n\n".join(f"Абзац {i}. " + "слово " * 300 for i in range(40))
    parts = tm.split_text(text, 5000)
    assert len(parts) > 1 and all(len(p) <= 5000 for p in parts)
    assert "".join(parts) == text


def test_fit_text_берёт_фрагмент_по_теме_строки_из_хвоста():
    filler = "\n\n".join(f"Раздел {i}. Общие сведения о системе и её окружении." * 20 for i in range(60))
    text = filler + "\n\nМетод POST /api/incidents/template создаёт инцидент по шаблону, код ответа 201."
    out = tm.fit_text(text, "Создание инцидента по шаблону POST /api/incidents/template", 8000)
    assert len(out) <= 8200 and "/api/incidents/template" in out and "опущены" in out
    assert tm.fit_text("коротко", "x", 100) == "коротко"


def test_карта_страницами_и_порциями_требований():
    llm = FakeLLM(plan_pages=3)
    req = "\n\n".join(f"Требование {i}. " + "текст " * 400 for i in range(40))      # ~100 тыс. символов → 2 порции
    assert len(tm.split_text(req, tm.REQ_LIMIT)) == 2
    plan = tm.plan(llm, req, "Фича", "W", [], "Инциденты")
    # 2 порции × 3 страницы × 3 строки, без повторов; каждый промт — в пределах одной порции
    assert len(plan["scenarios"]) == 18 and len({r["name"] for r in plan["scenarios"]}) == 18
    assert llm.calls["PLAN"] == 6
    assert all(len(p) < tm.REQ_LIMIT + 60_000 for p in llm.prompts)
    assert "ПОРЦИЯ ТРЕБОВАНИЙ 2 из 2" in llm.prompts[-1] and "УЖЕ В КАРТЕ" in llm.prompts[1]
    assert len(plan["questions"]) == 1          # одинаковые вопросы страниц сведены


def test_проверка_большого_набора_порциями_со_сквозными_номерами():
    long_step = {"action": "Шаг " + "x" * 3000, "test_data": "", "ui": "", "api": "", "db": ""}
    cases = [{"name": f"[W][Фича] Кейс {i}", "steps": [long_step] * 3, "labels": []} for i in range(40)]
    batches = tm.review_batches(cases)
    assert len(batches) > 1 and sorted(i for b in batches for i in b) == list(range(40))
    llm = FakeLLM()
    plan = {"place": ["Инциденты", "Фича"], "scenarios": []}
    rev = tm.review(llm, "треб", "Фича", plan, cases)
    assert llm.calls["REVIEW"] == len(batches)
    assert [r["id"] for r in rev["remarks"]] == [f"r{i + 1}" for i in range(len(batches))]
    assert all(r["case"] for r in rev["remarks"]) and len(rev["questions"]) == 1
    assert all(len(p) < 120_000 for p in llm.prompts)
    assert "ВСЕГО набора" in llm.prompts[0] and "[40] [W][Фича] Кейс 39" in llm.prompts[0]


def test_ответ_с_оборванным_json_это_ошибка_формата_для_дозапуска():
    with pytest.raises(tm.ModelFormatError):
        tm.parse_json('{"scenarios": [{"name": "a"')
    assert tm.parse_json('```json\n{"a": 1,\n```json\n}') == {"a": 1}


def test_транзиентные_ошибки_и_таймаут_клиента_под_мост(monkeypatch):
    assert LLMClient.is_transient(httpx.ReadTimeout("timed out"))
    assert LLMClient.is_transient(RuntimeError("Server error '504 Gateway Timeout' for url"))
    assert not LLMClient.is_transient(RuntimeError("401 Unauthorized"))
    assert not LLMClient.is_transient(ValueError("context_length_exceeded"))
    monkeypatch.setenv("GIGACODE_BRIDGE_TIMEOUT", "300")
    monkeypatch.setenv("GIGACODE_BRIDGE_KEY", "k")
    assert bridge_timeout() == 300
    client = LLMClient("gigacode")
    assert client.client.timeout.read >= 330        # клиент ждёт дольше моста, а не обрывает раньше (было 180)


# ── Этапы в фоне: чекпоинты, дозапуск, файлы ─────────────────────────────────

class _Store:
    data: dict = {}

    @classmethod
    def create_session(cls, d):
        s = {**d, "id": uuid.uuid4().hex[:8]}
        cls.data[s["id"]] = s
        return s

    @classmethod
    def get_session(cls, sid):
        return cls.data.get(sid)

    @classmethod
    def update_session(cls, sid, **f):
        cls.data[sid].update(json.loads(json.dumps(f, ensure_ascii=False)))
        return json.loads(json.dumps(cls.data[sid], ensure_ascii=False))

    @classmethod
    def list_sessions(cls, limit=50):
        return list(cls.data.values())


@pytest.fixture
def env(monkeypatch, tmp_path):
    _Store.data = {}
    monkeypatch.setattr(T, "_store", lambda: _Store)
    monkeypatch.setattr(T, "RESUME_DELAYS", (0, 0, 0))
    monkeypatch.setattr(T, "_llm_gate", None)
    monkeypatch.setattr(T, "_attach_dir", lambda sid: tmp_path / "att" / sid)
    llm = FakeLLM()
    monkeypatch.setattr(T, "_llm", lambda provider: llm)
    return llm


def _plan_session(n_rows=5, **extra):
    rows = [{"id": f"s{i}", "scenario": "Создать инцидент", "type": "Позитивные сценарии", "name": f"[W][Фича] Кейс {i}",
             "platform": "W", "checks": "проверка", "steps": 4, "critical": False} for i in range(n_rows)]
    plan = {"place": ["Инциденты", "Фича"], "scenarios": rows, "folders": ["Создать инцидент"],
            "questions": [{"id": "q1", "unknown": "", "where": "", "question": "Пришлите OpenAPI сервиса"}], "contradictions": []}
    return _Store.create_session({"kind": "tm", "status": "writing", "feature": "Фича", "provider": "gigacode",
                                  "requirement": "Создание инцидента", "plan": plan, "answers": {}, "cases": [], **extra})


async def _run(sid, fn):
    T._launch(sid, fn)
    await T._tasks[sid] if sid in T._tasks else None
    for _ in range(50):
        if sid not in T._tasks:
            break
        await asyncio.sleep(0)


def test_таймаут_посреди_генерации_дозапускается_с_чекпоинта(env):
    env.fail_on = {"CASE": 3, "REVIEW": 1}       # обрыв на третьем кейсе и на первой проверке
    s = _plan_session(5)
    asyncio.run(_run(s["id"], T._do_write))
    s = _Store.get_session(s["id"])
    assert s["status"] == "review_ready" and not s.get("error")
    assert [c["plan_id"] for c in s["cases"]] == ["s0", "s1", "s2", "s3", "s4"]
    # Повторён только оборванный вызов: 5 кейсов + 1 повтор, готовые кейсы заново не писались
    assert env.calls["CASE"] == 6 and env.calls["REVIEW"] == 2
    assert s["resumes"] == 2 and s["review"]["remarks"] and s.get("review_draft") is None


def test_арбитр_после_таймаута_делит_порцию_а_не_повторяет_тот_же_запрос(env):
    long_step = {"action": "Шаг " + "x" * 3000, "test_data": "", "ui": "", "api": "", "db": ""}
    cases = [{"name": f"[W][Фича] Кейс {i}", "steps": [long_step] * 3, "labels": []} for i in range(12)]
    env.fail_on = {"REVIEW": 1}
    s = _plan_session(0, status="reviewing", cases=cases)
    asyncio.run(_run(s["id"], T._do_review))
    s = _Store.get_session(s["id"])
    assert s["status"] == "review_ready" and s.get("review_draft") is None
    first, second = env.prompts[0], env.prompts[1]
    count = lambda p: len(re.findall(r"^\[\d+\] \[W\]\[Фича\] Кейс \d+\n  Папка", p, re.M))
    assert count(second) < count(first)                 # повтор — порцией меньше
    covered = set()
    for p in env.prompts[1:]:
        covered |= set(re.findall(r"^\[(\d+)\] \[W\]\[Фича\] Кейс \d+\n  Папка", p, re.M))
    assert covered == {str(i) for i in range(1, 13)}    # все кейсы проверены, без пропусков


def test_неустранимая_ошибка_не_затирает_готовые_кейсы(env, monkeypatch):
    monkeypatch.setattr(T, "RESUME_DELAYS", ())
    env.fail_on = {"CASE": 2}
    s = _plan_session(3)
    asyncio.run(_run(s["id"], T._do_write))
    s = _Store.get_session(s["id"])
    assert s["status"] == "error" and s["failed_stage"] == "writing"
    assert [c["plan_id"] for c in s["cases"]] == ["s0"]        # первый кейс сохранён, «Повторить» продолжит со второго


def test_обрыв_планирования_не_теряет_готовые_страницы(env, monkeypatch):
    from db.requirements_store import RequirementsStore
    monkeypatch.setattr(RequirementsStore, "list_folders", staticmethod(lambda: []))
    env.plan_pages, env.fail_on = 3, {"PLAN": 2}
    s = _Store.create_session({"kind": "tm", "status": "planning", "feature": "Фича", "provider": "gigacode",
                               "requirement": "Требование", "sources_ready": True, "place": []})
    asyncio.run(_run(s["id"], T._do_plan))
    s = _Store.get_session(s["id"])
    assert s["status"] == "plan_ready" and len(s["plan"]["scenarios"]) == 9 and s.get("plan_draft") is None
    assert env.calls["PLAN"] == 4          # 3 страницы + повтор только второй


def test_перезапуск_сервера_подхватывает_этап(env):
    s = _plan_session(2)
    s = _Store.update_session(s["id"], cases=[{**env.case("Кейс: [W][Фича] Кейс 0"), "plan_id": "s0", "name": "[W][Фича] Кейс 0"}])

    async def go():
        got = await T.get(s["id"])
        assert got["status"] == "writing"           # не ошибка «нажмите Повторить», а продолжение
        await T._tasks[s["id"]]
    asyncio.run(go())
    s = _Store.get_session(s["id"])
    assert s["status"] == "review_ready" and env.calls["CASE"] == 1      # дописан только недостающий кейс


def test_файл_к_вопросу_доходит_до_промта_кейса(env, monkeypatch):
    monkeypatch.setattr(T, "_launch", lambda sid, fn: None)
    app = FastAPI()
    app.include_router(T.router)
    app.dependency_overrides[require_user] = lambda: {"login": "t"}
    client = TestClient(app)
    s = _plan_session(1, status="plan_ready")
    openapi = ("openapi: 3.0.0\npaths:\n" + "".join(f"  /api/other{i}:\n    get:\n      summary: прочее {i}\n" for i in range(3000))
               + "  /api/incidents:\n    post:\n      summary: Создать инцидент\n      responses:\n        '201': {description: создан}\n")
    r = client.post(f"/api/tm/sessions/{s['id']}/attachments", data={"question_id": "q1"},
                    files={"file": ("incident-api.yaml", openapi.encode(), "application/yaml")})
    assert r.status_code == 200, r.text
    att = r.json()["attachments"]
    assert att[0]["name"] == "incident-api.yaml" and att[0]["question_id"] == "q1"
    assert client.post(f"/api/tm/sessions/{s['id']}/attachments", data={"question_id": "нет"},
                       files={"file": ("a.txt", b"x", "text/plain")}).status_code == 422
    assert client.post(f"/api/tm/sessions/{s['id']}/attachments", data={"question_id": "q1"},
                       files={"file": ("a.exe", b"x", "application/octet-stream")}).status_code == 400

    _Store.update_session(s["id"], status="writing")
    asyncio.run(T._do_write(s["id"]))          # _launch в этом тесте заглушён: этап зовём напрямую
    prompt = next(p for p in env.prompts if p.startswith("[[TM:CASE]]"))
    assert "МАТЕРИАЛЫ К ОТВЕТАМ" in prompt and "incident-api.yaml" in prompt
    assert "/api/incidents:" in prompt and "'201'" in prompt          # нужный фрагмент из хвоста большого файла
    assert "ответ — в приложенных файлах" in prompt
    assert len(prompt) < 150_000
    review = next(p for p in env.prompts if p.startswith("[[TM:REVIEW]]"))
    assert "incident-api.yaml" in review

    # После утверждения файлы не меняются
    assert client.delete(f"/api/tm/sessions/{s['id']}/attachments/{att[0]['id']}").status_code == 409
