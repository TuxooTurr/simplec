# «Проверка UI» — smoke интерфейсов и ошибки API-методов в SberBrowser

Раздел `/ui-check` (рабочее название, меню «Проверка UI»). Пользователь составляет **сценарий** — шаги в браузере —
и запускает его в **SberBrowser** через локальный MCP-сервер расширения GigaCode **sberbro-devtools**
(вендор `chrome-devtools-mcp@1.9.0`, офлайн-сборка без телеметрии). Итог — вердикт `STATUS: PASS|FAIL|BLOCKED`
с находками: упавшие запросы (метод, адрес, статус, тело ответа), ошибки консоли, проваленные шаги, пустая страница,
скриншоты. Ценность — SberBrowser несёт корпоративные клиентские сертификаты, которых нет у обычного Playwright.

Два применения:

1. **Поиск ошибок в методах** — сценарий проходит экраны; всё, что UI запросил у бэкенда и получил ≥ порога
   (по умолчанию 400) или без HTTP-ответа (сеть, TLS, CORS), — находка с телом ответа (секреты замаскированы).
2. **Smoke интерфейсов** — шаги «открыть / нажать / ввести / дождаться / проверить текст или адрес» по сохранённому
   сценарию; провал шага — находка со скриншотом.

## Как составить сценарий

«Новый сценарий»:

| Источник | Что получается |
|---|---|
| Вручную | пустой сценарий или пресет «smoke URL» (открыть → скриншот → проверить консоль/сеть/DOM) |
| Из Zephyr | по ключу кейса (`SBER911-T1234`); с ИИ — шаги кейса переводятся в действия, без ИИ — каждый шаг становится заготовкой с исходным текстом и ожидаемым результатом |
| Из требований | документ из «Данных» (документ QA, если собран, иначе исходник) → черновик ИИ |
| По описанию | текст своими словами → черновик ИИ |
| Импорт JSON | файл или вставка формата v1 |

ИИ только **предлагает черновик**. Прогон исполняет сохранённый JSON без модели — иначе smoke не повторяем.
Модель не видит реальный DOM, поэтому опция «Сначала снять элементы стартовой страницы» открывает страницу в браузере
и передаёт модели реальные подписи кнопок и полей. Учётные данные модель не заполняет — такие шаги остаются заготовками.

Форма «Новый сценарий» открыта через `openForm`: черновик продолжает составляться, если свернуть форму или уйти из
раздела; готовый попадает в редактор (`pushDraft` в `lib/uiCheckWatch.ts`), уведомление — `notify()`.

### Шаг и «параметр фронта»

Каждый шаг — одно действие MCP. Элемент задаётся локатором:

| Способ | Пример | Как ищется |
|---|---|---|
| Подпись (`text`) | `Сборки` | имя узла в снапшоте дерева доступности; сначала точное совпадение, затем «содержит»; для «Ввести» предпочитаются поля, для «Нажать» — интерактивные узлы |
| `testid` | `search-input` | `[data-testid=…]` |
| CSS / XPath | `#search`, `//button[@type='submit']` | скрипт **только читает** DOM и возвращает имя элемента → элемент берётся из снапшота по имени |

Уточнения: **роль** (`button`, `link`, `textbox`…) сужает поиск, **№** выбирает N-е совпадение, **точно** — только
точная подпись. «Снять элементы» в редакторе подставляет реальные подписи в подсказки поля «Элемент».

Действия: `goto` (адрес полный или от базового), `click`, `fill`, `press_key`, `hover`, `wait_for`, `assert_text`,
`assert_url`, `screenshot`, `check` (консоль + сеть + DOM сейчас), `todo` (заготовка — сохранить можно, запустить нет).

Правка сохранённого сценария = новая версия (`<id>.v<N>.json`); прогон ссылается на версию. Можно запустить и
несохранённую редакцию — в отчёте помечается.

### Формат v1 (JSON)

