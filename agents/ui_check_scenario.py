"""Сценарий «Проверки UI»: формат v1, проверка и описание шагов человеческим языком.

Сценарий — список шагов, которые runner исполняет в браузере через DevTools MCP (agents/ui_check_mcp.py).
Каждый шаг — одно действие: открыть адрес, нажать на элемент, ввести значение, дождаться текста, убедиться, что текст
или адрес на месте, снять скриншот. Элемент («параметр фронта») задаётся локатором:

  text   — видимое имя элемента из дерева доступности (подпись кнопки, ссылки, поля) — основной способ;
  testid — атрибут data-testid;  css — CSS-селектор;  xpath — XPath.

text ищется прямо в снапшоте страницы; css/xpath/testid сначала находят элемент на странице (скрипт только читает DOM),
затем — тот же элемент в снапшоте по его имени. `index` выбирает N-е совпадение (с 0), `role` сужает поиск.

Шаг `todo` — заготовка (сценарий из Zephyr/требований без уточнённого элемента): сохранить можно, запустить — нет.

Шаги без браузера:
  api       — HTTP-запрос к методу стенда (сценарии из OpenAPI); ожидаемый статус, поля JSON-ответа, текст в ответе.
              Подключение «Проверки UI» (сертификат и пароль) добавляет клиентский сертификат и, если включено, Basic.
  db_query  — SELECT к базе из «Тестовых данных»: проверка числа строк и значения, выборка значения в переменную.
Переменные: `save_as` сохраняет значение шага; дальше `{{имя}}` подставляется в адрес, значение, текст, заголовки,
тело и SQL. `{{auth.login}}` / `{{auth.password}}` — учётка стенда из подключения (в отчёте пароль маскируется).
Сценарий только из api/db_query запускается без браузера.
"""
from __future__ import annotations

import re
from typing import Literal, Optional
from urllib.parse import urljoin, urlsplit

from pydantic import BaseModel, Field, field_validator, model_validator

FORMAT_VERSION = 1
MAX_STEPS = 200
ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")

Action = Literal[
    "goto", "click", "fill", "press_key", "hover", "wait_for",
    "assert_text", "assert_url", "screenshot", "check", "todo", "api", "db_query",
]
LocatorKind = Literal["text", "testid", "css", "xpath"]

ACTION_LABELS: dict[str, str] = {
    "goto": "Открыть адрес",
    "click": "Нажать",
    "fill": "Ввести значение",
    "press_key": "Нажать клавишу",
    "hover": "Навести курсор",
    "wait_for": "Дождаться текста",
    "assert_text": "Проверить текст на странице",
    "assert_url": "Проверить адрес",
    "screenshot": "Скриншот",
    "check": "Проверить консоль и сеть",
    "todo": "Уточнить шаг",
    "api": "Запрос к API",
    "db_query": "Запрос к БД",
}
NEEDS_TARGET = {"click", "fill", "hover"}
NAVIGATING = {"goto", "click", "press_key"}
NO_BROWSER = {"api", "db_query", "todo"}
HTTP_METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS")
STATUS_RE = re.compile(r"^\s*[1-5](?:\d\d|xx)(?:\s*,\s*[1-5](?:\d\d|xx))*\s*$", re.I)
ROWS_RE = re.compile(r"^\s*(>=|<=|=|>|<)?\s*(\d{1,6})\s*$")
VAR_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,39}$")
VAR_REF_RE = re.compile(r"\{\{\s*([A-Za-z_][\w.]*)\s*\}\}")
AUTH_VARS = {"auth.login", "auth.password"}
SELECT_RE = re.compile(r"^\s*(SELECT|WITH)\b", re.I)
DEFAULT_IGNORE = ["favicon", "DevTools"]          # исключения нового сценария (вручную, пресет, черновик)


class Target(BaseModel):
    """Элемент страницы («параметр фронта»)."""
    by: LocatorKind = "text"
    value: str = Field(default="", max_length=500)
    role: str = Field(default="", max_length=60)
    index: int = Field(default=0, ge=0, le=50)
    exact: bool = False

    def describe(self) -> str:
        label = {"text": "«{}»", "testid": "data-testid={}", "css": "css {}", "xpath": "xpath {}"}[self.by]
        out = label.format(self.value)
        if self.role:
            out = f"{self.role} {out}"
        return out + (f" №{self.index + 1}" if self.index else "")


