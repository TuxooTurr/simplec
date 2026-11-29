"""Shared Jira widgets. Counter entries remain pending until the team handles them."""
from __future__ import annotations
import asyncio
import os
import re
import threading
from datetime import date, datetime, timedelta, timezone
from typing import Literal
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field, model_validator
from db import dashboard_store as store
from db.postgres import SessionLocal
from db.paths import MOCK
from backend.api.auth import require_user
from backend.api import jira_tool as jira
from backend.api import dashboard_delivery as delivery

router = APIRouter(prefix='/api/dashboard', tags=['Dashboard'])
_busy: set[str] = set()
_guard = threading.Lock()
_monitor = None
_delivery_monitor = None
_jobs: set[asyncio.Task] = set()
_queued: dict[str, asyncio.Task] = {}
GRID_COLUMNS = 128
SIZES = {'S': (4, 4), 'M': (8, 8), 'L': (16, 8), 'XL': (24, 12), 'XXL': (GRID_COLUMNS, 12)}
ActivityMetric = Literal['jiraDefectsCreated', 'jiraDefectsActive', 'jiraDefectsProcessed',
                         'bbCommitCount', 'bbCommitList', 'zephyrRunCount', 'zephyrRunList']
DEFAULT_ACTIVITY_METRICS = ['jiraDefectsCreated', 'jiraDefectsActive', 'jiraDefectsProcessed', 'bbCommitCount',
                            'zephyrRunCount', 'zephyrRunList']
_ACTIVITY_METRIC_ALIASES = {'jiraCreated': 'jiraDefectsCreated', 'jiraOpenDefects': 'jiraDefectsActive',
                            'jiraUpdated': 'jiraDefectsProcessed', 'jiraTransitions': 'jiraDefectsProcessed'}