```json
{
  "name": "Smoke главной Shark",
  "base_url": "http://localhost:3000",
  "viewport": {"width": 1440, "height": 900},
  "steps": [
    {"action": "goto", "url": "/"},
    {"action": "wait_for", "text": "Главная"},
    {"action": "click", "target": {"by": "text", "value": "Сборки", "role": "link"}},
    {"action": "fill", "target": {"by": "css", "value": "#search"}, "value": "SimpleTest"},
    {"action": "press_key", "key": "Enter"},
    {"action": "assert_text", "text": "Найдено", "expected": "Показаны результаты"},
    {"action": "screenshot", "name": "after-search"}
  ],
  "checks": {"console_levels_fail": ["error"], "network_status_fail_min": 400, "network_failed_fail": true, "dom_min_nodes": 10},
  "ignore": ["favicon", "DevTools"],
  "on_fail": "stop"
}
```

Модель и проверка — `agents/ui_check_scenario.py` (`problems()` говорит, что мешает сохранить или запустить).

## Вердикт

Семантика скилла `devtools-check`. Первая строка `verdict.md`:

```text
STATUS: PASS|FAIL|BLOCKED console_errors=N network_errors=N dom=ok|empty url=<итоговый>
```

- **FAIL** — есть находки. Severity: `high` — 5xx/запрос без ответа, проваленный шаг/проверка, пустая страница;
  `medium` — 4xx и ошибки консоли. «Failed to load resource … status of 404» и упавший запрос того же шага — один пункт,
  счётчики раздельные.
- **BLOCKED** — проверка не выполнена (MCP/браузер недоступен, страница не открылась, общий таймаут, отмена).
  Это **не** FAIL; частичный отчёт сохраняется, причина — `BLOCKED_REASON`.
- **PASS** — шаги выполнены, находок нет. Покрытие — только пройденные экраны, не «весь проект».
- `ignore` — подстрока (без учёта регистра) в тексте сообщения или адресе: такие события уходят в раздел Ignored и
  вердикт не меняют. Обрезанный MCP список запросов/консоли — в «Ограничения», а не «ошибок нет».

## Устройство

| Файл | Что делает |
|---|---|
| `agents/ui_check_scenario.py` | формат v1, локаторы, проверка, пресет |
| `agents/ui_check_mcp.py` | настройки и health; запуск MCP (stdio, минимальное окружение); вызов инструментов **по фактической схеме `tools/list`** (имена аргументов через `ARG_ALIASES`); разбор ответов (`parse_snapshot/network/console`); `redact()`; `MockBrowser` демо-режима |
| `agents/ui_check_runner.py` | исполнение шагов, сбор консоли и сети после каждого шага, находки, вердикт, `report.json`/`verdict.md`/`*.jsonl`/скриншоты; «Снять элементы» |
| `agents/ui_check_author.py` | черновики из Zephyr / требований / текста (промпт, разбор JSON модели, заготовки без ИИ) |
| `db/ui_check_store.py` | сценарии с версиями и прогоны в `DATA_DIR/ui_check/` (JSON), ротация, белый список артефактов |
| `backend/api/ui_check.py` | `/api/ui-check/*`: health, config, сценарии, черновики, снятие элементов, прогоны, артефакты |
| `frontend/lib/uiCheckApi.ts`, `uiCheckWatch.ts` | клиент API; слежение за прогоном вне раздела (итог — `notify()`) и приём черновиков |
| `frontend/components/sections/UiCheckSection.tsx`, `components/uicheck/*` | раздел, редактор, шаг, форма «Новый сценарий», отчёт |
| `scripts/ui_check_probe.py` | проба подключения на корп-машине |
| `tests/test_ui_check_*.py` | 32 теста без браузера: формат, хранилище, разбор, runner, настоящий stdio с фиктивным MCP-сервером, API |

Хранение (вне git):

```
DATA_DIR/ui_check/
  scenarios/<id>.json  <id>.v<N>.json
  runs/index.json      runs/<run_id>/ report.json verdict.md console.jsonl network.jsonl mcp-stderr.log tools.json shots/*.png
  inspect/<job>/       снятые страницы (последние 10)
  probe/<время>/       материалы scripts/ui_check_probe.py
```

Прогоны и снятие элементов — фоновые задачи в памяти процесса (бэкенд один worker). Браузер DevTools один на машину,
поэтому одновременно идёт одна браузерная задача на весь сервер (409 «Браузер DevTools занят … запустил …»).
Отменить прогон может запустивший или суперпользователь; отмена гасит оставшиеся шаги и группу процессов
(SDK `mcp` убивает `node` и браузер через `killpg`), собранные артефакты остаются. Прогоны, оставшиеся «running» после
перезапуска Shark, помечаются прерванными.

