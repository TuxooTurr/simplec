"""Папки сценариев тестовой модели и шаги XML Zephyr — по дефектам выгрузки «Инциденты на моих услугах» (27.11.2026)."""
import json
import xml.etree.ElementTree as ET

from agents import tm_pipeline as tm
from agents.layered_generator import LayeredGenerator, _layer_value


def _plan(**extra):
    base = {
        "place": ["РМС", "Дашборд", "Инциденты на моих услугах"],
        "folders": ["Открыть детальную карточку инцидента", "Отфильтровать инциденты по РГ и услуге"],
        "scenarios": [
            {"scenario": "открыть детальную карточку инцидента ", "type": "Позитивные сценарии",
             "name": "[W][Инциденты] Карточка. Вкладка Информация"},
            # Вне списка: модель назвала по-своему — привязываем к ближайшей папке набора.
            {"scenario": "Переход в детальную карточку", "type": "Позитивные сценарии",
             "name": "[W][Инциденты] Карточка. Чат ИИ-помощника"},
            {"scenario": "", "type": "Негативные сценарии", "name": "[W][Инциденты] Фильтр. Пустой список услуг"},
        ],
    }
    return {**base, **extra}


def test_plan_rows_use_shared_folder_list():
    plan = tm.normalize_plan(_plan(), [], "Инциденты на моих услугах")
    folders = [r["scenario"] for r in plan["scenarios"]]
    assert folders == ["Открыть детальную карточку инцидента", "Открыть детальную карточку инцидента",
                       "Отфильтровать инциденты по РГ и услуге"]
    assert plan["folders"] == ["Открыть детальную карточку инцидента", "Отфильтровать инциденты по РГ и услуге"]
    assert not plan["folder_warnings"]
    assert all("Проверить фичу" not in f for f in folders)


def test_noun_folder_is_flagged_for_human_and_kept_on_approve():
    raw = {"scenarios": [{"scenario": "Просмотр и фильтрация списка инцидентов", "type": "Позитивные сценарии",
                          "name": "[W][Инциденты] Список. Фильтры"}]}
    plan = tm.normalize_plan(raw, [], "Инциденты")
    assert plan["folder_warnings"] and "Просмотр и фильтрация" in plan["folder_warnings"][0]
    # Человек переименовал папку при утверждении — старый список folders не должен вернуть прежнее имя.
    edited = {**plan, "scenarios": [{**plan["scenarios"][0], "scenario": "Отфильтровать список инцидентов"}]}
    approved = tm.normalize_plan({**edited, "folders": []}, [], "Инциденты")
    assert approved["scenarios"][0]["scenario"] == "Отфильтровать список инцидентов"
    assert not approved["folder_warnings"]


class _FixLLM:
    def __init__(self, answer):
        self.answer = answer

    def chat_continued(self, messages, **_):
        class R:
            content = json.dumps(self.answer, ensure_ascii=False)
            finish_reason = "stop"
        self.prompt = messages[0].content
        return R()


def test_new_case_from_review_goes_to_existing_folder_not_placeholder():
    plan = tm.normalize_plan(_plan(), [], "Инциденты на моих услугах")
    case = {"name": "[W][Инциденты] Карточка. Кнопка регистрации ЗПИ", "objective": "", "precondition": "",
            "system": "", "labels": [], "steps": [{"action": "Открыть карточку", "ui": "Кнопка видна"}]}
    llm = _FixLLM(case)  # модель не вернула scenario
    fixed = tm.fix(llm, None, [{"what": "Не покрыта кнопка ЗПИ в карточке", "where": "карточка", "fix": "добавить кейс"}],
                   plan, "требования", "Инциденты на моих услугах", {})
    assert "Открыть детальную карточку инцидента" in llm.prompt  # модель видит папки набора
    assert fixed["folder"].split("/")[-1] == "Открыть детальную карточку инцидента"   # без папки типа (05.12.2026)


def test_layer_value_strips_duplicate_prefix_and_empty_layers():
    assert _layer_value("UI: UI: Кнопка «Взять в работу» доступна") == "Кнопка «Взять в работу» доступна"
    assert _layer_value("API: —") == "" and _layer_value("нет") == ""
    assert _layer_value("Время <= 20 сек") == "Время <= 20 сек"


def test_case_xml_step_has_single_prefix_and_no_empty_layers():
    case = type("Case", (), {})()
    case.name = "[W][Инциденты] Карточка. Кнопки"
    case.folder = "РМС/Инциденты/Открыть детальную карточку инцидента/Позитивные сценарии"
    case.steps = [{"action": "Открыть карточку", "ui": "UI: Кнопка доступна", "api": "—", "db": "БД: —", "test_data": ""}]
    xml = LayeredGenerator.__new__(LayeredGenerator)._fallback_script_xml(case)
    expected = ET.fromstring(xml).findtext(".//expectedResult")
    assert expected == "UI: Кнопка доступна"


def _xml_case(system):
    from agents.layered_generator import TestCaseMarkdown
    return TestCaseMarkdown(name="[W][MCP] Сохранение. Позитив", steps=[{"action": "Вызвать", "api": "API: 200", "test_data": ""}],
                            folder="AI/MCP/Сохранить/Позитивные сценарии", system=system, domain="Sigma, Omega",
                            labels=["mcp", "⚠ нужен контракт: БД mpr_pkap", "work group"])


def test_xml_без_заглушки_ас_поле_не_пишется():
    gen = LayeredGenerator.__new__(LayeredGenerator)
    xml = gen.cases_to_xml([_xml_case("⚠ нужен контракт: mcp_mpr"), _xml_case("МПР [CI12919193]")], team="Базовые сервисы (00G10021)")
    cases = ET.fromstring(xml).findall("./testCases/testCase")
    names = [[cf.get("name") for cf in c.findall("./customFields/customField")] for c in cases]
    assert "АС" not in names[0] and "Команда" in names[0] and "Домен" in names[0]
    assert cases[1].find("./customFields/customField[@name='АС']/value").text == "МПР [CI12919193]"
    assert "⚠" not in "".join(cf.findtext("value") or "" for c in cases for cf in c.findall("./customFields/customField"))
    assert [l.text for l in cases[0].findall("./labels/label")] == ["mcp", "work_group"]