class Widget(BaseModel):
    id: str = Field(default_factory=lambda: uuid4().hex, min_length=1, max_length=100, pattern=r'^[\w-]+$')
    title: str = Field(min_length=1, max_length=200)
    jql: str = Field(min_length=1, max_length=4000)
    kind: Literal['view', 'counter', 'employee'] = 'view'
    size: Literal['S', 'M', 'L', 'XL', 'XXL'] = 'M'
    presentation: Literal['list', 'donut', 'bar'] = 'list'
    x: int | None = Field(default=None, ge=0, le=GRID_COLUMNS - 1)
    y: int | None = Field(default=None, ge=0, le=4096)
    w: int | None = Field(default=None, ge=3, le=GRID_COLUMNS)
    h: int | None = Field(default=None, ge=4, le=64)
    fullWidth: bool = False
    gridVersion: Literal[2] = 2
    palette: Literal['indigo', 'ocean', 'forest', 'warm', 'spectrum'] = 'indigo'
    colors: dict[str, str] = Field(default_factory=dict, max_length=100)
    groupField: str = Field(default='status', max_length=100)
    stListId: str = Field(default='', max_length=100)
    columns: list[str] = Field(default_factory=lambda: ['key', 'summary', 'status', 'assignee'], min_length=1, max_length=100)
    valueField: str = Field(default='', max_length=100)
    period: Literal['all', 'today', 'week', 'custom'] = 'all'
    fromDate: str = ''
    toDate: str = ''
    # «Для всех» (shared) видят все, меняет редактор Главной; «Личный» (personal) видит и меняет только владелец.
    scope: Literal['shared', 'personal'] = 'shared'
    owner: str = Field(default='', max_length=100)
    boardId: str = Field(default='main', pattern=r'^[\w-]{1,64}$')
    employeeName: str = Field(default='', max_length=160)
    employeeLogin: str = Field(default='', max_length=160)
    activityProject: str = Field(default='SBER911', pattern=r'^[A-Z][A-Z0-9_]{0,39}$')
    activityBranch: str = Field(default='', max_length=160)
    activityPeriod: Literal['today', 'week', 'fortnight', 'month', 'custom'] = 'week'
    activityFrom: str = Field(default='', max_length=10)
    activityTo: str = Field(default='', max_length=10)
    activityTimezone: str = Field(default='', max_length=80)
    activityMetrics: list[ActivityMetric] = Field(default_factory=lambda: DEFAULT_ACTIVITY_METRICS.copy(), max_length=8)
    defectRoles: list[str] = Field(default_factory=lambda: ['assignee'], max_length=12)
    # Счётчик: свой цвет числа и пороги «от N задач — цвет» (ноль всегда зелёный).
    counterColor: str = Field(default='', max_length=7)
    thresholds: list[dict] = Field(default_factory=list, max_length=10)

    @model_validator(mode='before')
    @classmethod
    def migrate(cls, value):
        if not isinstance(value, dict): return value
        value = dict(value)
        if value.get('kind') in ('donut', 'bar'):
            value['presentation'] = value['kind']
            value['kind'] = 'view'
        if 'columns' not in value and value.get('kind') == 'counter':
            value['columns'] = ['key', 'type', 'summary', 'status', 'priority', 'assignee']
        if isinstance(value.get('activityMetrics'), list):
            value['activityMetrics'] = [_ACTIVITY_METRIC_ALIASES.get(key, key) if isinstance(key, str) else key
                                        for key in value['activityMetrics']]
        if value.get('gridVersion') != 2:
            old = {'S': (4, 4), 'M': (4, 6), 'L': (6, 8), 'XL': (8, 10)}
            name = value.get('size', 'M')
            if name in old and (value.get('w'), value.get('h')) == old[name]:
                value['w'], value['h'] = SIZES[name]
            value['gridVersion'] = 2
        if value.get('size') == 'XXL' and 'fullWidth' not in value:
            value['fullWidth'] = True
        return value

    @model_validator(mode='after')
    def geometry(self):
        if any(not column or len(column) > 300 for column in self.columns):
            raise ValueError('Некорректное поле списка.')
        self.columns = list(dict.fromkeys(['key', *self.columns]))
        if self.kind == 'employee':
            self.employeeLogin = self.employeeLogin.strip()
            if not self.employeeLogin:
                raise ValueError('Укажите логин Jira.')
            if not self.activityMetrics:
                raise ValueError('Выберите хотя бы один показатель активности.')
            self.activityMetrics = list(dict.fromkeys(self.activityMetrics))
            if self.activityTimezone:
                try:
                    ZoneInfo(self.activityTimezone)
                except (ValueError, ZoneInfoNotFoundError) as exc:
                    raise ValueError('Некорректный часовой пояс.') from exc
            if self.activityPeriod == 'custom':
                try:
                    start = date.fromisoformat(self.activityFrom)
                    end = date.fromisoformat(self.activityTo or self.activityFrom)
                    if start > end or end == date.max:
                        raise ValueError
                except ValueError as exc:
                    raise ValueError('Укажите корректную дату или диапазон дат.') from exc
                self.activityFrom = start.isoformat()
                self.activityTo = end.isoformat() if self.activityTo else ''
            if any(role not in ('assignee', 'reporter', 'creator') and not re.fullmatch(r'customfield_\d+', role)
                   for role in self.defectRoles):
                raise ValueError('Выберите поля Jira с участниками дефекта.')
        if self.kind == 'counter':
            self.size, self.w, self.h = 'S', 4, 4
            self.fullWidth = False
        if self.fullWidth:
            self.x, self.w = 0, GRID_COLUMNS
        width, height = SIZES[self.size]
        self.w = self.w or width
        self.h = self.h or height
        if self.x is not None and self.x + self.w > GRID_COLUMNS:
            raise ValueError('Виджет выходит за границы сетки.')
        if any(len(label) > 300 or not re.fullmatch(r'#[0-9a-fA-F]{6}', color) for label, color in self.colors.items()):
            raise ValueError('Цвет группы должен быть в формате #RRGGBB.')
        if self.counterColor and not re.fullmatch(r'#[0-9a-fA-F]{6}', self.counterColor):
            raise ValueError('Цвет счётчика должен быть в формате #RRGGBB.')
        clean = []
        for rule in self.thresholds:
            try: start = int(rule.get('from'))
            except (TypeError, ValueError): raise ValueError('Порог счётчика — целое число задач.')
            color = str(rule.get('color', ''))
            if start < 1 or start > 1_000_000 or not re.fullmatch(r'#[0-9a-fA-F]{6}', color):
                raise ValueError('Порог счётчика: число от 1 и цвет #RRGGBB.')
            clean.append({'from': start, 'color': color})
        self.thresholds = sorted({r['from']: r for r in clean}.values(), key=lambda r: r['from'])
        return self


