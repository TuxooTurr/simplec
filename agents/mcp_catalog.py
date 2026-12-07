"""
Каталог MCP-серверов Sber911 для папки «MCP-серверы» в «Генераторах событий».

Источник — требования Confluence (выгрузка PDF 07.12.2026): карточка MCP в реестре инструментов (inputSchema)
и таблицы «Входные параметры» в описании каждого инструмента. Где карточка и описание расходятся, в каталог
попадает объединение: инструмент только из карточки или только из описания помечен в note.

Один сервер = один мультискрипт, один инструмент = ветка скрипта, поле ветки = аргумент tools/call.
Скрипты строит agents/mcp_scripts.py. Поменяли каталог — поднимите CATALOG_VERSION: при следующем запуске
бэкенда скрипты папки пересоберутся.

Поле: name — аргумент (через точку — вложенный объект, attributes.title → {"attributes": {"title": …}});
kind — как превратить текст поля в значение:
  string | integer | number | boolean | ms (Unix-время в мс: число, now, -3h, -30m, -2d, 2026-12-07 10:00) |
  array:string | array:integer | array:number (через запятую, «;» или с новой строки; можно JSON-массив) |
  json (объект или массив целиком) | jsontext (JSON, отправляется строкой) | uuid | uuid7 (пусто — сгенерировать);
req — обязательный; desc — подпись поля; ex — пример (серая подсказка); enum — варианты выбора.
"""

from __future__ import annotations

CATALOG_VERSION = 1

# Подключение ИФТ — как у MCP-скриптов папки «MCP/шаблон»: брокеры, mcp-in/mcp-out, токен агента-отправителя.
IFT = {
    "brokers": ["tvldq-sber00010.delta.sbrf.ru:9092", "tvldq-sber00011.delta.sbrf.ru:9092"],
    "in_topic": "mcp-in",
    "out_topic": "mcp-out",
    "jwt_kid": "428767806807497946486321640986937786342747736979",
    "sender_agent": "sber.service_proxy.mcpTools-hpi-agent",
    "sender_id_aef": "CI09912231",
    "recipient_id_aef": "CI10148116",
    "system_ci": "CI15451717",
    "agent_model": "GigaChat-3-Ultra-preview",
}

LINK_TYPES = ["INCIDENT", "SM_INCIDENT", "SM_INCIDENT_TS", "PROBLEM", "SM_PROBLEM", "SM_CHANGE_REQUEST",
              "SM_ROUTINEWORK_TASK", "ROUTINEWORK_TASK", "SM_RISK", "RISK", "SM_DATA_RISK", "SM_ROUTINEWORK",
              "REQUEST", "JIRA_BUG"]

CI_CATEGORIES = "Сервер, Кластер виртуализации, Информационные ресурсы, Составной ИР, Стенд"


def f(name: str, kind: str = "string", req: bool = True, desc: str = "", ex: str = "", enum: list[str] | None = None) -> dict:
    return {"name": name, "kind": kind, "req": req, "desc": desc, "ex": ex, "enum": enum or []}


def incident_id(ex: str = "INC0000700316") -> dict:
    return f("incidentSmId", desc="Идентификатор инцидента в SM", ex=ex)


def config_element(ex: str = "CI01245836", desc: str = "Идентификатор КЭ (ИТ-услуги) в SM") -> dict:
    return f("configElementSmId", desc=desc, ex=ex)