### API

`GET /api/ui-check/health` · `GET /config` (суперпользователь) · `GET|POST /scenarios` · `GET|PUT|DELETE /scenarios/{id}`
(`?version=`) · `GET /scenarios/{id}/versions` · `POST /scenarios/validate` · `POST /scenarios/preset` ·
`POST /drafts` (202) · `POST /inspect` (202) · `GET|DELETE /jobs/{id}` · `GET /jobs/{id}/screenshot` ·
`POST /runs` (202; `{scenario_id, version?}` или `{inline}`) · `GET /runs` · `GET /runs/{id}` · `POST /runs/{id}/cancel` ·
`DELETE /runs/{id}` · `GET /runs/{id}/files/{report.json|verdict.md|console.jsonl|network.jsonl|shots/*.png}`.
Всё под авторизацией Shark.

## Настройки (env бэкенда, `~/.simpletest/shark-corp.env`)

| Переменная | По умолчанию | Смысл |
|---|---|---|
| `UI_CHECK_ENABLED` | авто | `0` — выключить раздел |
| `UI_CHECK_MCP_ENTRY` | `~/.gigacode/extensions/sberbro-devtools/mcp/sberbro-devtools-mcp/run-sberbro-devtools-mcp.mjs` | стартовый скрипт MCP |
| `UI_CHECK_NODE` | `node` из PATH | Node.js ^20.19 / ^22.12 / 23+ |
| `UI_CHECK_BROWSER_PATH` | `/Applications/SberBrowser.app` (Linux `/usr/bin/sberbrowser-browser`) | передаётся дочернему процессу как `CHROME_DEVTOOLS_BROWSER_PATH` |
| `UI_CHECK_MODE` | `headless` | `headless` — `--isolated --headless`; `visible` — `--isolated`, видимое окно; `attach` — `--browser-url` |
| `UI_CHECK_ATTACH_URL` | — | для `attach`: `http://127.0.0.1:9222` (SberBrowser запущен с remote debugging) |
| `UI_CHECK_EXTRA_ARGS` | `[]` | JSON-массив доп. флагов; `--acceptInsecureCerts` отбрасывается (TLS не отключаем) |
| `UI_CHECK_TIMEOUT` | `600` | лимит всего прогона, с |
| `UI_CHECK_CALL_TIMEOUT` | `90` | лимит одного вызова MCP, с |
| `UI_CHECK_KEEP_RUNS` | `50` | сколько прогонов хранить |

Health: раздел доступен, если найден entry, Node подходящей версии и браузер (для `attach` — корректный адрес).
Иначе в разделе плашка с причиной; **сценарии составлять и сохранять можно**, выключен только запуск.
`SHARK_MOCK=1` — демо-браузер без SberBrowser (главная, «Сборки» с поиском, «Отчёты» с ошибкой API).

## Безопасность

- Дочерний процесс получает только `PATH`, `HOME`, локаль, `TMPDIR`, `DISPLAY`-переменные, `NODE_*`,
  `CHROME_DEVTOOLS_BROWSER_PATH*`, `SSL_CERT_FILE`. Секреты Shark (`SIMPLETEST_*`, токены, пароли) не наследуются — тест.
- Заголовки `cookie`/`authorization`/`x-*-token`, сессионные cookie и `password/token/secret` в теле маскируются
  `redact()` **до** записи на диск и выдачи в UI. Значение шага «Ввести» в поле пароля в отчёте — `••••`.
- Артефакты — только в `DATA_DIR`; выдаются по белому списку имён, `mcp-stderr.log` и локальные пути наружу не уходят.
- `evaluate_script` используется только для чтения DOM (поиск элемента по css/xpath/testid).
- Запрещённые классы инструментов (`browser_run_code_unsafe` и т. п.) Shark не вызывает; неизвестный инструмент — ошибка.
- Флаги запуска менять только после сверки с `node <entry> --help` (вендор закреплён SHA-256).
- Не храните в сценариях реальные пароли: шаг логина оставьте заготовкой или используйте режим `attach` с уже
  авторизованным SberBrowser.