def positioned(widgets, *, repair=False):
    """Migrate legacy rows without modifying queues or writing during GET."""
    result = []
    for raw in widgets:
        if repair and raw.get('kind') == 'counter' and raw.get('x') is not None:
            raw = {**raw, 'x': min(GRID_COLUMNS - 4, raw['x'])}
        widget = Widget.model_validate(raw).model_dump()
        x, y = widget['x'], widget['y']
        if x is None or y is None:
            x, y = 0, 0
            while any(x < other['x'] + other['w'] and x + widget['w'] > other['x'] and
                      y < other['y'] + other['h'] and y + widget['h'] > other['y'] for other in result):
                x += 1
                if x + widget['w'] > GRID_COLUMNS: x, y = 0, y + 1
        elif repair:
            while True:
                collision = next((other for other in result if x < other['x'] + other['w'] and x + widget['w'] > other['x'] and
                                  y < other['y'] + other['h'] and y + widget['h'] > other['y']), None)
                if collision is None: break
                y = collision['y'] + collision['h']
        widget.update(x=x, y=y)
        result.append(widget)
    return result

class Board(BaseModel):
    id: str = Field(pattern=r'^[\w-]{1,64}$')
    name: str = Field(min_length=1, max_length=40, pattern=r'\S')


class Layout(BaseModel):
    version: int
    widgets: list[Widget] = Field(max_length=250)
    boards: list[Board] | None = Field(default=None, max_length=12)

class Mark(BaseModel):
    keys: list[str] = Field(min_length=1, max_length=1000)
    processed: bool = True


def can_edit(user):
    editors = os.getenv('DASHBOARD_EDITORS', '16538296').split(',')
    return user.get('login') in {e.strip() for e in editors} or (
        'DASHBOARD_EDITORS' not in os.environ and user.get('source') == 'local' and user.get('role') == 'superuser')

def is_personal(widget):
    return widget.get('scope') == 'personal'


def visible_to(widget, user):
    """Общий виджет видят все; личный — только владелец."""
    return not is_personal(widget) or widget.get('owner') == user.get('login')


def _view(widgets, user):
    """Что видит пользователь: общие, затем свои личные (при наложении сдвигаются личные)."""
    mine = [w for w in widgets if visible_to(w, user)]
    return [w for w in mine if not is_personal(w)] + [w for w in mine if is_personal(w)]

def _position_boards(widgets, *, repair=False):
    boards = {}
    for widget in widgets:
        boards.setdefault(widget.get('boardId', 'main'), []).append(widget)
    return [w for group in boards.values() for w in positioned(group, repair=repair)]



def _widget_or_404(data, widget_id, user):
    widget = next((w for w in data['widgets'] if w['id'] == widget_id), None)
    if not widget or not visible_to(widget, user): raise HTTPException(404, 'Виджет удалён.')
    return widget


@router.get('')
def get_dashboard(user=Depends(require_user)):
    data = store.read()
    return {'version': data['version'], 'widgets': _position_boards(_view(data['widgets'], user), repair=True),
            'boards': data.get('boards', {}).get(user.get('login', ''), []),
            'canEdit': can_edit(user), 'login': user.get('login', ''), 'demo': MOCK}

@router.get('/employee')
def dashboard_employee(login: str = Query(min_length=1, max_length=160, pattern=r'\S'), user=Depends(require_user)):
    from backend.api.dashboard_activity import employee_profile
    profile = employee_profile(login.strip())
    return {'name': profile.get('displayName', '')}


