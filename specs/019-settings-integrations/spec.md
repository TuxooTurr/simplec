# 019 Настройки, интеграции и LLM-мост

Статус: Реализовано · Актуально на: 10.12.2026 · Владелец: Стефан

## Проблема и цель

Shark работает с десятком корпоративных систем. Подключения настраиваются в одном месте, секреты не попадают в репозиторий, а все вызовы LLM идут через один локальный мост GigaCode.

## Пользователи и доступ

Все вошедшие пользователи (роль одна — `superuser`). Часть форм (PVS, Проверка UI, служебные хранилища) по смыслу — для администратора Shark.

## Сценарии

1. Как пользователь, я открываю «Настройки» из меню шапки и вижу вкладки «Интеграции», «Подключения», «Резервная копия».
2. Как пользователь, я ввожу логин и пароль Сигмы один раз и получаю маркеры Jira и Confluence.
3. Как пользователь, я выбираю модель LLM из списка моста — выбор действует на все вызовы.
4. Как администратор, я настраиваю и проверяю подключения: PVS, Эфир, Pixso, Проверка UI, Kafka, базы тестовых данных, PostgreSQL приложения.

## Требования

- **FR-1.** Система должна показывать карточки интеграций: Jira, Confluence, Allure TestOps, Bitbucket, Jenkins, LLM-провайдеры, PVS MCP, Эфир MCP, Pixso MCP, Проверка UI, Kafka, базы для тестовых данных, служебные хранилища.
- **FR-2.** Система должна использовать один LLM-провайдер — локальный мост GigaCode (`BRIDGE_ID = "gigacode"`): адрес и ключ из `GIGACODE_BRIDGE_PORT` и `GIGACODE_BRIDGE_KEY` во внешнем `SHARK_ENV_FILE`, без ввода в интерфейсе.
- **FR-3.** Система должна брать модель в порядке: выбор в «LLM-провайдерах» из `/v1/models` моста (`DATA_DIR/llm_bridge.json`) → `GIGACODE_BRIDGE_MODEL` → модель по умолчанию; любой другой id модели уходит в мост.
- **FR-4.** Где `LLM_ONLY_BRIDGE = False`, система должна включать сохранённый код профилей GigaChat (Личный, Corp, IFT) и пользовательских chat/completions-совместимых провайдеров.
- **FR-5.** Система должна передавать выбранную модель явно из `WorkspaceContext` в каждый вызов LLM.
- **FR-6.** Система должна отдавать секреты наружу маской; сохранение маски оставляет прежнее значение.
- **FR-7.** Система должна шифровать сохранённые пароли PVS, Эфира, Pixso и входа Проверки UI ключом установки (`SIMPLETEST_SECRET_KEY` или `SIMPLETEST_SECRET_KEY_FILE`).
- **FR-8.** Система должна подключать Эфир по кнопке через вход в изолированном профиле браузера; session-cookie хранится зашифрованной на бэкенде.
- **FR-9.** Система должна давать проверку каждого подключения кнопкой и показывать причину ошибки.
- **FR-10.** Когда бэкенд стартует, система должна перенести сохранённые настройки в переменные окружения процесса (`apply_saved_settings_to_env`).
- **FR-11.** Система не должна отключать проверку TLS по умолчанию; используется корпоративная цепочка CA и клиентские сертификаты.

## Нефункциональные требования

- `.env` и `frontend/.env.local` отслеживаются Git: новые секреты туда не добавляются.
- Ключ шифрования не входит в резервную копию и не меняется попутно.

## Критерии приёмки

- **AC-1** (FR-3). Дано: в «LLM-провайдерах» выбрана модель X, в окружении задана Y. Тогда все вызовы LLM идут с моделью X.
- **AC-2** (FR-6). Дано: маркер Jira сохранён. Когда открыта форма, тогда маркер показан маской; сохранение формы без правки маркер не меняет.
- **AC-3** (FR-7). Дано: сохранён пароль PVS. Тогда в хранилище он зашифрован, а без ключа установки не читается.

## Вне рамок

- Ввод ключа моста GigaCode в интерфейсе.

## Реализация

| Слой | Где |
|---|---|
| Интерфейс | `frontend/components/sections/SettingsSection.tsx`, `frontend/components/settings/` (`LlmSettings.tsx` и др.), `JiraSettingsBlock.tsx`, `ConfluenceSettingsBlock.tsx`, `LLMStatusBar.tsx` |
| Клиент | `frontend/lib/settingsApi.ts`, `confluenceApi.ts`, `etherApi.ts`, `pixso.ts` |
| API | `backend/api/app_settings.py`, `system.py` (`/api/system/bridge/...`), `corp_auth.py`, `confluence.py`, `jira_defects.py` (настройки Jira), `ether_connect.py`, `pixso.py`, `mcp_logs.py` (PVS) |
| Логика | `agents/llm_client.py`, `agents/ether_login.py`, `agents/ether_mcp.py`, `agents/pixso_mcp.py` |
| Хранилище | `metrics_settings`, `db/secure_config.py`, `db/ether_credentials.py`, `db/pvs_credentials.py`, `DATA_DIR/llm_bridge.json` |
| Конфигурация | `SHARK_ENV_FILE` (пример — `config/corporate.env.example`), `~/.simpletest/shark-corp.env` |

## Совместимость данных

Сохраняются каталог `~/.simpletest/`, переменные `SIMPLETEST_SECRET_KEY`, `SIMPLETEST_SECRET_KEY_FILE` и ключи `metrics_settings`.

## Проверки

- `tests/test_bridge_models.py`, `test_llm_only_bridge.py`, `test_llm_qwen_thinking.py`, `test_llm_kimi.py`, `test_llm_tls.py`, `test_gigachat_profiles.py`, `test_confluence.py`, `test_ether.py`, `test_http_pool.py`, `test_shark_doctor.py`, `test_missing_deps.py`, `test_mock_mode.py`.
- Подключения к корпоративным системам подтверждаются только в контуре (`bash scripts/restart.sh check`).

## Связанные документы

- [Запуск в корпоративном контуре](../../docs/gigacode-launch.md), [PVS MCP](../../docs/pvs-mcp.md), [Эфир MCP](../../docs/efir-mcp.md), [Корпоративный CA](../../certs/README.md)
