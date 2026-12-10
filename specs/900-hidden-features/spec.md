# 900 Скрытые фичи

Статус: Скрыто · Актуально на: 10.12.2026 · Владелец: Стефан

Код этих фич сохранён, но в интерфейсе они выключены. Попутно не включать: возврат — отдельная задача со своей спецификацией и проверкой.

## Перечень

| Фича | Что делала | Почему скрыта | Как вернуть | Где код |
|---|---|---|---|---|
| Автотестирование | Генерация автотестов по проекту, запуск прогонов, дерево тестов, проверка сборок | Решение владельца; раздел не используется | Восстановить рендер в `frontend/app/(app)/auto-model/page.tsx` и пункт в `Sidebar.tsx` | `AutoModelSection.tsx`, `AutotestRunPanel.tsx`, `frontend/components/autotest/`, `backend/api/autotests_gen.py`, `autotest_runs.py` |
| Ревизор | Данные стендов для сверки | Нет доступа к API стендов; ждёт доработки через веб-коннекторы | Восстановить `frontend/app/(app)/revisor/page.tsx` и пункт меню | `RevisorSection.tsx`, `backend/api/revisor.py` |
| Веб-коннекторы и MCP для GigaCode | Запись и повтор действий на сайтах (Playwright), анализатор логов на сценариях, консоль dropup | Отключены 13.10.2026: тяжёлые зависимости (Playwright, Chrome) | `WEB_CONNECTORS_ENABLED = True` в `backend/main.py` и `frontend/lib/features.ts`, зависимости в `requirements.txt` | `webconnect/`, `backend/api/webconnect.py`, `WebConnectorsSection.tsx`, `mcp_server/`, `scripts/loom-mcp.sh` |
| Плитка «ТКС» (генератор данных) | Добавляет и удаляет участников ТКС и обновляет счётчик в БД | Решение владельца 04.12.2026 | Вернуть плитку из `HIDDEN_GENERATORS` в `EventGeneratorsSection.tsx` | `TcsGeneratorSection.tsx`, `TcsConfigPanel.tsx`, `backend/api/datagen.py`, `agents/datagen_*.py` |
| Плитка «Jobs» | Отдельный экран SQL-джобов | Решение владельца 04.12.2026: джобы создаются в окне скрипта алерта ([014](../014-alerts-scripts/spec.md)) | Вернуть плитку из `HIDDEN_GENERATORS` | `JobsSection.tsx`, `backend/api/jobs.py` (API используется алертами) |
| Панель Эфира на Главной | Чат, почта, встречи на Главной | Решение владельца 23.11.2026 | Вернуть панель в `DashboardSection.tsx` | `frontend/components/dashboard/ChatPanel.tsx`, `EtherDialogs.tsx` |
| Профили GigaChat и пользовательские провайдеры LLM | Прямые вызовы GigaChat и совместимых API | Решение владельца 04.12.2026: один провайдер — мост GigaCode | `LLM_ONLY_BRIDGE = False` в `agents/llm_client.py` | `agents/llm_client.py` (`GIGA_PROFILES`) |

## Требования к скрытым фичам

- **FR-1.** Система не должна показывать скрытые разделы и плитки в меню и хабе.
- **FR-2.** Когда пользователь открывает старую ссылку скрытого раздела (`/auto-model`, `/revisor`, `/alerts`, `/jobs`), система должна перенаправить его в действующий раздел.
- **FR-3.** Где `WEB_CONNECTORS_ENABLED = False`, система не должна подключать роутер `webconnect`.
- **FR-4.** Код, тесты и сохранённые данные скрытых фич должны сохраняться без удаления.

## Проверки

- `tests/test_webconnect_api.py`, `test_webconnect_templates.py`, `test_mcp_server.py`, `test_datagen_*.py` продолжают проходить на сохранённом коде.