@router.put('/layout')
def save_layout(body: Layout, user=Depends(require_user)):
    """Раскладка того, что видит пользователь: общие виджеты меняет только редактор, личные — их владелец.
    Чужие личные виджеты не приходят и не затрагиваются."""
    login, editor = user.get('login', ''), can_edit(user)
    if len({w.id for w in body.widgets}) != len(body.widgets): raise HTTPException(422, 'Идентификаторы виджетов повторяются.')
    current = store.read()
    boards = current.get('boards', {}).get(login, []) if body.boards is None else [b.model_dump() for b in body.boards]
    board_ids = {b['id'] for b in boards}
    if 'main' in board_ids or len(board_ids) != len(boards):
        raise HTTPException(422, 'Идентификаторы рабочих столов повторяются.')
    incoming = [w.model_dump() for w in body.widgets]
    previous = {w['id']: w for w in _view(current['widgets'], user)}
    for widget in incoming:
        if widget['boardId'] != 'main' and (widget['boardId'] not in board_ids or not is_personal(widget)):
            raise HTTPException(422, 'Дополнительный рабочий стол может содержать только личные виджеты.')
        widget['owner'] = login if is_personal(widget) else ''
        if widget["kind"] != "employee":
            query_for(widget)
        elif widget['employeeLogin'] != previous.get(widget['id'], {}).get('employeeLogin'):
            widget['employeeName'] = ''
    others = [w for w in current['widgets'] if is_personal(w) and w.get('owner') != login]
    if {w['id'] for w in incoming} & {w['id'] for w in others}: raise HTTPException(422, 'Идентификаторы виджетов повторяются.')
    if editor:
        shared = [w for w in incoming if not is_personal(w)]
    else:
        current_shared = [w for w in current['widgets'] if not is_personal(w)]
        shared_ids = {w['id'] for w in current_shared}
        if shared_ids & {w['id'] for w in incoming if is_personal(w)}:
            raise HTTPException(403, 'Доступ к изменению общего виджета ограничен.')
        if {w['id'] for w in incoming if not is_personal(w)} - shared_ids:
            raise HTTPException(403, 'Виджеты «Для всех» может добавлять только редактор Главной. Создайте личный виджет.')
        # Общие виджеты у не-редактора не меняются: берём их из хранилища (перетаскивание их не сдвигает).
        shared = current_shared
    widgets = _position_boards([*shared, *(w for w in incoming if is_personal(w))])
    for i, a in enumerate(widgets):
        for b in widgets[i + 1:]:
            if a['boardId'] != b['boardId']: continue
            if a['x'] < b['x'] + b['w'] and a['x'] + a['w'] > b['x'] and a['y'] < b['y'] + b['h'] and a['y'] + a['h'] > b['y']:
                if not editor and not is_personal(a) and not is_personal(b): continue   # общие — как есть
                raise HTTPException(422, 'Виджеты пересекаются. Разместите их в свободных ячейках.')
    try: store.layout([*widgets, *others], body.version, login=login, boards=boards)
    except ValueError as exc: raise HTTPException(409, str(exc)) from exc
    return get_dashboard(user)


def query_for(widget):
    jql = widget['jql'].strip()
    # Find ORDER BY outside quoted JQL text before adding optional date conditions.
    quote = None; escaped = False; order = None
    for i, ch in enumerate(jql):
        if escaped: escaped = False; continue
        if ch == '\\': escaped = True; continue
        if quote:
            if ch == quote: quote = None
        elif ch in "\"'": quote = ch
        elif re.match(r'\border\s+by\b', jql[i:], re.I): order = i; break
    suffix = jql[order:] if order is not None else 'ORDER BY created ASC, key ASC'
    base = jql[:order].strip() if order is not None else jql
    period = widget.get('period', 'all')
    if period == 'today': base = f'({base}) AND created >= startOfDay()'
    elif period == 'week': base = f'({base}) AND created >= startOfDay(-6d)'
    elif period == 'custom':
        for key in ('fromDate', 'toDate'):
            try: datetime.strptime(widget.get(key, ''), '%Y-%m-%d')
            except ValueError: raise HTTPException(422, 'Для периода укажите начало и окончание.')
        a, b = widget['fromDate'], widget['toDate']
        if b < a: raise HTTPException(422, 'Окончание периода раньше начала.')
        end = (datetime.strptime(b, '%Y-%m-%d') + timedelta(days=1)).strftime('%Y-%m-%d')
        base = f'({base}) AND created >= "{a}" AND created < "{end}"'
    return base + ' ' + suffix