class Step(BaseModel):
    action: Action
    url: str = Field(default="", max_length=2000)
    target: Optional[Target] = None
    value: str = Field(default="", max_length=5000)
    key: str = Field(default="", max_length=60)
    text: str = Field(default="", max_length=500)
    name: str = Field(default="", max_length=80)
    timeout_s: int = Field(default=0, ge=0, le=300)
    note: str = Field(default="", max_length=2000)
    expected: str = Field(default="", max_length=2000)
    # api — запрос к методу; url — путь от базового адреса или полный адрес
    method: str = Field(default="", max_length=10)
    headers: dict[str, str] = Field(default_factory=dict, max_length=50)
    body: str = Field(default="", max_length=100000)
    expect_status: str = Field(default="", max_length=60)        # «200», «2xx», «200,201», «4xx»; пусто — 2xx
    expect_json: list[str] = Field(default_factory=list, max_length=50)   # пути полей ответа: id, items.0.name
    use_auth: bool = True                                         # сертификат/Basic из подключения «Проверки UI»
    # db_query — SELECT к базе «Тестовых данных»; text — значение, которое должно быть в первой строке
    connection_id: str = Field(default="", max_length=64)
    sql: str = Field(default="", max_length=20000)
    expect_rows: str = Field(default="", max_length=20)          # «>=1», «0», «=3»; пусто — без проверки
    # переменная: значение шага (поле JSON ответа / колонка первой строки) → {{save_as}} в следующих шагах
    save_as: str = Field(default="", max_length=40)
    save_path: str = Field(default="", max_length=200)

    @field_validator("method")
    @classmethod
    def _method(cls, v: str) -> str:
        return v.strip().upper()

    def title(self) -> str:
        label = ACTION_LABELS[self.action]
        if self.action == "goto":
            return f"{label} {self.url}"
        if self.action in ("click", "hover") and self.target:
            return f"{label} {self.target.describe()}"
        if self.action == "fill" and self.target:
            return f"{label} в {self.target.describe()}"
        if self.action == "press_key":
            return f"{label} {self.key}"
        if self.action in ("wait_for", "assert_text"):
            return f"{label} «{self.text}»"
        if self.action == "assert_url":
            return f"{label}: содержит «{self.text}»"
        if self.action == "screenshot":
            return f"{label} {self.name}".strip()
        if self.action == "todo":
            return f"{label}: {self.note[:120]}"
        if self.action == "api":
            return f"{label} {self.method or 'GET'} {self.url}"
        if self.action == "db_query":
            return f"{label}: {' '.join(self.sql.split())[:100]}"
        return label


class Viewport(BaseModel):
    width: int = Field(default=1440, ge=320, le=3840)
    height: int = Field(default=900, ge=320, le=2160)


class Checks(BaseModel):
    console_levels_fail: list[str] = Field(default_factory=lambda: ["error"])
    network_status_fail_min: int = Field(default=400, ge=300, le=600)
    network_failed_fail: bool = True          # запрос без HTTP-ответа (соединение, CORS, TLS) — тоже находка
    dom_min_nodes: int = Field(default=10, ge=0, le=10000)

    @field_validator("console_levels_fail")
    @classmethod
    def _levels(cls, v: list[str]) -> list[str]:
        return sorted({x.strip().lower() for x in v if x.strip()})


class Source(BaseModel):
    kind: Literal["manual", "zephyr", "requirement", "import", "openapi"] = "manual"
    ref: str = Field(default="", max_length=200)
    title: str = Field(default="", max_length=500)


class Scenario(BaseModel):
    format: int = FORMAT_VERSION
    id: str = Field(default="", max_length=64)
    version: int = Field(default=1, ge=1)
    name: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=4000)
    folder: str = Field(default="", max_length=120)
    base_url: str = Field(default="", max_length=2000)
    viewport: Viewport = Field(default_factory=Viewport)
    steps: list[Step] = Field(default_factory=list, max_length=MAX_STEPS)
    checks: Checks = Field(default_factory=Checks)
    ignore: list[str] = Field(default_factory=list, max_length=100)
    on_fail: Literal["stop", "continue"] = "stop"
    source: Source = Field(default_factory=Source)
    author: str = Field(default="", max_length=200)
    created_at: str = ""
    updated_at: str = ""

    @field_validator("ignore")
    @classmethod
    def _ignore(cls, v: list[str]) -> list[str]:
        return [x.strip()[:300] for x in v if x.strip()]

    @model_validator(mode="after")
    def _id(self):
        if self.id and not ID_RE.match(self.id):
            raise ValueError("id сценария: латиница в нижнем регистре, цифры, «-» и «_», до 64 символов")
        return self


def _http_url(url: str) -> bool:
    try:
        parts = urlsplit(url)
    except ValueError:
        return False
    return parts.scheme in ("http", "https") and bool(parts.hostname) and not parts.username and not parts.password


def resolve_url(base_url: str, url: str) -> str:
    """Адрес шага: абсолютный — как есть; относительный («/builds») — от base_url сценария."""
    url = url.strip()
    if _http_url(url):
        return url
    if base_url.strip() and url:
        return urljoin(base_url.strip().rstrip("/") + "/", url.lstrip("/"))
    return url or base_url.strip()


def needs_browser(sc: Scenario) -> bool:
    """Есть ли в сценарии шаги, которым нужен браузер. Сценарий только из API/БД идёт без SberBrowser."""
    return any(st.action not in NO_BROWSER for st in sc.steps)


