"""Версии в требованиях SBER911: разметка взята из реальных СТ (Сервис согласования, Инциденты на моих услугах).

Проверяется путь, которым идёт Shark: storage Confluence → Markdown → версии → страницы версий,
и главное — «Обновить» после того, как в документ дописали новую версию.
"""
import asyncio

from agents.confluence_md import storage_to_markdown
from agents.requirement_versions import build_release_pages, explicit_versions

HISTORY = """<h1>Версии</h1>
<table><tbody>
<tr><th>Версия</th><th>Описание</th><th>Релиз</th><th>Jira</th></tr>
<tr><td>V1</td><td>Реализация сервиса согласования</td><td>07.2026</td><td>SBER911-254351</td></tr>
<tr><td>V1.1</td><td>Добавление результата согласования</td><td>07.2026</td><td></td></tr>
<tr><td rowspan="2">V2.0</td><td>Добавление поля approvalTimeout</td><td rowspan="2">08.2026</td><td>SBER911-279962</td></tr>
<tr><td>Добавление логики отправки уведомлений</td><td>SBER911-279973</td></tr>
{extra_history}
</tbody></table>
<h1>Описание методов API Gate</h1>
<table><tbody>
<tr><th>Параметр json</th><th>Тип</th><th>Описание</th></tr>
<tr><td>status</td><td>string</td><td>Статус запроса</td></tr>
<tr><td>decision V1.1</td><td>string(255)</td><td>Общий результат согласования</td></tr>
<tr><td>approvalTimeout</td><td>number</td><td>V2.0 Таймаут согласования, путь /v1/approve</td></tr>
{extra_params}
</tbody></table>
<h1>V2.0 Рассылка уведомлений</h1>
<p>При истечении таймаута сервис отправляет уведомление инициатору.</p>
{extra_sections}
<h1>Требования к Support</h1>
<p>Мониторинг очереди.</p>
"""


def page(v3: bool = False) -> str:
    return storage_to_markdown(HISTORY.format(
        extra_history='<tr><td>V3</td><td>Отзыв согласования</td><td>10.2026</td><td>SBER911-300001</td></tr>' if v3 else "",
        extra_params='<tr><td>V3 revokeReason</td><td>string</td><td>Причина отзыва</td></tr>' if v3 else "",
        extra_sections="<h1>V3 Отзыв согласования</h1><p>Инициатор может отозвать запрос до решения.</p>" if v3 else "",
    ))


def test_rowspan_keeps_merged_version_cell_in_every_row():
    md = page()
    assert "| V2.0 | Добавление логики отправки уведомлений | 08.2026 | SBER911-279973 |" in md


def test_versions_collect_history_rows_cell_markers_and_sections():
    versions = explicit_versions(page())
    assert list(versions) == ["V1", "V1.1", "V2.0"]
    assert "decision V1.1" in versions["V1.1"]
    assert "SBER911-279973" in versions["V2.0"]
    assert "approvalTimeout" in versions["V2.0"]
    assert "При истечении таймаута" in versions["V2.0"]
    # Строка без пометки — исходная версия, ни к какой из найденных её не приписываем.
    assert all("Статус запроса" not in body for body in versions.values())
    assert "Мониторинг очереди" not in versions["V2.0"]


def test_attribute_table_marks_any_column_and_does_not_inherit():
    md = """| Атрибут | Тип | Описание |
|---|---|---|
| IncidentReport | string(255) | V4 Справка по инциденту |
| createDate | number | Дата начала |
| V7 closeDate | number | Дата закрытия инцидента |
| deadline | number | V2 Контрольный срок |
| configElement | object | Корневая АС инцидента |
| path | string | /api/V1/list и /v1/list |
"""
    versions = explicit_versions(md)
    assert list(versions) == ["V2", "V4", "V7"]
    assert "closeDate" in versions["V7"]
    assert "createDate" not in versions["V4"] and "configElement" not in versions["V2"]


def test_refresh_with_new_version_reuses_old_pages_and_adds_new_tab():
    built: list[str] = []

    def build(label, body):
        built.append(label)
        return f"## Что добавили\n{label}\n{body}"

    first_versions = explicit_versions(page())
    item = {"text": page(), "release_pages": []}
    first = asyncio.run(build_release_pages(item, build, str, versions=first_versions))
    assert [p["id"] for p in first] == ["V1", "V1.1", "V2.0"]

    built.clear()
    second_versions = explicit_versions(page(v3=True))
    # Дописали V3 — содержимое прежних версий не должно «поплыть», иначе их вкладки пересоберутся.
    assert {k: second_versions[k] for k in first_versions} == first_versions
    item = {"text": page(v3=True), "release_pages": first}
    second = asyncio.run(build_release_pages(item, build, str, versions=second_versions))
    assert built == ["V3"]
    assert [p["id"] for p in second] == ["V1", "V1.1", "V2.0", "V3"]
    assert second[:3] == first
    v3 = second[3]["markdown"]
    assert "revokeReason" in v3 and "SBER911-300001" in v3 and "отозвать запрос" in v3
