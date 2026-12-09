"""Черновики сценариев «Проверки UI» из тест-кейса Zephyr, документа требований или текстового описания.

ИИ участвует ТОЛЬКО в составлении черновика. Прогон детерминирован: исполняется сохранённый JSON без модели —
иначе smoke не повторяем. Черновик не сохраняется сам: пользователь правит шаги в редакторе и сохраняет.

Модель не видит реальный DOM, поэтому подписи элементов — догадка. Если передан список элементов страницы
(«Снять элементы» в редакторе), модель обязана выбирать подписи из него. Шаг, который нельзя автоматизировать
однозначно (логин с паролем, внешняя система, ручная проверка), становится заготовкой `todo` с исходным текстом.
"""
from __future__ import annotations

import json
import re
from typing import Any

from pydantic import ValidationError

from agents.ui_check_scenario import ACTION_LABELS, DEFAULT_IGNORE, Scenario, Source, Step

MAX_MATERIAL = 18000
MAX_ELEMENTS = 250


def zephyr_material(case: dict) -> str:
    rows = [f"Тест-кейс {case.get('key', '')}: {case.get('name', '')}"]
    for title, key in (("Цель", "objective"), ("Предусловие", "precondition")):
        if (case.get(key) or "").strip():
            rows.append(f"{title}: {_plain(case[key])}")
    for i, s in enumerate(case.get("steps") or [], 1):
        rows.append(f"Шаг {i}. {_plain(s.get('description', ''))}")
        if (s.get("testData") or "").strip():
            rows.append(f"   Данные: {_plain(s['testData'])}")
        if (s.get("expectedResult") or "").strip():
            rows.append(f"   Ожидаемый результат: {_plain(s['expectedResult'])}")
    return "\n".join(rows)


def requirement_material(item: dict) -> str:
    qa, src = (item.get("qa_doc") or "").strip(), (item.get("text") or "").strip()
    body = f"# ДОКУМЕНТ QA\n{qa}\n\n# ИСХОДНИК\n{src}" if qa else src
    return f"Документ требований: {item.get('name', '')}\nФича: {item.get('feature', '') or '—'}\n\n{body}"