def observed_issue(raw, base_url):
    issue = jira.norm_issue(raw, base_url)
    status = (raw.get('fields') or {}).get('status')
    issue['_statusId'] = str(status.get('id') or '') if isinstance(status, dict) else ''
    changes = []
    for history in (raw.get('changelog') or {}).get('histories') or []:
        for item in history.get('items') or []:
            if item.get('field') != 'status': continue
            before, after = item.get('from'), item.get('to')
            if before is not None and after is not None and before == after: continue
            changes.append({'at': history.get('created'), 'from': item.get('fromString') or before or '',
                            'to': item.get('toString') or after or '',
                            'by': (history.get('author') or {}).get('displayName') or ''})
    issue['_statusChanges'] = changes
    issue['_updated'] = _updated(raw)
    return issue

# Опрос Jira раз в 30 с идёт в два шага: лёгкий запрос (только статус и дата изменения) по всему JQL,
# затем полные поля и история — лишь для новых и изменившихся задач. Полная выборка — раз в
# FULL_SYNC_EVERY и при смене набора полей виджета: страховка от правок, не меняющих updated.
FULL_SYNC_EVERY = timedelta(minutes=15)
LIGHT_FIELDS = 'status,updated'
# Автообновление по расписанию: счётчики — раз в 15 минут, остальные виджеты — раз в 6 часов.
# TTL от последней попытки (включая неуспешную), иначе недоступная Jira штурмуется повторами каждый цикл.
COUNTER_REFRESH_EVERY = timedelta(minutes=15)
WIDGET_REFRESH_EVERY = timedelta(hours=6)
# Одновременно с Jira обновляется не более N виджетов: волна полных выборок не упирается в rate-limit.
REFRESH_SLOTS = 4
_slots = asyncio.Semaphore(REFRESH_SLOTS)


def _stale(queue, kind):
    last = store._time(queue.get('lastAttemptAt'))
    ttl = COUNTER_REFRESH_EVERY if kind == 'counter' else WIDGET_REFRESH_EVERY
    return last is None or datetime.now(timezone.utc) - last >= ttl


def _full_due(queue, signature):
    if queue.get('detailSig') != signature: return True
    last = store._time(queue.get('fullSyncAt'))
    return last is None or datetime.now(timezone.utc) - last >= FULL_SYNC_EVERY


def _updated(raw):
    return str((raw.get('fields') or {}).get('updated') or '')


def _merge_light(cfg, light, known, detail):
    """Лёгкие записи → полноценные: изменившиеся догружаются, остальные берутся из сохранённой очереди."""
    changed = [r['key'] for r in light
               if not (known.get(r['key'], {}).get('jiraUpdated') and known[r['key']]['jiraUpdated'] == _updated(r))]
    fresh = {r['key']: r for r in jira._by_keys(cfg, changed, **detail)} if changed else {}
    result = []
    for raw in light:
        key, entry = raw['key'], known.get(raw['key'])
        if key in fresh:
            result.append(observed_issue(fresh[key], cfg['base_url']))
        elif entry and entry.get('issue'):
            # Задача не менялась (или детали недоступны) — статус берём из лёгкого ответа, остальное из очереди.
            status = (raw.get('fields') or {}).get('status')
            result.append({**entry['issue'], '_statusId': str(status.get('id') or '') if isinstance(status, dict) else '',
                           '_updated': entry.get('jiraUpdated', ''), '_statusChanges': []})
        else:
            result.append(observed_issue(raw, cfg['base_url']))
    return result


