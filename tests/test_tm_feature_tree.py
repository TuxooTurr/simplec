"""ТМ 05.12.2026: префикс «[W][Фича]» ставит код; дерево «раздел → фича → сценарий → кейсы»; правка размещения до выгрузки."""

import pytest

from agents import tm_pipeline as tm

FOLDERS = [{"id": "b", "name": "РМС", "parent_id": ""}, {"id": "r", "name": "Дашборд", "parent_id": "b"},
           {"id": "f", "name": "Инциденты на моих услугах", "parent_id": "r"}]


# ── Название фичи в именах кейсов ────────────────────────────────────────────

@pytest.mark.parametrize("raw, plat, expected", [
    ("[W][Инциденты] Карточка. Вкладка", "W", "[W][Мои инциденты] Карточка. Вкладка"),   # чужая фича заменяется
    ("Карточка. Вкладка", "M", "[M][Мои инциденты] Карточка. Вкладка"),                 # префикса не было
    ("  [W] [мои инциденты]  Карточка", "W", "[W][Мои инциденты] Карточка"),             # регистр и пробелы
])
def test_имя_кейса_получает_название_фичи(raw, plat, expected):
    assert tm.case_name(raw, plat, "Мои инциденты") == expected


def test_имя_кейса_не_длиннее_120():
    assert len(tm.case_name("А" * 300, "W", "Фича")) == 120


def test_план_подставляет_фичу_во_все_строки_включая_mcp():
    data = {"section": ["РМС", "Дашборд"], "scenarios": [
        {"scenario": "Открыть карточку", "type": "Позитивные сценарии", "name": "[W][Инц] Карточка. Открыта"},
        {"scenario": "Открыть карточку", "type": "Позитивные сценарии", "name": "", "platform": "M",
         "tool": "list_links", "business": "Показать связи", "version": "V2"}]}
    plan = tm.normalize_plan(data, [], "Мои инциденты на услугах", FOLDERS)
    assert [r["name"] for r in plan["scenarios"]] == ["[W][Мои инциденты на услугах] Карточка. Открыта",
                                                       "[M][Мои инциденты на услугах] V2 · Tool list_links · Показать связи"]


def test_кейс_и_исправление_сохраняют_префикс_фичи():
    row = {"id": "s1", "scenario": "Открыть карточку", "type": "Негативные сценарии", "name": "[W][Ф] Карточка. X", "platform": "W"}
    c = tm._case_from({"name": "[W][Другая] Карточка. X", "steps": [{"action": "Открыть"}]}, row, ["РМС", "Ф"], "Ф")
    assert c["name"] == "[W][Ф] Карточка. X"


# ── Дерево: путь до раздела → папка фичи → сценарий → кейсы ──────────────────

def test_папка_фичи_существующая_в_данных_не_дублируется():
    # Название совпало с папкой раздела без учёта регистра — берём папку из дерева, новую не заводим.
    assert tm.feature_place(["рмс", "дашборд"], "инциденты НА моих услугах", FOLDERS) == (
        ["РМС", "Дашборд", "Инциденты на моих услугах"], "")
    # Место уже кончается папкой фичи (документ из «Данных») — второй раз не добавляется.
    assert tm.feature_place(["РМС", "Дашборд", "Инциденты на моих услугах"], "Инциденты на моих услугах", FOLDERS)[0] == \
        ["РМС", "Дашборд", "Инциденты на моих услугах"]


def test_новая_фича_создаётся_в_разделе_и_неизвестный_раздел_помечается():
    assert tm.feature_place(["РМС", "Дашборд"], "Новая фича", FOLDERS) == (["РМС", "Дашборд", "Новая фича"], "")
    place, note = tm.feature_place(["Нет такого"], "Новая фича", FOLDERS)
    assert place == ["Нет такого", "Новая фича"] and "нет в дереве" in note


def test_модель_отвечает_разделом_а_кейс_лежит_в_сценарии_без_папки_типа():
    data = {"section": ["РМС", "Дашборд"], "folders": ["Открыть карточку"],
            "scenarios": [{"scenario": "Открыть карточку", "type": "E2E", "name": "Карточка. X"}]}
    plan = tm.normalize_plan(data, [], "Новая фича", FOLDERS)
    assert plan["place"] == ["РМС", "Дашборд", "Новая фича"]
    c = tm._case_from({"steps": [{"action": "Открыть"}]}, plan["scenarios"][0], plan["place"], "Новая фича")
    assert c["folder"] == "РМС/Дашборд/Новая фича/Открыть карточку" and c["scenario_type"] == "E2E"