## Подключение на корп-устройстве (для агента)

Код готов и покрыт тестами в MOCK. На корп-Mac с установленным sberbro-devtools осталось подключить и сверить формат.
Делать по порядку, каждый шаг — с проверкой.

1. **Код и запуск.** Обновить рабочую копию, `bash scripts/restart.sh`, затем `bash scripts/restart.sh check`.
   Новых зависимостей нет (`mcp`, `anyio` уже в requirements).
2. **Флаги.** `node ~/.gigacode/extensions/sberbro-devtools/mcp/sberbro-devtools-mcp/run-sberbro-devtools-mcp.mjs --help` —
   убедиться, что есть `--isolated`, `--headless`, `--browser-url`. Если имя флага другое — поправить
   `Settings.args()` в `agents/ui_check_mcp.py` и тест `test_child_process_gets_minimal_environment`.
3. **Проба без браузера.** `python scripts/ui_check_probe.py` — health зелёный, `tools/list` прочитан; в выводе
   «используемые Shark, но отсутствующие: нет». Схемы — в `DATA_DIR/ui_check/probe/<время>/tools-schemas.json`.
   Если имя аргумента отличается (например, `fill` принимает не `value`) — добавить синоним в `ARG_ALIASES`.
4. **Проба браузера.** `python scripts/ui_check_probe.py --url http://localhost:3000/` — ожидается
   «✓ Разбор ответов совпал с форматом». Если нет — сравнить `raw-*.txt` с регулярками `_NODE`, `_REQ`, `_MSG` в
   `agents/ui_check_mcp.py`, поправить и добавить сырой пример в `test_devtools_text_formats_are_parsed`.
5. **Smoke Shark.** В разделе: «Новый сценарий» → «Вручную», адрес `http://localhost:3000/` → «Запустить».
   Ожидается PASS или FAIL с понятными находками, скриншоты открываются.
6. **Корп-стенд с mTLS/SSO.** Пресет на страницу стенда. Возможные исходы:
   - PASS/FAIL — сертификат выбран автоматически, всё работает в `headless`;
   - BLOCKED или страница логина — в headless нет выбора сертификата / SSO-сессии во временном профиле. Тогда
     `UI_CHECK_MODE=visible` (окно, выбрать сертификат) или `attach`: запустить SberBrowser с
     `--remote-debugging-port=9222`, войти вручную, `UI_CHECK_MODE=attach`, `UI_CHECK_ATTACH_URL=http://127.0.0.1:9222`.
     Зафиксировать, какой режим сработал, в этом документе.
7. **Ошибки.** Битый адрес → BLOCKED «не открылась». Запущенная сессия GigaCode с devtools → BLOCKED
   «Закройте второй экземпляр» (без зависания). «Отменить» посреди прогона → «отменён», браузер закрыт
   (`ps aux | grep -i sberbrowser` пусто).
8. **Тесты.** `python -m pytest tests -q`, `npm run typecheck --prefix frontend`, `npm run build --prefix frontend`.

Что в коде — предположение до этой приёмки (не проверено на настоящем MCP): текстовые форматы ответов
chrome-devtools-mcp 1.9.0, имена аргументов (`navigate_page.type`, `take_screenshot.filePath`, `pageSize`), выбор
клиентского сертификата в headless. Всё это изолировано в `agents/ui_check_mcp.py` и проверяется шагами 2–6.

## Ограничения

- Работает только в Shark, запущенном на машине пользователя с рабочим столом (macOS). На сервере/в docker — health=down.
- Один прогон одновременно на машину (порт 9222 / один браузер DevTools).
- `uid` живут до перерисовки DOM — runner переснимает снапшот после каждого изменяющего шага.
- Элемент без доступного имени (иконка без `aria-label`) по css/xpath найдётся на странице, но не адресуется в
  снапшоте — понятная ошибка шага с советом добавить `aria-label`/`data-testid` или искать по подписи.
- Вложение скриншота в дефект Jira — отдельная задача (только явной кнопкой), в этот объём не входит.
- Сценарии и прогоны не входят в резервную копию `simpletest.backup`.