def refresh(widget_id, force=False):
    layout_version = None
    with _guard:
        if widget_id in _busy: return
        _busy.add(widget_id)
    try:
        data = store.read()
        layout_version = data['version']
        widget = next((w for w in data['widgets'] if w['id'] == widget_id), None)
        if not widget: return
        if widget["kind"] == "employee":
            from backend.api.dashboard_activity import collect, date_range
            widget = Widget.model_validate(widget).model_dump()
            window = date_range(widget)
            queue = data.get("queues", {}).get(widget_id, {})
            checked = store._time(queue.get("lastCheckedAt"))
            signature = [*(widget[key] for key in store.ACTIVITY_SETTINGS), *(day.isoformat() for day in window)]
            if not force and checked and queue.get("activitySignature") == signature and datetime.now(timezone.utc) - checked < timedelta(minutes=5):
                return
            activity, employee_name = collect(widget, window)
            store.observe_activity(widget_id, activity, signature, layout_version, employee_name=employee_name)
            return
        with SessionLocal() as db:
            cfg = jira._load_cfg(db)
            expansion = {'expand': 'changelog'} if widget['kind'] == 'counter' else {}
            selected = [*widget.get('columns', []), widget.get('groupField', ''), widget.get('valueField', '')]
            fields = [field for field in selected if field not in ('key', 'type') and re.fullmatch(r'[A-Za-z][\w]*', field)]
            if fields: expansion['fields'] = ','.join(dict.fromkeys(['*navigable', *fields]))
            queue = data.get('queues', {}).get(widget_id, {})
            known = queue.get('entries') or {}
            signature = f"{widget['kind']}|{expansion.get('fields', '*navigable')}"
            full = _full_due(queue, signature)
            if full:
                raw, total = jira._search(cfg, query_for(widget), limit=20000, **expansion)
                issues = [observed_issue(i, cfg['base_url']) for i in raw]
            else:
                raw, total = jira._search(cfg, query_for(widget), limit=20000, fields=LIGHT_FIELDS)
                issues = _merge_light(cfg, raw, known, expansion)
            retained = []
            # Fetch outstanding retained work even after it leaves a sliding JQL window.
            if widget['kind'] == 'counter':
                current = {i['key'] for i in issues}
                missing = [k for k, e in known.items() if not e.get('processedAt') and k not in current]
                for batch in jira._chunks(missing, 1000):
                    if full:
                        fetched = jira._by_keys(cfg, batch, **expansion)
                        retained.extend(observed_issue(issue, cfg['base_url']) for issue in fetched)
                    else:
                        retained.extend(_merge_light(cfg, jira._by_keys(cfg, batch, fields=LIGHT_FIELDS), known, expansion))
            store.observe(widget_id, issues, retained=retained, partial=total > len(raw), layout_version=layout_version,
                          error='Jira вернула больше 20 000 задач. Сузьте фильтр: выдача неполная.' if total > len(raw) else '',
                          full_sync=signature if full else None)
    except Exception as exc:
        text = str(exc.detail)[:500] if isinstance(exc, HTTPException) else 'Не удалось обновить Jira. Сохранён предыдущий результат.'
        store.observe(widget_id, None, error=text, layout_version=layout_version)
    finally:
        with _guard: _busy.discard(widget_id)

@router.get('/widgets/{widget_id}/data')
def widget_data(widget_id: str, user=Depends(require_user)):
    data = store.read()
    widget = _widget_or_404(data, widget_id, user)
    queue = data.get('queues', {}).get(widget_id, {})
    entries = queue.get('entries', {})
    current = set(queue.get('currentKeys', []))
    items = [{**e['issue'], 'firstSeenAt': e['firstSeenAt'], 'processedAt': e.get('processedAt'),
              'processedBy': e.get('processedBy'), 'processedReason': e.get('processedReason'),
              'statusChange': e.get('statusChange'), 'inFilter': k in current} for k, e in entries.items()
             if widget['kind'] == 'counter' or k in current]
    return {**{k: v for k, v in queue.items() if k not in ('entries', 'currentKeys')}, 'items': items,
            'running': widget_id in _busy or widget_id in _queued, 'pending': sum(not e.get('processedAt') for e in items)}