SERVERS: list[dict] = [
    {
        "id": "zno_details", "title": "ЗНО", "recipient": "sber.support_platform.mcp_zno_details",
        "doc": "МСР-сервер ЗНО (mcp_zno_details) v5",
        "tools": [
            {"name": "getZnoDetails", "title": "Статус и дата регистрации ЗНО", "params": [
                f("znoNumber", "array:string", desc="Номера ЗНО, не больше 100, без повторов", ex="SR0000014626")]},
        ],
    },
    {
        "id": "linked_objects", "title": "Связи объектов", "recipient": "sber.support_platform.mcp_linked_objects",
        "doc": "МСР-сервер связей объектов (mcp_links_objects) v19",
        "note": "Имя в карточке — mcp_linked_objects (в заголовке страницы — mcp_links_objects).",
        "tools": [
            {"name": "getLinkedObjects", "title": "Связанные объекты и типы связей", "params": [
                f("objectId", desc="Идентификатор исходного объекта", ex="INC0000700316"),
                f("sourceType", desc="Тип исходного объекта", ex="SM_INCIDENT", enum=LINK_TYPES),
                f("objectType", "array:string", False, "Типы связанных объектов (ИЛИ)", "SM_INCIDENT", enum=LINK_TYPES),
                f("linkTypes", "array:string", False, "Типы связей (ИЛИ); пусто — все",
                  "CAUSE_EFFECT", enum=["CAUSE_EFFECT", "MASTER_DOUBLE", "SOLVED_CALLED", "EXTERNAL_LINK"]),
                f("updateSeq", "integer", False, "updateSeq, с которого вернуть данные (первый запрос — 0)", "0"),
                f("pageSize", "integer", False, "Связей на странице, 1–200 (по умолчанию 50)", "50"),
            ]},
        ],
    },
    {
        "id": "maintenance_activities", "title": "Внедрения", "recipient": "sber.support_platform.mcp_maintenance_activities",
        "doc": "MCP-сервер Внедрений (mcp_maintenance_activities) v48",
        "tools": [
            {"name": "getMaintenanceActivities", "title": "Внедрения и ЗНИ на услуге за период", "params": [
                config_element("CI17362884", "ID КЭ (ИТ-услуги) в SM"),
                f("dateFrom", "ms", desc="Начало интервала, Unix мс", ex="-24h"),
                f("dateTo", "ms", desc="Конец интервала, Unix мс", ex="now"),
            ]},
            {"name": "getMaintenanceActivitiesSystems", "title": "Внедрения на смежных АС по инциденту", "params": [
                incident_id()]},
        ],
    },
    {
        "id": "instruction", "title": "Инструкции Платформы", "recipient": "sber.support_platform.mcp_instruction",
        "doc": "MCP-сервер Инструкций Платформы (mcp_instruction) v9",
        "tools": [
            {"name": "getInstructionByIncidentDescription", "title": "Инструкции по саммари инцидента", "params": [
                config_element("CI06177281", "ИД КЭ (CI) ИТ-услуги, по которой возник инцидент"),
                f("systemName", req=False, desc="Наименование ИТ-услуги (КЭ)", ex="Кассовый центр. Ядро"),
                f("incidentProblems", desc="Саммари описания инцидента, до 4000 символов", ex="CORE_IN_PPRBI_LATENCY_KAFKA"),
            ]},
        ],
    },
    {
        "id": "incident", "title": "Инциденты", "recipient": "sber.support_platform.mcp_incident",
        "doc": "MCP-сервер Инцидентов (mcp_incident) v106",
        "tools": [
            {"name": "requestIncidentInstruction", "title": "Инструкция по инциденту", "params": [incident_id("IM012546855")]},
            {"name": "getActiveIncidentsByConfigElement", "title": "Активные инциденты по КЭ за 30 дней", "params": [config_element()]},
            {"name": "getIncidentDetails", "title": "Детали инцидента", "params": [incident_id("IM012546855")]},
            {"name": "getIncidentMarkers", "title": "Маркеры инцидента", "params": [incident_id()]},
            {"name": "getActiveIncidentsForSystems", "title": "Активные инциденты на смежных услугах",
             "note": "В требованиях: не используется по состоянию на 26.10.2026.", "params": [config_element()]},
            {"name": "getLinkedIncidents", "title": "Связанные инциденты (мастер/дубль, причина/следствие)", "params": [incident_id()]},
            {"name": "getPollResultByConfigElement", "title": "Результаты опроса по влиянию на АС",
             "note": "Есть только в карточке MCP, отдельного описания нет.", "params": [incident_id()]},
            {"name": "getPotentialIncidentDoubles", "title": "Потенциальные дубли инцидента",
             "note": "Есть только в описании (v9), в карточке MCP нет.", "params": [incident_id("INC0001393565")]},
            {"name": "getIncidentDeduplicationAttributes", "title": "Якорные атрибуты дедубликации",
             "note": "Есть только в описании (v12), в карточке MCP нет.", "params": [incident_id("INC0001689777")]},
        ],
    },
    {
        "id": "config_element", "title": "ИТ-услуги", "recipient": "sber.support_platform.mcp_config_element",
        "doc": "MCP-сервер ИТ-Услуг (mcp_config_element) v3",
        "note": "Карточки MCP в требованиях нет: адресат взят из заголовка страницы.",
        "tools": [
            {"name": "getResponsibleByConfigElement", "title": "Ответственные по КЭ", "params": [config_element()]},
            {"name": "getTechStandartList", "title": "Техстандарты по ИТ-услуге", "params": [config_element()]},
        ],
    },
    {
        "id": "conference", "title": "Конференции", "recipient": "sber.support_platform.mcp_conference",
        "doc": "MCP-сервер Конференций (mcp_conference) v17",
        "tools": [
            {"name": "getTcsTemplateByIncidentDescription", "title": "Шаблоны ТКС по описанию инцидента", "params": [
                f("userId", "integer", desc="ID пользователя", ex="9631"),
                f("systemSmId", desc="SM ID ИТ-услуги, на которой зарегистрирован инцидент", ex="CI03562664"),
                f("systemName", desc="Название ИТ-услуги", ex="Data Quality"),
                f("incidentDescription", desc="Описание инцидента, до 4096 символов", ex="Не проходят платежи"),
            ]},
            {"name": "requestIncidentTranscription", "title": "Транскрибация по инциденту", "params": [incident_id("IM012546855")]},
        ],
    },
    {
        "id": "system_monitoring", "title": "Мониторинг услуг", "recipient": "sber.support_platform.mcp_system_monitoring",
        "doc": "MCP-сервер Мониторинга Услуг (mcp_system_monitoring) v45",
        "tools": [
            {"name": "getDeviationsByConfigElement", "title": "Метрики с отклонениями (период ≤ 3 ч)", "params": [
                config_element("CI98739506", "ID КЭ (ИТ-услуги) в SM"),
                f("dateFrom", "ms", desc="Нижняя граница, Unix мс; период не больше 3 часов", ex="-3h"),
                f("dateTo", "ms", desc="Верхняя граница, Unix мс", ex="now"),
            ]},
            {"name": "getCallCenterMetrics", "title": "Метрики ЕРКЦ и ЦКР за 15 минут", "params": []},
        ],
    },
    {
        "id": "api_health_check", "title": "Мониторинг API ИТ-услуг", "recipient": "sber.support_platform.mcp_api_health_check",
        "doc": "MCP-сервер Мониторинга API ИТ-Услуг (mcp_api_health_check) v2",
        "note": "Карточки MCP в требованиях нет: адресат взят из заголовка страницы.",
        "tools": [
            {"name": "getDetailCardSystem", "title": "Детальная карточка ИТ-услуги", "params": [
                f("systemCi", desc="КЭ ИТ-услуги (из SM)", ex="CI05084263")]},
        ],
    },
    {
        "id": "workgroup", "title": "РМДС (рабочие группы)", "recipient": "sber.support_platform.mcp_workgroup",
        "doc": "MCP-сервер РМДС (mcp_workgroup) v76",
        "tools": [
            {"name": "getResponsibleByConfigElement", "title": "Ответственные по КЭ",
             "note": "Есть в карточке MCP РМДС; описание — на странице MCP ИТ-услуг.", "params": [config_element()]},
            {"name": "getCiRelations", "title": "Ресурсно-сервисная модель КЭ", "params": [
                f("ci", desc="Идентификатор конфигурационного элемента", ex="CI05084263")]},
            {"name": "getInformationResources", "title": "Иерархия КЭ до информационных ресурсов", "params": [
                f("ci", desc="Идентификатор КЭ уровня АС или ФП", ex="CI05084263")]},
            {"name": "getMprCiRelations", "title": "Взаимосвязи КЭ для МпР", "params": [
                f("rootCi", desc="Корневой КЭ (ИТ-услуга/ФП/Модуль/Стенд)", ex="CI05084263"),
                f("relatedCis", "array:string", desc="КЭ, связанные с МпР (до 1100)", ex="CI05084264, CI05084265"),
                f("categories", "array:string", False, "Категории КЭ в иерархии; пусто — набор по умолчанию", CI_CATEGORIES),
            ]},
            {"name": "getLinkedMprCiRelations", "title": "Взаимосвязи КЭ из карточки МпР", "params": [
                f("rootCi", desc="Корневой КЭ (ИТ-услуга/ФП/Модуль/Стенд)", ex="CI05084263"),
                f("relatedCis", "array:string", desc="КЭ, связанные с МпР (до 1100)", ex="CI05084264, CI05084265"),
                f("categories", "array:string", False, "Категории КЭ в иерархии; пусто — набор по умолчанию", CI_CATEGORIES),
            ]},
            {"name": "getCiDropAppClusters", "title": "Связанные кластеры DropApp",
             "note": "Есть только в описании (v7), в карточке MCP нет.", "params": [
                f("rootCi", desc="Корневой КЭ (ИТ-услуга/ФП/Модуль/Стенд)", ex="CI05084263")]},
            {"name": "getTechStandards", "title": "Техстандарты по инциденту",
             "note": "Так в карточке MCP (вход — инцидент); в описании v6 — getTechStandartList по КЭ.", "params": [
                incident_id()]},
            {"name": "getTechStandartList", "title": "Техстандарты по КЭ",
             "note": "Так в описании v6; в карточке MCP — getTechStandards по инциденту.", "params": [config_element()]},
        ],
    },
    {
        "id": "installed_software", "title": "UCMDB (установленное ПО)", "recipient": "sber.support_platform.mcp_installed_software",
        "doc": "MCP-сервер UCMDB (mcp_installed_software) v20",
        "tools": [
            {"name": "getInstalledSoftware", "title": "Установленное ПО на серверах", "params": [
                f("serversSmIds", "array:string", desc="SM ИД серверов, до 50", ex="CI03298191, CI03298202")]},
        ],
    },
    {
        "id": "mpr", "title": "МПР", "recipient": "sber.support_platform.mcp_mpr",
        "doc": "MCP-сервер МПР (mcp_mpr_server) v8",
        "tools": [
            {"name": "setMprPlatformProcessingResult", "title": "Результат классификации МПР", "params": [
                f("mprId", desc="Номер МпР", ex="RSKT00640438"),
                f("classifier", req=False, desc="Результат классификации", ex="CHANGE", enum=["RUN", "CHANGE"]),
                f("status", req=False, desc="Статус классификации", ex="COMPLETED", enum=["IN_PROGRESS", "ERROR", "COMPLETED"]),
                f("comment", req=False, desc="Комментарий агента, до 2000 символов", ex="Классифицировано автотестом"),
            ]},
        ],
    },
    {
        "id": "mpr_reports", "title": "Отчёты МПР", "recipient": "sber.support_platform.mcp_mpr_reports",
        "doc": "MCP-сервер отчетов МПР (mcp_mpr_reports) v17",
        "tools": [
            {"name": "getMprReport", "title": "Отчёт по МПР", "params": [
                f("mprId", desc="Номер МпР", ex="RSKT00640438"),
                f("containers", "array:string", False, "Контейнеры для фильтра", "app-container"),
                f("namespaces", "array:string", False, "Namespace для фильтра", "ci01234567-namespace"),
                f("ciIrIds", "array:string", False, "КЭ ИР для фильтра", "CI05084264"),
            ]},
        ],
    },
    {
        "id": "dit_info", "title": "Список ДИТ", "recipient": "sber.support_platform.mcp_dit_info",
        "doc": "MCP-сервер получения списка ДИТов (mcp_dit_info) v6",
        "tools": [{"name": "getDitInfo", "title": "Все ДИТ банка", "params": []}],
    },
    {
        "id": "context", "title": "Управление контекстом", "recipient": "sber.support_platform.mcp_context",
        "doc": "MCP-сервер управления контекстом (mcp_context) v9",
        "tools": [
            {"name": "getContext", "title": "Получить контекст", "params": [
                f("layerType", desc="Тип слоя", ex="incident"),
                f("layerId", "number", desc="Идентификатор объекта", ex="123456"),
            ]},
            {"name": "setContext", "title": "Сохранить контекст", "params": [
                f("layerType", desc="Тип слоя", ex="incident"),
                f("layerId", "number", desc="Идентификатор объекта", ex="123456"),
                f("context", desc="Контекст", ex="Текст контекста"),
                f("userId", "number", False, "Идентификатор пользователя", "9631"),
            ]},
        ],
    },
    {
        "id": "event", "title": "События", "recipient": "sber.support_platform.mcp_event",
        "doc": "MCP-сервер сервиса Событий (mcp_event) v27",
        "tools": [
            {"name": "createEventBeginChat", "title": "Создать событие и начать чат", "params": [
                f("type", req=False, desc="Тип события (по умолчанию reflexAlert)", ex="reflexAlert"),
                f("title", req=False, desc="Заголовок события", ex="Тестовое событие"),
                f("status", req=False, desc="Статус события (по умолчанию in_progress)", ex="in_progress"),
                f("description", req=False, desc="Описание события", ex="Создано из Shark"),
                f("contextId", req=False, desc="Внешний ключ события", ex="shark-test-1"),
                f("configElementId", "integer", False, "ИД КЭ (системы) события", "1024"),
                f("configElementIds", "array:integer", False, "Список ИД КЭ (систем) события", "1024, 2048"),
            ]},
            {"name": "createChatInfoMessage", "title": "Информационное сообщение в чат", "params": [
                f("eventId", "integer", desc="ИД события", ex="1001"),
                f("text", req=False, desc="Текст сообщения", ex="Проверка связи"),
                f("contextId", req=False, desc="Внешний ключ события", ex="shark-test-1"),
            ]},
            {"name": "finishProcessingEvent", "title": "Завершить обработку события", "params": [
                f("eventId", "integer", desc="ИД события", ex="1001"),
                f("text", req=False, desc="Текст сообщения (по умолчанию «Событие обработано»)", ex="Событие обработано"),
                f("contextId", req=False, desc="Внешний ключ события", ex="shark-test-1"),
            ]},
            {"name": "createChatErrorMessage", "title": "Сообщение об ошибке обработки", "params": [
                f("eventId", "integer", desc="ИД события", ex="1001"),
                f("text", req=False, desc="Текст сообщения об ошибке", ex="Ошибка обработки"),
                f("contextId", req=False, desc="Внешний ключ события", ex="shark-test-1"),
            ]},
            {"name": "createChatQuestion", "title": "Вопрос пользователю с обязательным ответом", "params": [
                f("eventId", "integer", desc="ИД события", ex="1001"),
                f("request", req=False, desc="Текст вопроса", ex="Подтвердите перезапуск"),
                f("content", "jsontext", False, "Варианты ответа (JSON-строка с style и components); пусто — кнопка «Ответить»",
                  '{"style": "request", "components": [{"type": "button", "settings": {"name": "reply", "label": "Ответить", "order": 1, "action": "reply"}}]}'),
                f("contextId", req=False, desc="Внешний ключ события", ex="shark-test-1"),
            ]},
            {"name": "createChatErrorRequestMessage", "title": "Вопрос пользователю по ошибке", "params": [
                f("eventId", "integer", desc="ИД события", ex="1001"),
                f("requestByError", req=False, desc="Текст вопроса об ошибке", ex="Повторить попытку?"),
                f("content", "jsontext", False, "Варианты ответа (JSON-строка с style и components); пусто — кнопка «Ответить»",
                  '{"style": "error_request", "components": [{"type": "button", "settings": {"name": "reply", "label": "Ответить", "order": 1, "action": "reply"}}]}'),
                f("contextId", req=False, desc="Внешний ключ события", ex="shark-test-1"),
            ]},
        ],
    },
    {
        "id": "approval", "title": "Согласования", "recipient": "sber.support_platform.mcp_approval",
        "doc": "MCP-сервер Согласований (mcp_approval) v28",
        "tools": [
            {"name": "createActConfirmationRequest", "title": "Запрос на согласование",
             "note": "Карточка V2.0: обязательны также approvalTimeout и notificationEnabled.", "params": [
                f("uuid", "uuid", desc="UUID запроса на согласование; пусто — сгенерировать", ex="авто"),
                f("actDescription", "json", desc="Объект согласования (JSON-объект)", ex='{"plan": "Перезапуск сервиса"}'),
                f("approverList", "array:number", desc="Табельные номера согласующих", ex="1234567, 7654321"),
                f("quorum", "number", desc="Кворум — минимум голосов для согласования", ex="1"),
                f("approvalTimeout", "number", desc="Продолжительность согласования", ex="3600"),
                f("notificationEnabled", "boolean", desc="Уведомления через сервис согласования", ex="false", enum=["true", "false"]),
                f("contextId", req=False, desc="ID контекста", ex="shark-test-1"),
                f("actTemplate", req=False, desc="Шаблон превращения объекта в текст для формы согласования", ex="План: {plan}"),
            ]},
        ],
    },
    {
        "id": "change_request", "title": "Регистрация ЗнИ", "recipient": None,
        "doc": "MCP-сервер регистрации ЗнИ v13",
        "note": "Карточка MCP в требованиях — TBD: имя адресата вводится полем «Адресат MCP».",
        "tools": [
            {"name": "registerChangeRequest", "title": "Валидация плана и регистрация ЗнИ", "params": [
                f("generation_id", "uuid7", desc="Идентификатор генерации (uuid7); пусто — сгенерировать", ex="авто"),
                f("risk", desc="Уровень риска", ex="Низкий", enum=["Низкий", "Средний", "Высокий", "Высокий плюс"]),
                f("tables", "json", desc="Таблицы плана работ: ключ — название, значение — Markdown",
                  ex='{"План работ": "| Шаг | Действие |\\n|---|---|\\n| 1 | Обновить ПО |"}'),
                f("attributes.ChangeTimeStart", desc="Плановое начало, дд.ММ.гггг ЧЧ:мм", ex="01.09.2026 17:00"),
                f("attributes.ChangeTimeEnd", desc="Плановое окончание, дд.ММ.гггг ЧЧ:мм", ex="05.09.2026 17:00"),
                f("attributes.title", desc="Краткое содержание, до 255 символов", ex="Обновление ПО на серверах ЦОД"),
                f("attributes.description", req=False, desc="Общая информация", ex="Тестовая ЗнИ из Shark"),
                f("attributes.ContactName", desc="Инициатор", ex="Пример Н.Г. (396221)"),
                f("attributes.assignee", desc="Координатор ID", ex="Пример Н. Г. (00005989)"),
                f("attributes.manager", desc="Менеджер внедрения / Заказчик ID", ex="Пример Н. Г. (00005990)"),
                f("attributes.service", desc="ID КЭ услуги", ex="CI00149215"),
                f("attributes.assignmentGroup", desc="Группа координаторов ID", ex="Фабрика Инсталляций (00019664)"),
                f("attributes.priority", desc="Приоритет", ex="Средний",
                  enum=["Критический", "Высокий плюс", "Высокий", "Средний", "Низкий"]),
                f("attributes.significance", desc="Срочность", ex="Обычное", enum=["Обычное", "Срочное", "Чрезвычайное"]),
                f("attributes.initialImpact", desc="Влияние внедрения", ex="Без влияния",
                  enum=["Без влияния", "Нет влияния", "Один пользователь/устройство", "Одно подразделение/ВСП",
                        "Пользователи ЦА", "Пользователи ТБ или ДЗО"]),
                f("attributes.sbIntegrationImpact", desc="Влияние на смежные сервисы", ex="Нет", enum=["Да", "Нет"]),
                f("attributes.sbPlanServiceUnavailability", desc="Недоступность ИТ-услуг", ex="Не планируется",
                  enum=["Планируется", "Не планируется", "Возможна потенциальная недоступность"]),
                f("attributes.sbRollbackPossibility", desc="Запланирована ЗНР на откат", ex="Нет", enum=["Да", "Нет"]),
                f("attributes.SourceName", desc="Система-источник", ex="MPR"),
                f("attributes.tplID", desc="ID модели ЗНИ: тестовые стенды — 10000811, ПРОМ — 10000976", ex="10000811",
                  enum=["10000811", "10000976"]),
            ]},
        ],
    },
]