def var_refs(*texts: str) -> set[str]:
    return {m[1] for t in texts for m in VAR_REF_RE.finditer(t or "")}


def _step_texts(st: Step) -> list[str]:
    return [st.url, st.value, st.text, st.body, st.sql, *st.headers.values()]


def problems(sc: Scenario, *, for_run: bool) -> list[str]:
    """Что мешает сохранить (for_run=False) или запустить (for_run=True) сценарий. Пусто — всё в порядке."""
    out: list[str] = []
    if sc.base_url and not _http_url(sc.base_url):
        out.append("Базовый адрес должен быть http(s)-ссылкой без логина и пароля.")
    defined: set[str] = set(AUTH_VARS)
    first_browser = True
    for i, st in enumerate(sc.steps, 1):
        where = f"Шаг {i} ({ACTION_LABELS[st.action]})"
        if for_run and st.action not in NO_BROWSER:
            if first_browser and st.action != "goto":
                out.append(f"{where}: Первый шаг в браузере должен открывать адрес (действие «Открыть адрес»).")
            first_browser = False
        if st.action in ("goto", "api"):
            url = resolve_url(sc.base_url, VAR_REF_RE.sub("x", st.url))
            if not _http_url(url):
                out.append(f"{where}: нужен http(s)-адрес — полный или относительный при заданном базовом адресе.")
        if st.action == "api":
            if st.method and st.method not in HTTP_METHODS:
                out.append(f"{where}: метод {st.method} не поддерживается — {', '.join(HTTP_METHODS)}.")
            if st.expect_status and not STATUS_RE.match(st.expect_status):
                out.append(f"{where}: ожидаемый статус — код или класс через запятую: 200, 2xx, 200,201, 4xx.")
            if any(not k.strip() or "\n" in k for k in st.headers):
                out.append(f"{where}: пустое или многострочное имя заголовка.")
        if st.action == "db_query":
            if not st.connection_id.strip():
                out.append(f"{where}: не выбрано подключение к БД из «Тестовых данных».")
            if not st.sql.strip():
                out.append(f"{where}: не указан SQL-запрос.")
            elif not SELECT_RE.match(st.sql):
                out.append(f"{where}: разрешены только запросы на чтение (SELECT или WITH).")
            if st.expect_rows and not ROWS_RE.match(st.expect_rows):
                out.append(f"{where}: число строк — «>=1», «0», «=3», «<=10».")
        if st.save_as:
            if not VAR_NAME_RE.match(st.save_as):
                out.append(f"{where}: имя переменной — латиница, цифры и «_», начинается с буквы.")
            elif st.action not in ("api", "db_query"):
                out.append(f"{where}: сохранить значение в переменную можно только из запроса к API или БД.")
        if for_run:
            unknown = sorted(var_refs(*_step_texts(st)) - defined)
            if unknown:
                out.append(f"{where}: переменная {', '.join('{{' + u + '}}' for u in unknown)} не задана предыдущими шагами.")
        if st.save_as and VAR_NAME_RE.match(st.save_as):
            defined.add(st.save_as)
        if st.action in NEEDS_TARGET and (not st.target or not st.target.value.strip()):
            out.append(f"{where}: не указан элемент страницы.")
        if st.action == "press_key" and not st.key.strip():
            out.append(f"{where}: не указана клавиша.")
        if st.action in ("wait_for", "assert_text", "assert_url") and not st.text.strip():
            out.append(f"{where}: не указан текст для проверки.")
        if for_run and st.action == "todo":
            out.append(f"{where}: заготовка — выберите действие и элемент.")
    if for_run and not sc.steps:
        out.append("В сценарии нет шагов.")
    return out


def slug(name: str) -> str:
    """id из названия: транслитерация кириллицы, только [a-z0-9-]."""
    table = str.maketrans({
        "а": "a", "б": "b", "в": "v", "г": "g", "д": "d", "е": "e", "ё": "e", "ж": "zh", "з": "z", "и": "i", "й": "y",
        "к": "k", "л": "l", "м": "m", "н": "n", "о": "o", "п": "p", "р": "r", "с": "s", "т": "t", "у": "u", "ф": "f",
        "х": "h", "ц": "c", "ч": "ch", "ш": "sh", "щ": "sch", "ъ": "", "ы": "y", "ь": "", "э": "e", "ю": "yu", "я": "ya",
    })
    s = re.sub(r"[^a-z0-9]+", "-", name.lower().translate(table)).strip("-")
    return s[:48] or "scenario"


def smoke_preset(url: str, name: str = "") -> Scenario:
    """Пресет «smoke URL»: открыть, скриншот, проверить консоль/сеть/DOM."""
    return Scenario(
        name=name or f"Smoke {urlsplit(url).netloc or url}",
        description="Открыть страницу и проверить консоль, сеть и наличие содержимого.",
        base_url="",
        steps=[Step(action="goto", url=url), Step(action="screenshot", name="loaded"), Step(action="check")],
        ignore=list(DEFAULT_IGNORE),
    )