def _force_launch(widget):
    """Принудительное обновление одним single-flight-воркером с монитором и браузером."""
    widget_id = widget['id']
    # Обновление, начатое до сохранения календаря сотрудника, не публикует результат в новую раскладку.
    if widget['kind'] == 'employee' and widget_id in _queued:
        _queued[widget_id].add_done_callback(lambda _: launch(widget_id))
    else:
        launch(widget_id, force=True)

@router.post('/widgets/{widget_id}/refresh', status_code=202)
async def refresh_widget(widget_id: str, user=Depends(require_user)):
    _force_launch(_widget_or_404(store.read(), widget_id, user))
    return {'running': True}

@router.post('/refresh-all', status_code=202)
async def refresh_all(boardId: str | None = None, user=Depends(require_user)):
    """Принудительно обновить все видимые виджеты пользователя или одного рабочего стола (кнопка «Обновить»)."""
    if boardId is not None and not re.fullmatch(r'[\w-]{1,64}', boardId):
        raise HTTPException(422, 'Некорректный рабочий стол.')
    data = store.read()
    widgets = [w for w in _view(data['widgets'], user) if boardId is None or w.get('boardId', 'main') == boardId]
    for widget in widgets:
        _force_launch(widget)
    return {'running': len(widgets)}

@router.post('/widgets/{widget_id}/processed')
def mark_processed(widget_id: str, body: Mark, user=Depends(require_user)):
    _widget_or_404(store.read(), widget_id, user)
    try: store.processed(widget_id, body.keys, body.processed, user['login'])
    except KeyError: raise HTTPException(404, 'Виджет удалён.')
    except ValueError as exc: raise HTTPException(422, str(exc)) from exc
    return widget_data(widget_id, user)

class Chat(BaseModel):
    users: list[str] = Field(default_factory=list, max_length=100)
    keywords: list[str] = Field(default_factory=list, max_length=100)
    channel: Literal['chat', 'mail', 'meetings'] = 'chat'

    @model_validator(mode='after')
    def bounds(self):
        if any(len(value) > 200 for value in self.users + self.keywords):
            raise ValueError('Имя, слово или фраза не должны превышать 200 символов.')
        return self

@router.post('/chat')
def chat(body: Chat, user=Depends(require_user)):
    from agents import ether_mcp
    if not ether_mcp.configured(): return {'source': 'ether', 'configured': False, 'available': True, 'messages': []}
    try: return {'source': 'ether', 'configured': True, **ether_mcp.fetch_channel(body.channel, body.users, body.keywords)}
    except ether_mcp.EtherMcpError as exc: raise HTTPException(502, str(exc)) from exc

class EtherSearch(BaseModel):
    q: str = Field(min_length=2, max_length=100)

class EtherPeer(BaseModel):
    peer: dict | list | str | int

class EtherSend(EtherPeer):
    text: str = Field(min_length=1, max_length=4000)

class EtherMail(BaseModel):
    id: str = Field(min_length=1, max_length=500)

class EtherMailReply(EtherMail):
    text: str = Field(min_length=1, max_length=20000)


def _ether(fn, *args):
    from agents import ether_mcp
    if not ether_mcp.configured(): raise HTTPException(409, 'Эфир не подключён.')
    try: return fn(*args)
    except ether_mcp.EtherMcpError as exc: raise HTTPException(502, str(exc)) from exc


def _ether_writer(user):
    """Сессия Эфира одна на сервер: писать от её имени может только тот, кто её подключил."""
    from db import ether_credentials
    if MOCK: return
    owner = ether_credentials.owner()
    if not owner or owner != user.get('login'):
        raise HTTPException(403, 'Отвечать в Эфире может только тот, кто подключил Эфир в Shark: сообщение уйдёт от его имени.')