def test_прежний_ответ_place_с_фичей_понимается():
    plan = tm.normalize_plan({"place": ["РМС", "Дашборд", "Инциденты на моих услугах"], "scenarios": []}, [],
                             "Инциденты на моих услугах", FOLDERS)
    assert plan["place"] == ["РМС", "Дашборд", "Инциденты на моих услугах"]


def test_промпт_плана_описывает_дерево_и_дерево_данных():
    class LLM:
        def chat_continued(self, msgs, **kw):
            self.prompt = msgs[0].content
            return type("R", (), {"content": '{"section": ["РМС"], "scenarios": []}'})()
    llm = LLM()
    plan = tm.plan(llm, "треб", "Фича", "W", ["РМС", "Дашборд", "Фича"], tm.structure_text(FOLDERS), FOLDERS)
    assert "Путь до раздела: РМС / Дашборд" in llm.prompt
    assert "РМС / Дашборд / Инциденты на моих услугах" in llm.prompt     # структура — из дерева «Данных»
    assert "<путь до папки раздела> / <папка фичи> / <пользовательский сценарий> / кейсы" in llm.prompt
    assert plan["place"] == ["РМС", "Дашборд", "Фича"]                    # место из вводных важнее ответа модели


# ── Правка размещения до выгрузки ────────────────────────────────────────────

P = ["РМС", "Фича"]


def _c(name, folder):
    return {"name": name, "folder": folder}


def test_перетаскивание_папки_меняет_пути_вложенных_кейсов():
    cases = [_c("A", "РМС/Фича/Сценарий"), _c("B", "РМС/Фича/Другой")]
    cases, extra, place = tm.apply_folder_op(cases, [], P, {"op": "move_folder", "path": "РМС/Фича/Сценарий", "to": "РМС/Фича/Другой"})
    assert [c["folder"] for c in cases] == ["РМС/Фича/Другой/Сценарий", "РМС/Фича/Другой"] and place == P
    # Папку фичи можно перетащить — место набора идёт за ней.
    cases, extra, place = tm.apply_folder_op(cases, extra, place, {"op": "move_folder", "path": "РМС/Фича", "to": ""})
    assert place == ["Фича"] and cases[0]["folder"] == "Фича/Другой/Сценарий"
    assert "РМС" in extra   # опустевший родитель виден пустой папкой


@pytest.mark.parametrize("op, err", [
    ({"op": "move_folder", "path": "РМС/Фича", "to": "РМС/Фича/Сценарий"}, "саму или во вложенную"),
    ({"op": "move_folder", "path": "РМС/Фича/Сценарий", "to": "Нет"}, "Выберите папку"),
    ({"op": "rename_case", "cases": [0], "name": "  "}, "пустым"),
    ({"op": "rename_case", "cases": [0], "name": "B"}, "уже есть"),
    ({"op": "delete_case", "cases": [5]}, "не найден"),
    ({"op": "delete", "path": "РМС"}, "папка фичи"),
])
def test_ошибочные_правки_размещения(op, err):
    cases = [_c("A", "РМС/Фича/Сценарий"), _c("B", "РМС/Фича/Сценарий")]
    with pytest.raises(tm.FolderError, match=err):
        tm.apply_folder_op(cases, [], P, op)


def test_переименовать_и_удалить_кейс():
    cases = [_c("A", "РМС/Фича/Сценарий"), _c("B", "РМС/Фича/Один")]
    cases, extra, _ = tm.apply_folder_op(cases, [], P, {"op": "rename_case", "cases": [0], "name": " [W][Фича]  Новое "})
    assert cases[0]["name"] == "[W][Фича] Новое"
    cases, extra, _ = tm.apply_folder_op(cases, extra, P, {"op": "delete_case", "cases": [1]})
    assert [c["name"] for c in cases] == ["[W][Фича] Новое"]
    assert "РМС/Фича/Один" in extra   # папка удалённого кейса осталась пустой — видно и можно удалить