def _plain(html: str) -> str:
    text = re.sub(r"<br\s*/?>|</p>|</li>", "\n", str(html), flags=re.I)
    text = re.sub(r"<[^>]+>", "", text)
    return re.sub(r"[ \t]+", " ", text.replace("&nbsp;", " ").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")).strip()


def build_prompt(kind: str, material: str, *, base_url: str, hints: str, elements: list[dict]) -> str:
    if len(material) > MAX_MATERIAL:
        material = material[:MAX_MATERIAL] + "\n[…материал обрезан по длине…]"
    # Запросы к API/БД в черновик по тексту не входят: их дают OpenAPI и «Подключить базу» в форме.
    actions = "\n".join(f"  {k} — {v}" for k, v in ACTION_LABELS.items() if k not in ("api", "db_query"))
    el_block = ""
    if elements:
        el_rows = "\n".join(f"  {e.get('role', '')} «{e.get('name', '')}»" for e in elements[:MAX_ELEMENTS])
        el_block = ("\nЭЛЕМЕНТЫ СТРАНИЦЫ (реальный снапшот; target.value для by=text бери ТОЛЬКО отсюда, дословно):\n"
                    f"{el_rows}\n")
    what = {"zephyr": "тест-кейс Zephyr", "requirement": "документ требований", "text": "описание проверки"}.get(kind, "материал")
    return f"""Ты — QA-инженер. Преврати {what} в сценарий smoke-проверки веб-интерфейса для браузера.
Сценарий исполняет программа без ИИ, поэтому нужен строгий JSON.

Формат ответа — ТОЛЬКО JSON-объект, без пояснений:
{{"name": "…", "description": "…", "steps": [
  {{"action": "goto", "url": "/относительный/путь или полный http(s)-адрес", "note": "исходный текст шага"}},
  {{"action": "click", "target": {{"by": "text", "value": "Подпись кнопки или ссылки", "role": "button"}}, "note": "…"}},
  {{"action": "fill", "target": {{"by": "text", "value": "Подпись или placeholder поля"}}, "value": "что ввести", "note": "…"}},
  {{"action": "press_key", "key": "Enter"}},
  {{"action": "wait_for", "text": "текст, который должен появиться", "expected": "ожидаемый результат из кейса"}},
  {{"action": "assert_text", "text": "…", "expected": "…"}},
  {{"action": "assert_url", "text": "фрагмент адреса"}},
  {{"action": "screenshot", "name": "латиницей-через-дефис"}},
  {{"action": "check"}},
  {{"action": "todo", "note": "шаг, который нельзя автоматизировать однозначно"}}
]}}

Действия:
{actions}

Правила:
- Первый шаг — goto. Базовый адрес: {base_url or 'не задан — используй полные адреса из материала'}; относительные пути — от него.
- Элемент по видимой подписи: target.by="text", target.value — точная подпись; role (button, link, textbox, …) — если знаешь.
  css/xpath — только если они прямо есть в материале.
- После каждого ожидаемого результата — wait_for или assert_text с ключевым текстом; после навигации по разделу — check.
- Логины, пароли, токены, данные из внешних систем, ручные/визуальные проверки — action "todo" с исходным текстом в note.
  НИКОГДА не придумывай пароли и учётные данные.
- В note каждого шага — исходная формулировка шага, в expected — ожидаемый результат (если есть).
- Не выдумывай разделы и кнопки, которых нет в материале{' и в списке элементов' if elements else ''}; сомневаешься — todo.
{el_block}
{('ПОДСКАЗКИ ПОЛЬЗОВАТЕЛЯ:' + chr(10) + hints.strip() + chr(10)) if hints.strip() else ''}
МАТЕРИАЛ:
{material}
"""


def extract_json(text: str) -> dict:
    fence = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", text, re.S)
    body = fence[1] if fence else text
    a, b = body.find("{"), body.rfind("}")
    if a == -1 or b <= a:
        raise ValueError("Модель не вернула JSON сценария.")
    return json.loads(body[a:b + 1])


def to_scenario(data: dict, *, source: Source, base_url: str, fallback_name: str) -> tuple[Scenario, list[str]]:
    """JSON модели → сценарий. Шаг, не прошедший проверку формата, превращается в todo (с причиной), а не теряется."""
    warnings: list[str] = []
    steps: list[Step] = []
    for i, raw in enumerate(data.get("steps") or [], 1):
        if not isinstance(raw, dict):
            continue
        try:
            st = Step.model_validate(raw)
        except ValidationError:
            note = str(raw.get("note") or raw.get("description") or json.dumps(raw, ensure_ascii=False))[:1800]
            st = Step(action="todo", note=note, expected=str(raw.get("expected") or "")[:1800])
            warnings.append(f"Шаг {i}: модель вернула неподдерживаемый формат — оставлен как заготовка.")
        steps.append(st)
    sc = Scenario(
        name=str(data.get("name") or fallback_name)[:200] or fallback_name,
        description=str(data.get("description") or "")[:4000],
        base_url=base_url, steps=steps[:200], source=source, ignore=list(DEFAULT_IGNORE),
    )
    if not steps:
        warnings.append("Модель не предложила ни одного шага.")
    elif steps[0].action != "goto":
        sc.steps.insert(0, Step(action="goto", url=base_url or "", note="Добавлено автоматически: сценарий начинается с открытия адреса."))
    return sc, warnings


def skeleton(case: dict, *, base_url: str) -> Scenario:
    """Без ИИ: каждый шаг Zephyr — заготовка todo с исходным текстом и ожидаемым результатом."""
    steps = [Step(action="goto", url=base_url or "", note="Откройте раздел, с которого начинается кейс.")]
    for s in case.get("steps") or []:
        note = _plain(s.get("description", ""))
        if (s.get("testData") or "").strip():
            note += f"\nДанные: {_plain(s['testData'])}"
        steps.append(Step(action="todo", note=note[:2000], expected=_plain(s.get("expectedResult", ""))[:2000]))
    return Scenario(name=f"{case.get('key', '')} {case.get('name', '')}".strip()[:200] or "Сценарий из Zephyr",
                    description=_plain(case.get("objective", ""))[:4000], base_url=base_url, steps=steps, ignore=list(DEFAULT_IGNORE),
                    source=Source(kind="zephyr", ref=str(case.get("key", "")), title=str(case.get("name", ""))[:500]))


def ask_model(provider: str, prompt: str) -> str:
    from agents.llm_client import LLMClient, Message
    llm = LLMClient(provider=provider)
    return (llm.chat([Message(role="user", content=prompt)], 0.1, 4000).content or "").strip()


def draft(kind: str, material: str, *, provider: str, source: Source, base_url: str, hints: str,
          elements: list[dict], fallback_name: str) -> dict[str, Any]:
    """Синхронно (вызывать в потоке): промпт → модель → сценарий + предупреждения."""
    text = ask_model(provider, build_prompt(kind, material, base_url=base_url, hints=hints, elements=elements))
    sc, warnings = to_scenario(extract_json(text), source=source, base_url=base_url, fallback_name=fallback_name)
    return {"scenario": sc.model_dump(), "warnings": warnings}