def _can_write(user):
    try: _ether_writer(user); return True
    except HTTPException: return False


@router.post('/ether/search')
def ether_search(body: EtherSearch, user=Depends(require_user)):
    from agents import ether_mcp
    return _ether(ether_mcp.search_participants, body.q)

@router.post('/ether/thread')
def ether_thread(body: EtherPeer, user=Depends(require_user)):
    from agents import ether_mcp
    res = _ether(ether_mcp.get_thread, body.peer)
    writer = _can_write(user)
    return {**res, 'canSend': bool(res.get('canSend')) and writer,
            'reason': res.get('reason') or ('' if writer else 'Ответить может только тот, кто подключил Эфир в Shark.')}

@router.post('/ether/send')
def ether_send(body: EtherSend, user=Depends(require_user)):
    from agents import ether_mcp
    _ether_writer(user)
    return _ether(ether_mcp.send_message, body.peer, body.text)

@router.post('/ether/mail/message')
def ether_mail(body: EtherMail, user=Depends(require_user)):
    from agents import ether_mcp
    res = _ether(ether_mcp.get_mail, body.id)
    writer = _can_write(user)
    return {**res, 'canReply': bool(res.get('canReply')) and writer,
            'replyReason': res.get('replyReason') or ('' if writer else 'Ответить может только тот, кто подключил Эфир в Shark.')}

@router.post('/ether/mail/reply')
def ether_mail_reply(body: EtherMailReply, user=Depends(require_user)):
    from agents import ether_mcp
    _ether_writer(user)
    return _ether(ether_mcp.reply_mail, body.id, body.text)


def _delivery_widget(data, widget_id, user):
    widget = _widget_or_404(data, widget_id, user)
    if not is_personal(widget) and not can_edit(user):
        raise HTTPException(403, 'Настройки отправки доступны редактору виджета.')
    return widget


@router.get('/widgets/{widget_id}/delivery')
def get_delivery(widget_id: str, user=Depends(require_user)):
    data = store.read()
    return delivery.public_config(data, _delivery_widget(data, widget_id, user), user['login'])


@router.put('/widgets/{widget_id}/delivery')
def put_delivery(widget_id: str, body: delivery.Delivery, user=Depends(require_user)):
    from agents import ether_mcp
    widget = _delivery_widget(store.read(), widget_id, user)
    if body.enabled:
        _ether_writer(user)
        if not ether_mcp.configured():
            raise HTTPException(409, 'Подключите Эфир в настройках Shark.')
    return delivery.save_config(widget, body, user['login'])

def launch(widget_id, force=False):
    if widget_id in _queued: return _queued[widget_id]

    async def run():
        async with _slots:
            await asyncio.to_thread(refresh, widget_id, force)

    task = asyncio.create_task(run())
    _queued[widget_id] = task
    _jobs.add(task)
    def finished(done):
        _jobs.discard(done)
        if _queued.get(widget_id) is done: _queued.pop(widget_id, None)
    task.add_done_callback(finished)
    return task

async def _watch():
    while True:
        try:
            data = store.read()
            for widget in data['widgets']:
                queue = data.get('queues', {}).get(widget['id'], {})
                if _stale(queue, widget.get('kind')):
                    await asyncio.shield(launch(widget['id']))
        except Exception: pass
        await asyncio.sleep(30)

async def start():
    global _monitor, _delivery_monitor
    _monitor = asyncio.create_task(_watch())
    _delivery_monitor = asyncio.create_task(delivery.watch())

async def stop():
    global _monitor, _delivery_monitor
    if _delivery_monitor:
        _delivery_monitor.cancel()
        await asyncio.gather(_delivery_monitor, return_exceptions=True)
        _delivery_monitor = None
    if _monitor:
        _monitor.cancel()
        await asyncio.gather(_monitor, return_exceptions=True)
        _monitor = None
    if _jobs: await asyncio.gather(*list(_jobs), return_exceptions=True)
