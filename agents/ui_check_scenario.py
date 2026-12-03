"""Сценарий «Проверки UI»: формат v1, проверка и описание шагов человеческим языком.

Сценарий — список шагов, которые runner исполняет в браузере через DevTools MCP (agents/ui_check_mcp.py).
Каждый шаг — одно действие: открыть адрес, нажать на элемент, ввести значение, дождаться текста, убедиться, что текст
или адрес на месте, снять скриншот. Элемент («параметр фронта») задаётся локатором:

  text   — видимое имя элемента из дерева доступности (подпись кнопки, ссылки, поля) — основной способ;
  testid — атрибут data-testid;  css — CSS-селектор;  xpath — XPath.

text ищется прямо в снапшоте страницы; css/xpath/testid сначала находят элемент на странице (скрипт только читает DOM),
затем — тот же элемент в снапшоте по его имени. `index` выбирает N-е совпадение (с 0), `role` сужает поиск.

Шаг `todo` — заготовка (сценарий из Zephyr/требований без уточнённого элемента): сохранить можно, запустить — нет.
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
    "assert_text", "assert_url", "screenshot", "check", "todo",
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
}
NEEDS_TARGET = {"click", "fill", "hover"}
NAVIGATING = {"goto", "click", "press_key"}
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
    kind: Literal["manual", "zephyr", "requirement", "import"] = "manual"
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


def problems(sc: Scenario, *, for_run: bool) -> list[str]:
    """Что мешает сохранить (for_run=False) или запустить (for_run=True) сценарий. Пусто — всё в порядке."""
    out: list[str] = []
    if sc.base_url and not _http_url(sc.base_url):
        out.append("Базовый адрес должен быть http(s)-ссылкой без логина и пароля.")
    for i, st in enumerate(sc.steps, 1):
        where = f"Шаг {i} ({ACTION_LABELS[st.action]})"
        if st.action == "goto":
            url = resolve_url(sc.base_url, st.url)
            if not _http_url(url):
                out.append(f"{where}: нужен http(s)-адрес — полный или относительный при заданном базовом адресе.")
        if st.action in NEEDS_TARGET and (not st.target or not st.target.value.strip()):
            out.append(f"{where}: не указан элемент страницы.")
        if st.action == "press_key" and not st.key.strip():
            out.append(f"{where}: не указана клавиша.")
        if st.action in ("wait_for", "assert_text", "assert_url") and not st.text.strip():
            out.append(f"{where}: не указан текст для проверки.")
        if for_run and st.action == "todo":
            out.append(f"{where}: заготовка — выберите действие и элемент.")
    if for_run:
        if not sc.steps:
            out.append("В сценарии нет шагов.")
        elif sc.steps[0].action != "goto":
            out.append("Первый шаг должен открывать адрес (действие «Открыть адрес»).")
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
