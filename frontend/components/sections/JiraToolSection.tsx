"use client";
import { JIRA_ISSUES_CHANGED } from "@/components/jiratool/IssueEditButton";
import IssueActions from "@/components/jiratool/IssueActions";
import { usePanelAudit, type PanelAudit } from "@/components/PanelAudit";

import { cloneElement, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import {
  AlertTriangle, ChevronDown, Info, ClipboardCheck, FileSpreadsheet, Columns3, Loader2, FilePlus2, FolderTree,
  GitBranch, Layers, LayoutList, LayoutTemplate, ListChecks, PanelLeftClose, ListFilter, PanelLeftOpen, Plus, Search, Trash2,
  Users, X, CalendarRange, List as ListIcon,
} from "lucide-react";

import FieldPicker, { type PickOption } from "@/components/jiratool/FieldPicker";
import ListEditModal from "@/components/jiratool/ListEditModal";
import { getJiraSettings } from "@/lib/jiraApi";
import { getTaskModels } from "@/lib/zephyrApi";
import { zephyrProject } from "@/lib/tmApi";
import ListTable, { sortIssues, type SortState } from "@/components/jiratool/ListTable";
import type { FilterOption } from "@/components/jiratool/ColumnFilter";
import ReqAssignModal, { type ReqAssignMode } from "@/components/jiratool/ReqAssignModal";
import MsAssignModal from "@/components/jiratool/MsAssignModal";
import MsOverlapModal from "@/components/jiratool/MsOverlapModal";
import ViewSwitcher from "@/components/jiratool/ViewSwitcher";
import ListsNav, { ArchivedLists } from "@/components/jiratool/ListsNav";
import { IssueTypeIcon, type ReqOption } from "@/components/jiratool/ListCells";
import { isStoryColumn, storyBlocks, type IssueLevel } from "@/lib/jiraStoryView";
import Modal from "@/components/ui/Modal";
import { useAuth } from "@/contexts/AuthContext";
import { useWorkspace } from "@/contexts/WorkspaceContext";
import { listRequirements } from "@/lib/api";
import AddIssuesModal, { type PickedSource } from "@/components/jiratool/AddIssuesModal";
import OwnFieldModal from "@/components/jiratool/OwnFieldModal";
import ParticipantsModal, { initials } from "@/components/jiratool/ParticipantsModal";
import IssueFormModal, { type IssueDraft } from "@/components/jiratool/IssueFormModal";
import { openForm } from "@/lib/backgroundForms";
import StageMappingModal from "@/components/jiratool/StageMappingModal";
import ImportStructureModal, { type StructureImport } from "@/components/jiratool/ImportStructureModal";
import ExcelImportModal, { type ExcelImport } from "@/components/jiratool/ExcelImportModal";
import type { ExcelItem } from "@/lib/excelImport";
import DefectsModal from "@/components/jiratool/DefectsModal";
import { ChatCopyControls, type ChatFieldsCfg } from "@/components/jiratool/ChatFieldsPicker";
import { Select } from "@/components/ui/Select";
import { downloadJiraViews, jiraViewSheet } from "@/lib/jiraExcelExport";
import { addMs, getMsCatalog } from "@/lib/standsApi";
import IssueModal from "@/components/jiratool/IssueModal";
import StageModal from "@/components/jiratool/StageModal";
import LoadSettingsModal from "@/components/jiratool/LoadSettingsModal";
import JiraSettingsModal from "@/components/settings/JiraSettingsModal";
import LoadDetailsModal from "@/components/jiratool/LoadDetailsModal";
import LoadRowView from "@/components/jiratool/LoadRowView";
import { getPeople, savePeople, saveJiraPeopleFields, type JiraPeopleFields } from "@/lib/peopleApi";
import { copyToClipboard } from "@/lib/clipboard";
import {
  BLOCK_COL, DEFAULT_COLUMNS, DEFAULT_PROJECT, DEFECTS_COL, addView, auditLists, applySourceCheck, composeRelease, deleteView, listViews, newId, renameView, switchView, releaseKeys, upsertSource, withoutMark, moveIssues, LOAD_COL, REQ_COL, MS_COL, MODEL_COL, msOverlaps, type TaskModelRun, chartDateValue, chatReport, chatFieldLines, CHAT_FIXED_COLS, checklistReport, folderSections, loadSkip,
  type ReportSection, listFromTemplate, applyTemplate, templateOf, ROLE_COLS, defaultLoadRange, fmtMinutes, getTimeFmt, setTimeFmt, setTimeDay, type TimeFmt, listLoad, FOLDER_COL, OWN_TYPE_LABEL, PARTICIPANT_COL, STAGE_COL, colLabel,
  NO_FOLDER, liveLists, setArchived, startList, applyGroupMove, categoryOf, colValues, setFolder, defectIndex, draftKey, emptyList, flattenStructure, listFields, loadState,
  epicLinkId, makeDefectsOf, moveItem, replaceDraft, fmtJiraDate, jiraDateKind, setCatalog,
  projectKeyOfIssue, saveState, migratePeople, nextColor, inDirection, calendarDays, TESTING, ROLE_FIELDS, DIRECTION_ROLE, DIRECTIONS, directionLoad, directionAssignment, isCommonReserve, ownStageInfo,
  type ColCtx, type Issue, type LoadSettings, type OwnField, type Participant, type TaskList, type ToolState,
} from "@/lib/jiraTool";
import { applyStageStyles, blockingDefects, jiraStageOf, makeStageResolver, STAGE_LABEL, stageKeyOf, stageOrder, storiesByEpic, type Stage } from "@/lib/jiraStages";
import { notify } from "@/lib/notifications";
import { getCatalog, getProjectFields, getProjects, getRelease, getStructureTree, issueHistory, issuesByKeys, linkIssues, relatedIssues, searchIssues, taskChecklist, writePeopleFields, type IssueHistory } from "@/lib/jiraToolApi";
import JiraTimeline, { TL_ZOOMS, type TeamMember } from "@/components/jiratool/JiraTimeline";
import { taskTimeline, type TaskTimeline } from "@/lib/jiraTimeline";
import { describeNotes, dropSent, peopleFieldChanges, peopleSnapshot, queuePeopleChanges } from "@/lib/jiraPeopleSync";
import { FIELD_BY_ID } from "@/lib/jiraModel";
import { REFRESH_MS, bindCacheTo, issueCache, persistCache } from "@/lib/jiraToolCache";
import { RefreshIcon, usePanelRefresh } from "@/components/ui/RefreshButton";

function JiraListAudit({ list, onClose }: { list: TaskList; onClose: () => void }) {
  return (
    <Modal open onClose={onClose} title={`Аудит · ${list.name}`} size="max-w-2xl">
      <p className="mb-3 text-xs text-text-muted">История изменений списка в этом браузере.</p>
      {!list.audit?.length && <p className="text-sm text-text-muted">Записей пока нет.</p>}
      <ul className="max-h-[65vh] overflow-y-auto divide-y divide-border-main">
        {[...(list.audit ?? [])].reverse().map((entry, i) => <li key={`${entry.at}-${i}`} className="py-2.5">
          <div className="flex flex-wrap justify-between gap-2 text-sm">
            <span className="font-medium">{entry.action}</span><time className="text-xs text-text-muted" dateTime={entry.at}>{new Date(entry.at).toLocaleString("ru-RU")}</time>
          </div>
          <p className="text-xs text-text-muted break-words">{entry.actor}{entry.keys.length > 0 && ` · ${entry.keys.join(", ")}`}</p>
        </li>)}
      </ul>
    </Modal>
  );
}

/* ── Jira tool ─────────────────────────────────────────────────────────────
   Списки задач для планирования и назначения. Задачи, поля, статусы, переходы и
   структуры — из настоящей Jira (подключение и токен — Настройки → Jira, те же,
   что у регистрации дефектов). Списки, участники, свои поля, трудозатраты и
   черновики — у Shark, в этом браузере.
   Шапка списка — проект и действия с задачами; всё, что настраивает вид списка
   (колонки, группировка, папки, свои поля, поиск), — в левой колонке. */

/**
 * Импорт структуры выключен: плагин Structure в Jira Сбера отвечает 403 на REST этого токена.
 * Код (бэкенд /api/jira/tool/structures и окно ImportStructureModal) оставлен — включить здесь,
 * когда доступ появится.
 */
const STRUCTURE_ENABLED = false;

type ModalState = null | "add" | "create" | "import" | "excel" | "participants" | "stages" | "reqs" | "ms" | "msOverlaps" | "loadDetails" | { stageFor: Issue }
  | { own: OwnField | null } | { defectsFor: Issue };

/** Свёрнута ли левая колонка — удобство конкретного человека, живёт в его браузере. */
const ASIDE_KEY = "st_jira_tool_aside";
/** Раскрыта ли «Настройка списка» вверху колонки — тоже удобство одного браузера. */
/** Раскрыт ли виджет «Команда» в левой колонке. */
const TEAM_OPEN_KEY = "st_jira_tool_team_open";
/** Вид списка: таблица или график (как роадмап «Трекинга AQA») и масштаб графика, px на сутки. */
const VIEW_KEY = "st_jira_view";
const ISSUE_LEVEL_KEY = "st_jira_issue_level";
const ZOOM_KEY = "st_jira_zoom";
/** История статусов из Jira для графика — в памяти модуля на сессию вкладки: переходы между разделами её не теряют. */
const historyCache: { items: Record<string, IssueHistory> } = { items: {} };
/** Последний открытый список — с него раздел и открывается (не с первого в колонке). */
const LAST_LIST_KEY = "st_jira_last_list";
/** Поле черновика Shark: стори, с которой задача свяжется при отправке в Jira (в Jira такого поля нет). */
const DRAFT_STORY = "st_story";

function shortName(name: string): string {
  const words = name.replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "?").slice(0, 2)).toUpperCase();
}

const nowStamp = () => new Date().toISOString().slice(0, 16).replace("T", " ");

type JiraConn = { state: "loading" } | { state: "ok"; baseUrl: string } | { state: "error"; message: string };

type StateChange = (s: ToolState) => ToolState;
/**
 * Изменение списков, откуда бы оно ни пришло. Свёрнутая форма может закончить работу, когда раздел уже закрыт или открыт
 * заново: тогда её замыкание принадлежит прежнему экземпляру, и правка должна попасть в тот, что на экране, а иначе — в сохранение.
 */
let liveUpdate: ((fn: StateChange) => void) | null = null;
const updateAnywhere = (fn: StateChange) => { if (liveUpdate) liveUpdate(fn); else saveState(fn(loadState())); };

export default function JiraToolSection() {
  const [state, setState] = useState<ToolState | null>(null);
  const [view, setView] = useState<"list" | "chart">("list");
  const [issueLevel, setIssueLevel] = useState<IssueLevel>("epic");
  /** Окна задач (описание, плановые даты) — несколько сразу: каждое сворачивается на полку независимо от других. */
  const [issueWins, setIssueWins] = useState<Issue[]>([]);
  /** Окно «Добавить» в дефектах и сторях: какие задачи привязать к issue (то же окно, что «Добавить задачи в список»). */
  const [linkFor, setLinkFor] = useState<{ issue: Issue; kind: "defects" | "stories" } | null>(null);
  const openIssueWin = (i: Issue) => setIssueWins(list => (list.some(x => x.key === i.key) ? list : [...list, i]));
  const [tlZoom, setTlZoom] = useState<number>(48);
  const [hist, setHist] = useState<Record<string, IssueHistory>>(() => historyCache.items);
  const [histBusy, setHistBusy] = useState(false);
  const [histErr, setHistErr] = useState("");
  const histAsked = useRef<Set<string>>(new Set(Object.keys(historyCache.items)));
  const [activeId, setActiveId] = useState<string | null>(null);
  const [newList, setNewList] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  /**
   * Фильтры в заголовках колонок: колонка → отмеченные значения ("" — пусто). На время работы со списком:
   * сохранённый скрытый фильтр потом путал бы («куда делись задачи»). Сбрасываются при смене списка.
   */
  const [colFilters, setColFilters] = useState<Record<string, string[]>>({});
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [excelBusy, setExcelBusy] = useState(false);
  /** Режим выбора задач: чекбоксы в таблице и панель действий. Выход — снимает выбор. */
  const [selecting, setSelecting] = useState(false);
  const stopSelecting = () => { setSelecting(false); setSelected(new Set()); };
  const [modal, setModal] = useState<ModalState>(null);
  /** Название, введённое в «Новый список» перед «Из Excel» — имя списка для режима «один список». */
  const [excelName, setExcelName] = useState("");
  // Настройка нагрузки открывается из «Подробно» поверх него — отдельным окном, а не вместо.
  const [loadSettingsOpen, setLoadSettingsOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  /** Настройка списка раскрыта (сверху колонки, по умолчанию — свёрнутая полоса). */
  /** Окно редактирования списка (карандаш у списка слева). */
  const [editList, setEditList] = useState<string | null>(null);
  /** «Команда» слева раскрыта — удобство одного браузера, по умолчанию свёрнута. */
  const [teamOpen, setTeamOpen] = useState(false);
  const toggleTeam = () => setTeamOpen(o => { try { localStorage.setItem(TEAM_OPEN_KEY, o ? "0" : "1"); } catch { /* не запомнится */ } return !o; });
  /** Проект Jira tool — из настроек Jira (один на все списки). */
  const [settingsProject, setSettingsProject] = useState("");
  /** Справочник микросервисов (общий с графиком стендов) — для поля «Микросервисы (st)». */
  const [msCatalog, setMsCatalog] = useState<{ ms: string[]; info: Record<string, string> }>({ ms: [], info: {} });
  useEffect(() => { getMsCatalog().then(setMsCatalog).catch(() => { /* бэкенд недоступен — поле работает без списка */ }); }, []);
  const createMs = async (names: string[]) => {
    const r = await addMs(names);
    setMsCatalog(c => ({ ...c, ms: r.ms }));
  };
  /** Формат трудозатрат («ч · мин» / «д · ч · мин»): сам формат — в lib/jiraTool, состояние — чтобы перерисовать таблицу. */
  const [timeFmt, setTimeFmtState] = useState<TimeFmt>(getTimeFmt);
  /** Создание дефекта из окна «Дефекты» задачи: эпику — Epic Link, стори и прочим — связь после создания. */

  /** Шаблон для нового списка ("" — пустой) и название сохраняемого шаблона (null — поле скрыто). */
  const [newTpl, setNewTpl] = useState("");

  /* ── Требования («Данные») и отчёты в чат ── */
  const { provider } = useWorkspace();
  const { user } = useAuth();
  const [renderExport, setRenderExport] = useState(false);
  const exportTables = useRef<HTMLDivElement>(null);
  const [reqOptions, setReqOptions] = useState<ReqOption[]>([]);
  useEffect(() => {
    listRequirements().then(r => setReqOptions(r.map(x => ({ id: x.id, name: x.name, feature: x.feature })))).catch(() => setReqOptions([]));
  }, []);
  /** Идёт генерация чек-листа: сколько фич готово из скольких. */
  const [reportBusy, setReportBusy] = useState<{ done: number; total: number } | null>(null);
  const [reportNote, setReportNote] = useState("");
  /** Текст, который браузер не дал скопировать сам (прошло много времени после нажатия) — копируем по кнопке. */
  const [pendingCopy, setPendingCopy] = useState<string | null>(null);
  const cancelReport = useRef(false);
  /** Готовые проверки по фиче в этой сессии: повторное нажатие не гоняет LLM заново, пока не поменялись требования. */
  const checksCache = useRef(new Map<string, { sig: string; checks: string[] }>());
  const [askDeleteList, setAskDeleteList] = useState<string | null>(null);

  /* ── Jira: подключение, справочники и задачи ── */
  const [jira, setJira] = useState<JiraConn>({ state: "loading" });
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [projects, setProjects] = useState<{ key: string; name: string }[]>([]);
  const [projectFieldIds, setProjectFieldIds] = useState<Record<string, string[]>>({});
  /**
   * Задачи из Jira: списка и связанные (стори эпиков, дефекты). Держатся в кэше сессии (lib/jiraToolCache):
   * вернулись в раздел или переключили список — данные сразу, свежие подтягиваются фоном раз в 30 минут.
   */
  const [cache, setCache] = useState<Record<string, Issue>>({});
  const editedHandler = useRef<(keys: string[]) => void>(() => {});
  useEffect(() => { const changed = (event: Event) => editedHandler.current((event as CustomEvent<string[]>).detail ?? []); window.addEventListener(JIRA_ISSUES_CHANGED, changed); return () => window.removeEventListener(JIRA_ISSUES_CHANGED, changed); }, []);
  useEffect(() => { setIssueWins(wins => wins.map(issue => cache[issue.key] ?? issue)); }, [cache]);
  const [missing, setMissingState] = useState<Set<string>>(new Set());
  const [refreshedAt, setRefreshedAt] = useState(0);
  const setMissing = (fn: (m: Set<string>) => Set<string>) => setMissingState(m => {
    const n = fn(m);
    const c = issueCache(); c.missing = n; persistCache();
    return n;
  });
  const [busy, setBusy] = useState(0);
  const [loadErr, setLoadErr] = useState("");
  /** Ключи, которые уже запрошены (или упали с ошибкой — тогда ждут «Обновить»), и у которых подтянуты связанные. */
  const inflight = useRef(new Set<string>());
  const relatedDone = useRef(new Set<string>());

  // Состояние читается из браузера только на клиенте — иначе расхождение с серверной отрисовкой.
  useEffect(() => {
    const s = loadState();
    setState(s);
    let last: string | null = null;
    try { last = localStorage.getItem(LAST_LIST_KEY); } catch { /* приватный режим */ }
    setActiveId(startList(s, last));
    const c = issueCache();
    setCache({ ...c.issues }); setMissingState(new Set(c.missing)); setRefreshedAt(c.refreshedAt);
    relatedDone.current = c.related;
    try { setCollapsed(localStorage.getItem(ASIDE_KEY) === "1"); } catch { /* развёрнута по умолчанию */ }
    try { setTeamOpen(localStorage.getItem(TEAM_OPEN_KEY) === "1"); } catch { /* свёрнуто по умолчанию */ }
    try {
      setView(localStorage.getItem(VIEW_KEY) === "chart" ? "chart" : "list");
      setIssueLevel(localStorage.getItem(ISSUE_LEVEL_KEY) === "story" ? "story" : "epic");
      const z = Number(localStorage.getItem(ZOOM_KEY));
      if (z > 0) setTlZoom(z);
    } catch { /* по умолчанию — список */ }
  }, []);

  const connect = (refresh = false) => {
    setJira({ state: "loading" });
    getCatalog(refresh)
      .then(c => {
        setCatalog(c);
        const store = bindCacheTo(c.base_url);       // сменили сервер Jira — кэш от старого сбрасывается
        setCache({ ...store.issues }); setMissingState(new Set(store.missing)); relatedDone.current = store.related;
        setJira({ state: "ok", baseUrl: c.base_url });
        getProjects().then(r => setProjects(r.projects)).catch(() => setProjects([]));
        getJiraSettings().then(st => setSettingsProject((st.project ?? "").toUpperCase()), () => undefined);
      })
      .catch(e => setJira({ state: "error", message: (e as Error).message }));
  };
  useEffect(() => { connect(); }, []);

  /*
   * Справочник людей живёт на бэкенде (/api/people), в состоянии — его копия: ячейки и нагрузка читают её синхронно.
   * Сначала читаем бэкенд; там пусто, а в браузере есть участники или фамилии направлений — первый запуск после
   * обновления: переносим их в справочник. Пока бэкенд не прочитан — ничего не сохраняем, чтобы не затереть его
   * копией из браузера (например, если сервер на секунду недоступен).
   */
  const peopleSaved = useRef<string | null>(null);
  const [peopleErr, setPeopleErr] = useState("");
  /** Направление → поле Jira, куда пишется имя человека в Jira (хранится в справочнике людей на бэкенде). */
  const [jiraFields, setJiraFields] = useState<JiraPeopleFields>({});
  const [jiraPeopleErr, setJiraPeopleErr] = useState("");
  /** Почему смена людей не ушла или не уйдёт в Jira (не ошибка Jira, а настройка или экран задачи). */
  const [jiraPeopleInfo, setJiraPeopleInfo] = useState("");
  const hasState = !!state;
  useEffect(() => {
    if (!hasState || peopleSaved.current !== null) return;
    let alive = true;
    getPeople().then(r => {
      if (!alive) return;
      setPeopleErr("");
      setJiraFields(r.jiraFields ?? {});
      update(s => {
        const legacy = s.participants.length > 0 || Object.values(s.roleNames).some(n => n.length > 0);
        const people = r.people.length || !legacy ? r.people : migratePeople(s.participants, s.roleNames);
        peopleSaved.current = r.people.length ? JSON.stringify(people) : "";   // перенесённое — сохранится ниже
        return { ...s, participants: people };
      });
    }, e => { if (alive) setPeopleErr(`Справочник людей не загрузился с сервера — изменения людей не сохранятся: ${(e as Error).message}`); });
    return () => { alive = false; };
  }, [hasState]);
  const people = state?.participants;
  useEffect(() => {
    if (!people || peopleSaved.current === null) return;
    const json = JSON.stringify(people);
    if (json === peopleSaved.current) return;
    const t = setTimeout(() => {
      savePeople(people).then(() => { peopleSaved.current = json; setPeopleErr(""); },
        e => setPeopleErr(`Справочник людей не сохранился на сервере: ${(e as Error).message}`));
    }, 400);
    return () => clearTimeout(t);
  }, [people]);

  /** Новый человек из ячейки направления: такое имя уже есть в справочнике — добавляем ему направление. */
  const addPerson = (dir: string, name: string): Participant => {
    const all = state?.participants ?? [];
    const hit = all.find(p => p.name.trim().toLowerCase() === name.trim().toLowerCase());
    const person: Participant = hit
      ? { ...hit, directions: Array.from(new Set([...(hit.directions ?? [TESTING]), dir])) }
      : { id: newId("ptc"), name: name.trim(), role: DIRECTION_ROLE[dir] ?? "", color: nextColor(all), directions: [dir] };
    update(s => ({ ...s, participants: hit ? s.participants.map(p => (p.id === hit.id ? person : p)) : [...s.participants, person] }));
    return person;
  };
  const leaveDirection = (dir: string, pid: string) => update(s => ({
    ...s, participants: s.participants.map(p => (p.id === pid ? { ...p, directions: (p.directions ?? [TESTING]).filter(d => d !== dir) } : p)),
  }));

  const mergeIssues = (items: Issue[], drop: string[] = []) => setCache(c => {
    const n = { ...c };
    for (const i of items) n[i.key] = i;
    for (const k of drop) delete n[k];            // задачи, которых больше нет в Jira
    const store = issueCache(); store.issues = n; persistCache();
    return n;
  });
  // Первые данные из Jira в сессии (загрузка, релиз) — тоже «свежие»: иначе при возврате в раздел
  // сразу пошло бы полное обновление. Отметку ставим вне функции-обновления состояния.
  const markFresh = () => {
    const store = issueCache();
    if (!store.refreshedAt) { store.refreshedAt = Date.now(); persistCache(); setRefreshedAt(store.refreshedAt); }
  };

  /**
   * Подтянуть из Jira задачи need (по ключам) и связанные задачи для них и для withRelated:
   * стори и дефекты эпиков (Epic Link) и задачи из связей — без них не посчитать
   * статус (st) эпика, «Дефекты (st)» и «Блок (st)».
   */
  const sync = async (need: string[], withRelated: Issue[]) => {
    need.forEach(k => inflight.current.add(k));
    withRelated.forEach(i => relatedDone.current.add(i.key));
    setBusy(b => b + 1); setLoadErr("");
    try {
      let fresh: Issue[] = [];
      if (need.length) {
        const r = await issuesByKeys(need);
        fresh = r.issues;
        mergeIssues(fresh, r.missing);
        markFresh();
        setMissing(m => { const n = new Set(m); need.forEach(k => n.delete(k)); r.missing.forEach(k => n.add(k)); return n; });
        fresh.forEach(i => relatedDone.current.add(i.key));
        need.forEach(k => inflight.current.delete(k));

      }
      const base = [...fresh, ...withRelated];
      const epics = base.filter(i => categoryOf(i) === "epic").map(i => i.key);
      const linked = Array.from(new Set(base.flatMap(i => (Array.isArray(i.fields.issuelinks) ? i.fields.issuelinks : []))));
      if (epics.length || linked.length) mergeIssues((await relatedIssues(epics, linked)).issues);
    } catch (e) {
      setLoadErr((e as Error).message);
    }
    setBusy(b => b - 1);
  };

  const toggleAside = (next = !collapsed) => {
    setCollapsed(next);
    try { localStorage.setItem(ASIDE_KEY, next ? "1" : "0"); } catch { /* не запомнится — не страшно */ }
  };

  // «[» сворачивает и разворачивает колонку, если фокус не в поле ввода.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key !== "[" || e.metaKey || e.ctrlKey || e.altKey || t.closest("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      setCollapsed(c => {
        try { localStorage.setItem(ASIDE_KEY, c ? "0" : "1"); } catch { /* ignore */ }
        return !c;
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const updateHere = useCallback((fn: StateChange) => {
    const at = new Date().toISOString();
    setState(prev => {
      if (!prev) return prev;
      const next = auditLists(prev, fn(prev), user?.login ?? "Пользователь Shark", at);
      saveState(next);
      return next;
    });
  }, [user?.login]);
  useLayoutEffect(() => {
    liveUpdate = updateHere;
    return () => { if (liveUpdate === updateHere) liveUpdate = null; };
  }, [updateHere]);
  const update = updateAnywhere;
  const updateList = (fn: (l: TaskList) => TaskList) =>
    update(s => ({ ...s, lists: s.lists.map(l => (l.id === activeId ? fn(l) : l)) }));
  /**
   * Правка списка, которая может поменять людей задач (тестировщик, поля направлений): кроме списка — ставим
   * в очередь запись имён в Jira (lib/jiraPeopleSync.ts). Очередь уходит при обновлении из Jira (flushPeople).
   */
  const updateListPeople = (fn: (l: TaskList) => TaskList) => {
    // Почему смена не уйдёт в Jira (нет имени в Jira, не выбрано поле) — сразу строкой над списком, а не молча.
    if (list && state) {
      const pre = peopleFieldChanges(list, fn(list), state.participants, jiraFields);
      setJiraPeopleInfo(pre.notes.length ? `В Jira не уйдёт: ${describeNotes(pre.notes)}.` : "");
    }
    update(s => {
      const cur = s.lists.find(l => l.id === activeId);
      if (!cur) return s;
      const next = fn(cur);
      const diff = peopleFieldChanges(cur, next, s.participants, jiraFields);
      return {
        ...s, lists: s.lists.map(l => (l.id === activeId ? next : l)),
        jiraPending: diff.changes.length || diff.keep.length ? queuePeopleChanges(s.jiraPending ?? [], diff) : s.jiraPending,
      };
    });
  };

  const allIssues = useMemo(() => [...Object.values(cache), ...(state?.created ?? [])], [cache, state?.created]);
  const byKey = useMemo(() => new Map(allIssues.map(i => [i.key, i])), [allIssues]);
  const defectIdx = useMemo(() => defectIndex(allIssues), [allIssues]);
  const byEpic = useMemo(() => storiesByEpic(allIssues), [allIssues]);
  // Свои названия и цвета статусов (st) — до расчёта этапов: от названия зависят группы и сортировка.
  const stageStyles = state?.stageStyles;
  const customStages = state?.customStages;
  const stageOf = useMemo(() => {
    applyStageStyles(stageStyles ?? {}, customStages ?? []);
    return makeStageResolver(allIssues, state?.mapping ?? {}, defectIdx, state?.stageManual ?? {}, state?.stageLog ?? {});
  }, [allIssues, state?.mapping, defectIdx, stageStyles, customStages, state?.stageManual, state?.stageLog]);
  /**
   * Дефекты задачи — свои (Epic Link и связи) плюс блокирующие, которые она наследует: у эпика —
   * от его сторей, у стори — от её эпика. Так дефект, из-за которого задача «Заблокирована»,
   * всегда виден в «Дефекты (st)» — других мест показа дефектов нет.
   */
  const defectsOf = useMemo(() => {
    const own = makeDefectsOf(defectIdx);
    return (i: Issue): Issue[] | null => {
      const d = own(i);
      if (d === null) return null;
      const inherited = blockingDefects(i, defectIdx, byEpic).filter(x => !d.includes(x));
      return inherited.length ? [...d, ...inherited] : d;
    };
  }, [defectIdx, byEpic]);
  const list = state?.lists.find(l => l.id === activeId) ?? null;
  /** Сортировка — свойство списка: сохраняется в браузере и в резервной копии, при открытии списка восстанавливается. */
  const sort: SortState = list?.sort ?? null;
  const setSort = (next: SortState) => updateList(l => {
    const { sort: _was, ...rest } = l;
    return next ? { ...rest, sort: next } : rest;
  });
  const audit = useMemo<PanelAudit | null>(() => list ? {
    id: `jira:${list.id}`,
    render: onClose => <JiraListAudit list={list} onClose={onClose} />,
  } : null, [list]);
  usePanelAudit(audit);
  // «Модель (st)»: прогоны тестовых моделей задач списка — сопоставляются на сервере сами (сгенерировали по задаче и
  // сохранили прогон — ссылка появляется). Грузим, только когда колонка видна; ошибка не стирает прежние ссылки.
  const [models, setModels] = useState<Record<string, TaskModelRun[]> | null>(null);
  const modelKeys = list && list.columns.includes(MODEL_COL) ? list.keys.join(",") : "";
  useEffect(() => {
    if (!modelKeys) return;
    let live = true;
    const load = () => getTaskModels(zephyrProject(), modelKeys.split(","))
      .then(r => { if (live) setModels(r.models); }, () => undefined);
    void load();
    const t = window.setInterval(load, 60_000);
    return () => { live = false; window.clearInterval(t); };
  }, [modelKeys]);
  /** Изменений людей, ждущих записи в Jira (уйдут при обновлении). */
  const pendingPeople = state?.jiraPending?.length ?? 0;

  // Задачи списка, которых ещё нет, — из Jira; у загруженных — связанные (один раз).
  const listKeys = list?.keys.join(",") ?? "";
  useEffect(() => {
    if (jira.state !== "ok" || !list || !state) return;
    const drafts = new Set(state.created.map(i => i.key));
    const need = list.keys.filter(k => !cache[k] && !drafts.has(k) && !missing.has(k) && !inflight.current.has(k));
    const rel = list.keys.map(k => cache[k]).filter((i): i is Issue => !!i && !relatedDone.current.has(i.key));
    if (need.length || rel.length) void sync(need, rel);
  }, [jira.state, listKeys, cache, missing]); // eslint-disable-line react-hooks/exhaustive-deps

  // Проект выбирается в настройках Jira — один на все списки: списки подстраиваются под него.
  useEffect(() => {
    if (!settingsProject || !state || state.lists.every(l => l.project === settingsProject)) return;
    update(s => ({ ...s, lists: s.lists.map(l => (l.project === settingsProject ? l : { ...l, project: settingsProject })) }));
  }, [settingsProject, state?.lists.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Поля проекта списка — для выбора колонок.
  const listProject = list?.project ?? "";
  useEffect(() => {
    if (jira.state !== "ok" || !listProject || projectFieldIds[listProject]) return;
    getProjectFields(listProject)
      .then(r => setProjectFieldIds(m => ({ ...m, [listProject]: r.fields })))
      .catch(() => { /* поля не загрузились — в выборе все поля сервера */ });
  }, [jira.state, listProject]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Людей из очереди — в поля Jira. Перед каждым обновлением из Jira (ручным и фоновым): после него в списке уже
   * значения из Jira. Jira отказала — красный баннер; Jira недоступна — очередь ждёт следующего раза.
   * Поля нет на экране редактирования задачи (у дефекта нет «Аналитика», у стори поле не на экране или нет прав) —
   * не ошибка, но и не молча: строкой, у каких задач и какое поле не записалось.
   */
  const flushPeople = async () => {
    const sent = stateRef.current?.jiraPending ?? [];
    if (!sent.length) return;
    try {
      const r = await writePeopleFields(sent);
      update(s => ({ ...s, jiraPending: dropSent(s.jiraPending ?? [], sent, r.results) }));
      const bad = r.results.filter(x => x.ok === false);
      setJiraPeopleErr(bad.length ? bad.map(b => `${b.key}: ${b.error}`).join("; ") : "");
      const skipped = r.results.filter(x => x.skipped);
      const byField = new Map<string, string[]>();
      for (const x of skipped) byField.set(x.field, [...(byField.get(x.field) ?? []), x.key]);
      setJiraPeopleInfo([
        r.done ? `В Jira записано людей: ${r.done}.` : "",
        ...[...byField].map(([f, keys]) => `Поле «${FIELD_BY_ID[f]?.name ?? f}» не на экране редактирования задачи (или нет прав на него) — не записано: ${keys.join(", ")}.`),
      ].filter(Boolean).join(" "));
    } catch (e) {
      setJiraPeopleErr(`${(e as Error).message}. Отправим при следующем обновлении`);
    }
  };

  /** Записать в Jira всех текущих людей списка (у кого есть имя в Jira) и сразу обновить из Jira. */
  const pushAllPeople = () => {
    if (!list || !state) return;
    const snap = peopleSnapshot(list, state.participants, jiraFields);
    const queued = queuePeopleChanges(state.jiraPending ?? [], snap);
    stateRef.current = { ...state, jiraPending: queued };      // flushPeople читает очередь отсюда — до перерисовки
    update(s => ({ ...s, jiraPending: queuePeopleChanges(s.jiraPending ?? [], snap) }));
    setJiraPeopleInfo(snap.notes.length ? `Не уйдёт в Jira: ${describeNotes(snap.notes)}.` : "");
    refreshFromJira();
  };

  /** «Обновить из Jira»: отправить людей из очереди, перечитать задачи списка и связанные, повторить упавшие. */
  const refreshFromJira = () => {
    if (!list || !state) return;
    inflight.current.clear(); relatedDone.current.clear();
    setMissing(() => new Set());
    const drafts = new Set(state.created.map(i => i.key));
    const id = list.id;
    void flushPeople().then(() => sync(list.keys.filter(k => !drafts.has(k)), [])).then(() => checkSources([id]));
  };

  /**
   * Фоновое обновление кэша: все задачи всех списков и связанные — раз в 30 минут, пока раздел открыт,
   * и сразу при открытии, если кэш старше 30 минут. На экране остаются данные из кэша, пока идёт загрузка.
   */
  const stateRef = useRef(state);
  stateRef.current = state;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const refreshAll = async () => {
    if (!stateRef.current) return;
    await flushPeople();
    const st = stateRef.current;
    if (!st) return;
    const drafts = new Set(st.created.map(i => i.key));
    // Архив фоном не обновляем — только если архивный список сейчас открыт.
    const lists = st.lists.filter(l => !l.archivedAt || l.id === activeIdRef.current);
    const keys = Array.from(new Set(lists.flatMap(l => l.keys))).filter(k => !drafts.has(k));
    if (!keys.length) return;
    relatedDone.current.clear();
    await sync(keys, []);
    await checkSources(lists.map(l => l.id));
    const c = issueCache(); c.refreshedAt = Date.now(); persistCache();
    setRefreshedAt(c.refreshedAt);
  };
  useEffect(() => {
    if (jira.state !== "ok") return;
    if (Date.now() - issueCache().refreshedAt > REFRESH_MS && Object.keys(issueCache().issues).length) void refreshAll();
    const t = setInterval(() => void refreshAll(), REFRESH_MS);
    return () => clearInterval(t);
  }, [jira.state]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Сколько задач у человека во всех списках: тестировщиком и в полях направлений (одна задача — один раз). */
  const usage = useMemo(() => {
    const u: Record<string, number> = {};
    const people = state?.participants ?? [];
    for (const l of state?.lists ?? []) for (const k of l.keys) {
      const ids = new Set(DIRECTIONS.map(d => directionAssignment(l, d.id, k, people).pid).filter((x): x is string => !!x));
      ids.forEach(id => { u[id] = (u[id] ?? 0) + 1; });
    }
    return u;
  }, [state?.lists, state?.participants]);

  // «Обновить из Jira» — в шапке панели, как у всех разделов.
  usePanelRefresh(state && list ? refreshFromJira : null, {
    busy: busy > 0, disabled: jira.state !== "ok", badge: pendingPeople || undefined,
    title: pendingPeople ? `Отправить в Jira людей (изменений: ${pendingPeople}) и перечитать задачи списка` : "Перечитать задачи списка из Jira",
  });

  /* ── Вид «График»: история статусов задач списка (и сторей его эпиков — по ним считается эпик) ── */
  const pickView = (v: "list" | "chart") => { setView(v); try { localStorage.setItem(VIEW_KEY, v); } catch { /* не запомнится */ } };
  const pickZoom = useCallback((w: number) => { setTlZoom(w); try { localStorage.setItem(ZOOM_KEY, String(w)); } catch { /* не запомнится */ } }, []);
  const chartKeys = useMemo(() => {
    if (!list || view !== "chart") return [];
    const ks = new Set<string>();
    for (const k of list.keys) {
      const i = byKey.get(k);
      if (!i || i.local) continue;
      ks.add(k);
      if (categoryOf(i) === "epic") for (const st of byEpic.get(k) ?? []) ks.add(st.key);
    }
    return Array.from(ks);
  }, [list, view, byKey, byEpic]);
  const loadHistory = useCallback(async (keys: string[]) => {
    if (!keys.length) return;
    keys.forEach(k => histAsked.current.add(k));
    setHistBusy(true); setHistErr("");
    try {
      const r = await issueHistory(keys);
      historyCache.items = { ...historyCache.items, ...r.items };
      setHist(historyCache.items);
    } catch (e) {
      keys.forEach(k => histAsked.current.delete(k));
      setHistErr((e as Error).message);
    }
    setHistBusy(false);
  }, []);
  useEffect(() => {
    if (jira.state !== "ok") return;
    void loadHistory(chartKeys.filter(k => !histAsked.current.has(k)));
  }, [chartKeys, jira.state, loadHistory, hist]);
  const timelines = useMemo(() => {
    const out = new Map<string, TaskTimeline>();
    if (view !== "chart" || !list || !state) return out;
    const items = list.keys.map(k => byKey.get(k)).filter((issue): issue is Issue => !!issue);
    const rows = issueLevel === "story" ? storyBlocks(items, byEpic).flatMap(block => block.rows) : items;
    for (const issue of rows) {
      const k = issue.key;
      const parent = issueLevel === "story" ? byKey.get(String(issue.fields[epicLinkId()] ?? "")) : undefined;
      const sharedPlan = parent && list.keys.includes(parent.key) ? hist[parent.key] : undefined;
      // Даты плашки: выбранное поле списка («Даты графика»), иначе даты эпика (STORY), иначе плановые поля Jira задачи.
      const cd = list.chartDates;
      const start = chartDateValue(cd?.start, issue, list) || sharedPlan?.planStart || hist[k]?.planStart || "";
      const end = chartDateValue(cd?.end, issue, list) || sharedPlan?.planEnd || hist[k]?.planEnd || "";
      out.set(k, taskTimeline({ issue, history: hist, mapping: state.mapping, log: state.stageLog, stories: byEpic.get(k) ?? [],
        plan: { start, end } }));
    }
    return out;
  }, [view, issueLevel, list, byKey, byEpic, hist, state?.mapping, state?.stageLog, stageOf]);   // eslint-disable-line react-hooks/exhaustive-deps
  /** Команда задачи: направления по порядку — от аналитики до поддержки, затем тестирование. */
  const teamOf = useCallback((issue: Issue): TeamMember[] => {
    if (!list || !state) return [];
    const byId = new Map(state.participants.map(p => [p.id, p]));
    const out: TeamMember[] = [];
    for (const f of ROLE_FIELDS) {
      const rv = list.roles?.[issue.key]?.[f.id];
      const p = rv?.pid ? byId.get(rv.pid) : undefined;
      const name = p?.name ?? rv?.name;
      if (name) out.push({ dir: f.label, name, role: p?.role ?? "", color: p?.color });
    }
    const tester = byId.get(list.assignees[issue.key] ?? "");
    if (tester) out.push({ dir: "Testing", name: tester.name, role: tester.role, color: tester.color });
    return out;
  }, [list, state]);

  if (!state) return <Shell><div className="p-6 text-sm text-text-muted">Загрузка…</div></Shell>;

  const reqName = new Map(reqOptions.map(r => [r.id, r.name]));
  // Пересечения по микросервисам в текущем списке: виджет слева, окно с деталями, подсветка в ячейках.
  const overlaps = list ? msOverlaps(list.keys, state.msLinks) : [];
  const msShared = new Map(overlaps.map(o => [o.service.trim().replace(/\s+/g, " ").toLowerCase(), o.keys]));
  const ctx: ColCtx | null = list ? {
    list, participants: state.participants, stageOf, defectsOf,
    reqsOf: key => (state.reqLinks[key] ?? []).map(id => reqName.get(id) ?? "удалён"),
    msOf: key => state.msLinks[key] ?? [],
    modelsOf: key => (models ? models[key] ?? [] : undefined),
  } : null;

  /* ── Колонки и группировка: поля проекта списка ── */
  const hasFolders = !!list?.folderList?.length;
  // Сначала поля Shark (st) и свои поля списка, потом поля Jira — они в выборе свёрнуты.
  const fieldOptions: PickOption[] = list ? [
    // Поля, которые считает Shark, — с пометкой (st): рядом с настоящим «Статусом» из Jira
    // стоит «Статус (st)», и их не перепутать.
    ...[STAGE_COL, DEFECTS_COL, BLOCK_COL, PARTICIPANT_COL, ...ROLE_COLS, LOAD_COL, REQ_COL, MS_COL, MODEL_COL, ...(hasFolders ? [FOLDER_COL] : [])]
      .map(c => ({ value: c, label: colLabel(c, list), group: "Поля Shark", hint: "st" })),
    ...list.ownFields.map(f => ({ value: `own:${f.id}`, label: f.name, group: "Свои поля списка", hint: `st · ${OWN_TYPE_LABEL[f.type]}` })),
    ...listFields(list, projectFieldIds[list.project] ?? null).map(f => ({ value: `jira:${f.id}`, label: f.name, group: f.custom ? `Пользовательские поля ${list.project}` : "Поля Jira",
                                     hint: f.custom ? f.id.replace("customfield_", "cf ") : undefined })),
  ] : [];
  /** Поля Jira в выборе колонок и группировки свёрнуты: их сотни, нужны редко. */
  const jiraGroup = (g: string) => g === "Поля Jira" || g.startsWith("Пользовательские поля");
  // Папка — не группировка, а уровень над ней (разделы таблицы), поэтому в группировке её нет.
  // Числа и время (дефекты, трудозатраты) — не для группировки: у каждой задачи своё значение.
  // Ссылки тоже не группируем — у каждой задачи своя.
  // «Поля в чат»: любые поля списка, кроме статуса (st) и названия — они и так в строке задачи.
  const chat: ChatFieldsCfg | undefined = list && ctx ? {
    options: fieldOptions.filter(o => !CHAT_FIXED_COLS.includes(o.value)),
    selected: list.chatFields ?? [],
    onChange: next => updateList(l => ({ ...l, chatFields: next })),
    lines: i => chatFieldLines(list.chatFields ?? [], i, ctx),
    numbered: !!list.chatNumbered,
    onNumbered: next => updateList(l => ({ ...l, chatNumbered: next })),
  } : undefined;
  const linkCols = list ? list.ownFields.filter(f => f.type === "link").map(f => `own:${f.id}`) : [];
  // «Даты графика»: любые поля-даты — Jira (срок, плановые, свои customfield) и свои поля списка с датой.
  const ownDateCols = list ? list.ownFields.filter(f => f.type === "date" || f.type === "datetime").map(f => `own:${f.id}`) : [];
  const dateOptions = fieldOptions.filter(o => jiraDateKind(o.value) !== null || ownDateCols.includes(o.value));
  const setChartDate = (edge: "start" | "end", ref: string) =>
    updateList(l => ({ ...l, chartDates: { ...l.chartDates, [edge]: ref || undefined } }));
  const chartToolbar = list ? (
    <div className="flex items-center gap-2 flex-wrap text-xs text-text-muted">
      <span>Даты графика:</span>
      {(["start", "end"] as const).map(edge => (
        <label key={edge} className="flex items-center gap-1.5">
          {edge === "start" ? "начало" : "окончание"}
          <Select sm searchable className="w-56" value={list.chartDates?.[edge] ?? ""} onChange={v => setChartDate(edge, v)}
            aria-label={edge === "start" ? "Поле начала плашки" : "Поле окончания плашки"}
            title="Пустое у задачи поле — берутся плановые даты Jira, у стори — даты эпика">
            <option value="">{edge === "start" ? "Плановое начало (Jira)" : "Плановое окончание (Jira)"}</option>
            {dateOptions.map(o => <option key={o.value} value={o.value}>{`${o.label}${o.hint?.startsWith("st") ? " (st)" : ""}`}</option>)}
          </Select>
        </label>
      ))}
    </div>
  ) : null;
  const groupOptions = fieldOptions.filter(o => ![
    "jira:summary", "jira:description", "jira:environment", DEFECTS_COL, FOLDER_COL, ...linkCols,
  ].includes(o.value));

  /* ── Задачи текущего списка с фильтром ── */
  const q = filter.trim().toLowerCase();
  const baseIssues = list ? list.keys.map(k => byKey.get(k)).filter((i): i is Issue => !!i) : [];
  const blocks = issueLevel === "story" ? storyBlocks(baseIssues, byEpic) : baseIssues.map(issue => ({ issue, rows: [issue] }));
  const valuesOf = (c: string, owner: Issue, row: Issue) => ctx ? colValues(c, isStoryColumn(c) ? row : owner, ctx) : [];
  const searchMatches = (owner: Issue, row: Issue) => !q || owner.key.toLowerCase().includes(q)
    || (owner !== row && String(owner.fields.summary ?? "").toLowerCase().includes(q))
    || row.key.toLowerCase().includes(q)
    || !!list?.columns.some(c => valuesOf(c, owner, row).some(v =>
      v.toLowerCase().includes(q) || (jiraDateKind(c) !== null && fmtJiraDate(v).includes(q))));
  const searchedBlocks = blocks.map(block => ({ ...block, rows: block.rows.filter(row => searchMatches(block.issue, row)) }))
    .filter(block => block.rows.length > 0);
  const searched = searchedBlocks.map(block => block.issue);
  // Фильтр колонки, которой больше нет в списке (убрали из колонок), не действует.
  const activeFilters = Object.entries(colFilters).filter(([c]) => list?.columns.includes(c));
  const passes = (owner: Issue, row: Issue, except?: string) => !ctx || activeFilters.every(([c, vals]) => {
    if (c === except) return true;
    const v = valuesOf(c, owner, row);
    return v.length ? v.some(x => vals.includes(x)) : vals.includes("");
  });
  const filteredBlocks = searchedBlocks.map(block => ({ ...block, rows: block.rows.filter(row => passes(block.issue, row)) }))
    .filter(block => block.rows.length > 0);
  const listIssues = filteredBlocks.map(block => block.issue);
  const storyRows = issueLevel === "story" ? new Map(filteredBlocks.filter(block => block.rows[0] !== block.issue)
    .map(block => [block.issue.key, block.rows])) : undefined;
  const displayOwners = new Map(filteredBlocks.flatMap(block => block.rows.map(row => [row.key, block.issue] as const)));
  /** Варианты фильтра колонки — по задачам, прошедшим остальные фильтры (как в Excel). */
  const filterOptions = (c: string): FilterOption[] => {
    if (!ctx) return [];
    const counts = new Map<string, number>();
    for (const block of searchedBlocks) {
      for (const row of block.rows) {
        if (!passes(block.issue, row, c)) continue;
        const vals = valuesOf(c, block.issue, row);
        for (const v of vals.length ? new Set(vals) : [""]) counts.set(v, (counts.get(v) ?? 0) + 1);
      }
    }
    const kind = jiraDateKind(c);
    return [...counts.entries()]
      .map(([value, count]) => ({ value, count, label: !value ? "(пусто)" : kind ? fmtJiraDate(value, kind === "datetime") : value }))
      .sort((a, b) => (!a.value ? 1 : !b.value ? -1 : a.label.localeCompare(b.label, "ru", { numeric: true })));
  };
  const foreign = list ? list.keys.filter(k => projectKeyOfIssue(k) !== list.project).length : 0;
  const selectedIssues = listIssues.filter(i => selected.has(i.key));
  const notFound = list ? list.keys.filter(k => missing.has(k) && !byKey.has(k)) : [];
  const pending = list ? list.keys.filter(k => !byKey.has(k) && !missing.has(k)).length : 0;

  /* ── Действия ── */
  const openList = (id: string) => {
    try {
      if (id && !state?.lists.find(l => l.id === id)?.archivedAt) localStorage.setItem(LAST_LIST_KEY, id);
    } catch { /* приватный режим */ }
    setActiveId(id); setFilter(""); setColFilters({}); stopSelecting();
  };
  /** В архив: открыт был он — переходим на следующий список в работе. */
  const archiveList = (id: string) => {
    update(s => setArchived(s, id, true));
    if (id === activeId) openList(state ? startList({ lists: state.lists.filter(l => l.id !== id) }, null) ?? "" : "");
  };
  const restoreList = (id: string) => update(s => setArchived(s, id, false));
  const navItem = (l: TaskList) => ({ id: l.id, name: l.name, project: l.project, count: l.keys.length, structure: !!l.structure });

  const createList = () => {
    const name = (newList ?? "").trim();
    if (!name) return;
    const tpl = state?.templates.find(t => t.id === newTpl);
    const project = settingsProject || list?.project || DEFAULT_PROJECT;
    const l = tpl ? listFromTemplate(name, project, tpl) : emptyList(name, project);
    update(s => ({ ...s, lists: [...s.lists, l] }));
    openList(l.id); setNewList(null); setNewTpl("");
  };

  /** Поля задачи из формы — пока Jira не вернула свои (или для черновика). */
  const formFields = (d: IssueDraft) => ({
    summary: d.summary, description: d.description, issuetype: d.type, priority: d.priority || null,
    components: d.components, labels: d.labels, [epicLinkId()]: d.epicKey || null,
    // Стори черновика (режим «Стори» формы) — только в Shark; в Jira уходит связью при отправке.
    ...(d.storyKey ? { [DRAFT_STORY]: d.storyKey } : {}),
  });

  /**
   * Созданная в Jira задача: сразу в список с полями из формы, а через пару секунд
   * перечитываем её из Jira — статус и остальные поля проставляет Jira.
   */
  const addJiraIssue = (key: string, issue: Issue) => {
    mergeIssues([issue]);
    setTimeout(() => void sync([key], []), 2000);
  };

  /** Задача из формы «Создать задачу»: созданная в Jira — с настоящим ключом, иначе — черновик Shark. */
  const saveIssue = (d: IssueDraft) => {
    if (!list) return;
    // Создали в Jira без галочки «Добавить в список» — в списке ничего не меняем.
    if (d.jira && d.addToList === false) return;
    const now = nowStamp();
    // Форма могла быть свёрнута, а состояние — уже другим: номер черновика — из свежего сохранения.
    const key = d.jira?.key ?? draftKey(list.project, loadState().nextKey);
    if (d.jira) addJiraIssue(key, { key, url: d.jira.url, fields: { ...formFields(d), created: now, updated: now } });
    update(s => ({
      ...s,
      created: d.jira ? s.created : [...s.created, { key, local: true, fields: { ...formFields(d), created: now, updated: now } }],
      nextKey: d.jira ? s.nextKey : s.nextKey + 1,
      lists: s.lists.map(l => l.id !== activeId ? l : {
        ...l, keys: [key, ...l.keys.filter(k => k !== key)],
        assignees: d.participantId ? { ...l.assignees, [key]: d.participantId } : l.assignees,
      }),
    }));
  };

  /** Черновик из списка → поля формы. */
  const draftOf = (i: Issue): IssueDraft & { key: string } => ({
    key: i.key,
    type: String(i.fields.issuetype ?? "Дефект"),
    summary: String(i.fields.summary ?? ""),
    description: String(i.fields.description ?? ""),
    priority: String(i.fields.priority ?? ""),
    labels: Array.isArray(i.fields.labels) ? i.fields.labels : [],
    epicKey: String(i.fields[epicLinkId()] ?? ""),
    storyKey: String(i.fields[DRAFT_STORY] ?? ""),
    components: Array.isArray(i.fields.components) ? i.fields.components : [],
    standType: "",
    participantId: list?.assignees[i.key] ?? "",
  });

  /** Сохранили черновик (обновить поля) или отправили его в Jira (заменить на настоящую задачу). */
  const saveDraft = (old: Issue, d: IssueDraft) => {
    const fields = { ...old.fields, ...formFields(d), updated: nowStamp() };
    if (d.jira) addJiraIssue(d.jira.key, { key: d.jira.key, url: d.jira.url, fields });
    update(s => {
      // Отправленный черновик становится задачей Jira: из черновиков уходит, всё Shark-овое по ключу переезжает.
      const next = d.jira
        ? (r => ({ ...r, created: r.created.filter(i => i.key !== d.jira!.key) }))(replaceDraft(s, old.key, { key: d.jira.key, url: d.jira.url, fields }))
        : { ...s, created: s.created.map(i => (i.key === old.key ? { ...i, fields } : i)) };
      const key = d.jira?.key ?? old.key;
      return {
        ...next,
        lists: next.lists.map(l => l.id !== activeId ? l : {
          ...l, assignees: d.participantId ? { ...l.assignees, [key]: d.participantId }
            : Object.fromEntries(Object.entries(l.assignees).filter(([k]) => k !== key)),
        }),
      };
    });
  };

  /* Формы регистрации живут выше раздела: их можно свернуть и уйти на другую вкладку (lib/backgroundForms.ts). */
  const openCreate = () => {
    if (!list || !state) return;
    openForm(control => <IssueFormModal control={control} project={list.project} participants={state.participants} listName={list.name} onSave={saveIssue}
      onAddPerson={name => addPerson(TESTING, name)} />);
  };
  const openDraft = (issue: Issue) => {
    if (!state) return;
    openForm(control => <IssueFormModal control={control} project={projectKeyOfIssue(issue.key)} participants={state.participants}
      onAddPerson={name => addPerson(TESTING, name)} initial={draftOf(issue)} onSave={d => saveDraft(issue, d)} />);
  };
  const openDefect = (issue: Issue) => {
    if (!state) return;
    const epic = categoryOf(issue) === "epic";
    const epicKey = epic ? issue.key : String(issue.fields[epicLinkId()] ?? "");
    openForm(control => (
      <IssueFormModal control={control} jiraOnly project={projectKeyOfIssue(issue.key)} participants={state.participants}
        // Эпик — режим «Эпик» с ним; стори и прочее — режим «Стори» с этой задачей (эпик стори остаётся в поле на случай переключения).
        prefill={{ type: "Дефект", epicKey }}
        linkTo={epic ? undefined : { key: issue.key, summary: String(issue.fields.summary ?? "") }}
        // Новый дефект — сразу в кэш (с Epic Link и связями), чтобы окно «Дефекты» и маркер в списке его показали.
        onSave={d => { if (d.jira) void sync([d.jira.key], []); }} />
    ));
  };

  const importStructure = ({ structure, items, target }: StructureImport) => {
    const folders = Object.fromEntries(items.map(i => [i.key, i.folder]));
    const keys = items.map(i => i.key);
    const meta = { id: structure.id, name: structure.name, importedAt: nowStamp() };
    if (target === "new") {
      // Проект нового списка — тот, чьих задач в структуре больше.
      const counts = new Map<string, number>();
      keys.forEach(k => counts.set(projectKeyOfIssue(k), (counts.get(projectKeyOfIssue(k)) ?? 0) + 1));
      const project = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? list?.project;
      const l: TaskList = {
        ...emptyList(structure.name, project), keys, folders, structure: meta,
        folderList: Array.from(new Set(items.map(i => i.folder))),
        columns: [...DEFAULT_COLUMNS, DEFECTS_COL, BLOCK_COL], groupBy: [],
      };
      update(s => ({ ...s, lists: [...s.lists, l] }));
      openList(l.id);
    } else {
      updateList(l => ({
        ...l,
        keys: [...l.keys, ...keys.filter(k => !l.keys.includes(k))],
        folders: { ...l.folders, ...folders },
        folderList: Array.from(new Set([...(l.folderList ?? []), ...items.map(i => i.folder)])),
        structure: meta,
      }));
    }
  };

  /**
   * Импорт из Excel: задачи Jira по номерам (данные подтянутся из Jira) и задачи Shark (черновики) из строк без номера;
   * папки, свои поля (новые — текстовые), колонки Jira, люди направлений и тестировщик, ручной «Статус (st)».
   * «by-date»: каждая дата — свой список «<префикс> <дата>»; список с таким именем (в работе) дополняется, иначе создаётся.
   * Своё поле с тем же названием, что уже есть в списке, не дублируется — значения идут в него (повторный импорт).
   */
  const importExcel = (r: ExcelImport) => {
    const now = nowStamp();
    const projectOf = (items: ExcelItem[]) => {
      const counts = new Map<string, number>();
      items.forEach(i => { if (i.key) counts.set(projectKeyOfIssue(i.key), (counts.get(projectKeyOfIssue(i.key)) ?? 0) + 1); });
      return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? list?.project ?? DEFAULT_PROJECT;
    };
    // Группы «список ← задачи»: id существующего списка или новый список с именем.
    const groups: { listId: string; name: string; isNew: boolean; items: ExcelItem[] }[] = [];
    const live = state ? liveLists(state) : [];
    if (r.target === "by-date") {
      const by = new Map<string, ExcelItem[]>();
      for (const i of r.items) { const n = `${r.listPrefix} ${i.list ?? ""}`.trim(); by.set(n, [...(by.get(n) ?? []), i]); }
      for (const [name, items] of by) {
        const hit = live.find(l => l.name === name);
        groups.push({ listId: hit?.id ?? newId("lst"), name, isNew: !hit, items });
      }
    } else if (r.target === "new") groups.push({ listId: newId("lst"), name: r.name || "Импорт из Excel", isNew: true, items: r.items });
    else if (list) groups.push({ listId: list.id, name: list.name, isNew: false, items: r.items });
    if (!groups.length) return;

    update(s => {
      let next = s.nextKey;
      const drafts: Issue[] = [];
      const updatedDrafts = new Map<string, Record<string, string>>();
      const name = (pid: string) => s.participants.find(p => p.id === pid)?.name ?? "";
      const stageManual = { ...s.stageManual };
      const stageLog = { ...s.stageLog };
      const shaped = new Map<string, TaskList>();
      for (const g of groups) {
        const project = g.isNew ? projectOf(g.items) : (s.lists.find(l => l.id === g.listId)?.project ?? projectOf(g.items));
        const base = g.isNew ? { ...emptyList(g.name, project), id: g.listId } : s.lists.find(l => l.id === g.listId)!;
        // Строка без номера — черновик Shark со своим ключом «ПРОЕКТ-ЧЕРНОВИК-N». Повторная загрузка: черновик этого
        // списка с той же темой обновляется, а не создаётся заново.
        const inList = new Set(base.keys);
        const bySummary = new Map(s.created.filter(d => inList.has(d.key))
          .map(d => [String(d.fields.summary ?? "").trim().toLowerCase(), d.key]));
        const rows = g.items.map(i => {
          if (i.key) return { ...i, key: i.key };
          const old = bySummary.get(String(i.fields?.summary ?? "").trim().toLowerCase());
          if (old) { updatedDrafts.set(old, { ...i.fields }); return { ...i, key: old }; }
          const key = draftKey(project, next++);
          drafts.push({ key, local: true, fields: { ...i.fields, created: now, updated: now } });
          return { ...i, key };
        });
        // Свои поля: то же название уже есть в списке — значения идут в него.
        const byName = new Map(base.ownFields.map(f => [f.name.trim().toLowerCase(), f.id]));
        const remap = new Map(r.newOwn.map(f => [f.id, byName.get(f.name.trim().toLowerCase()) ?? f.id]));
        const usedOwn = new Set(rows.flatMap(i => Object.keys(i.values)));
        const addOwn = r.newOwn.filter(f => remap.get(f.id) === f.id && usedOwn.has(f.id));
        const values = { ...base.values };
        const roles = { ...(base.roles ?? {}) };
        const assignees = { ...base.assignees };
        const folders = { ...base.folders };
        for (const i of rows) {
          const v = Object.fromEntries(Object.entries(i.values).map(([id, x]) => [remap.get(id) ?? id, x]));
          if (Object.keys(v).length) values[i.key] = { ...values[i.key], ...v };
          for (const [dir, pid] of Object.entries(i.roles)) roles[i.key] = { ...roles[i.key], [dir]: { ...roles[i.key]?.[dir], pid, name: name(pid) } };
          if (i.tester) assignees[i.key] = i.tester;
          if (i.folder) folders[i.key] = i.folder;
          if (i.stage) {
            stageManual[i.key] = i.stage;
            // Без «base» ручной статус держится, пока его не снимут: этап по Jira в момент импорта ещё не известен.
            stageLog[i.key] = [...(stageLog[i.key] ?? []), { at: new Date().toISOString(), stage: i.stage, base: "" }].slice(-200);
          }
        }
        const folderNames = Array.from(new Set(rows.map(i => i.folder).filter((f): f is string => !!f)));
        const roleDirs = new Set(rows.flatMap(i => Object.keys(i.roles)));
        const extra = [...r.jiraCols, ...(rows.some(i => i.tester) ? [PARTICIPANT_COL] : []), ...[...roleDirs].map(d => `role:${d}`),
          ...addOwn.map(f => `own:${f.id}`)].filter(c => !base.columns.includes(c));
        shaped.set(g.listId, {
          ...base, values, roles, assignees,
          ownFields: [...base.ownFields, ...addOwn.map(f => ({ ...f, type: "text" as const, options: [] }))],
          keys: [...base.keys, ...rows.map(i => i.key).filter(k => !base.keys.includes(k))],
          columns: [...base.columns, ...extra],
          ...(folderNames.length && { folders, folderList: Array.from(new Set([...(base.folderList ?? []), ...folderNames])) }),
        });
      }
      const lists = [...s.lists.map(l => shaped.get(l.id) ?? l), ...groups.filter(g => g.isNew).map(g => shaped.get(g.listId)!)];
      const created = s.created.map(d => (updatedDrafts.has(d.key) ? { ...d, fields: { ...d.fields, ...updatedDrafts.get(d.key), updated: now } } : d));
      return { ...s, lists, created: [...created, ...drafts], nextKey: next, stageManual, stageLog };
    });
    const firstNew = groups.find(g => g.isNew);
    if (firstNew && r.target !== "current") openList(firstNew.listId);
    setModal(null);
    const jira = r.items.filter(i => i.key).length, shark = r.items.length - jira;
    const created = groups.filter(g => g.isNew).length, extended = groups.length - created;
    notify({ kind: "success", title: `Из Excel: задач ${r.items.length}`,
      text: [r.target === "by-date" && `списков новых ${created}, дополнено ${extended}`, `из Jira ${jira}`,
        shark && `задач Shark без номера ${shark}`, r.skipped && `пропущено строк ${r.skipped}`].filter(Boolean).join(", ") });
  };

  /** Повторный импорт той же структуры в текущий список: новые задачи и папки подтянутся. */
  const refreshStructure = () => {
    const st = list?.structure;
    if (!st) return;
    setBusy(b => b + 1);
    getStructureTree(st.id)
      .then(r => importStructure({ structure: { id: st.id, name: st.name }, items: flattenStructure(r.root), target: "current" }))
      .catch(e => setLoadErr(`Структура «${st.name}» не прочиталась: ${(e as Error).message}`))
      .finally(() => setBusy(b => b - 1));
  };

  /**
   * Сверка источников (JQL-фильтров и релизов) списков с Jira: новые задачи встают с «n» в «Без папки»,
   * выпавшие помечаются «У». Идёт вместе с обновлением кэша — фоновым и по кнопке «Обновить из Jira».
   */
  const checkSources = async (listIds: string[]) => {
    const st = stateRef.current;
    if (!st) return;
    const errors: string[] = [];
    for (const l of st.lists.filter(x => listIds.includes(x.id))) {
      for (const src of l.sources ?? []) {
        try {
          let keys: string[], truncated = false;
          if (src.kind === "jql") {
            const r = await searchIssues(src.query, 1000);
            mergeIssues(r.issues);
            keys = r.issues.map(i => i.key); truncated = r.truncated;
          } else {
            const d = await getRelease(src.query, l.project);
            mergeIssues([...d.issues, ...d.epics]);
            keys = releaseKeys(composeRelease(d.issues, d.epics, d.epic_link)); truncated = d.truncated;
          }
          const now = nowStamp();
          update(s => ({ ...s, lists: s.lists.map(x => (x.id === l.id ? applySourceCheck(x, src.id, keys, truncated, now) : x)) }));
        } catch (e) { errors.push(`${src.kind === "jql" ? "фильтр" : "релиз"} «${src.name.slice(0, 60)}»: ${(e as Error).message}`); }
      }
    }
    if (errors.length) setLoadErr(`Состав источников не сверен — ${errors.join("; ")}`);
  };

  /* ── Папки списка ── */
  /** Переименование в уже существующее имя сливает папки. */
  const renameFolder = (name: string, next: string) => updateList(l => ({
    ...l,
    folderList: Array.from(new Set((l.folderList ?? []).map(f => (f === name ? next : f)))),
    folders: Object.fromEntries(Object.entries(l.folders ?? {}).map(([k, f]) => [k, f === name ? next : f])),
  }));
  const deleteFolder = (name: string) => updateList(l => ({
    ...l,
    folderList: (l.folderList ?? []).filter(f => f !== name),
    folders: Object.fromEntries(Object.entries(l.folders ?? {}).filter(([, f]) => f !== name)),
  }));
  /** Требования по задачам: на уровне Shark (общие на все списки). */
  /** Микросервисы задач: «set» — значение ячейки; add / replace / remove — массово для выбранных (как требования). */
  const setMs = (keys: string[], names: string[], mode: ReqAssignMode | "set") => update(s => {
    const links = { ...s.msLinks };
    const key = (n: string) => n.trim().toLowerCase();
    for (const k of keys) {
      const cur = links[k] ?? [];
      const next = mode === "set" || mode === "replace" ? names
        : mode === "add" ? [...cur, ...names.filter(n => !cur.some(c => key(c) === key(n)))]
        : cur.filter(c => !names.some(n => key(n) === key(c)));
      if (next.length) links[k] = next; else delete links[k];
    }
    return { ...s, msLinks: links };
  });

  const setReqs = (keys: string[], ids: string[], mode: ReqAssignMode | "set") => update(s => {
    const links = { ...s.reqLinks };
    for (const k of keys) {
      const cur = links[k] ?? [];
      const next = mode === "set" || mode === "replace" ? ids
        : mode === "add" ? Array.from(new Set([...cur, ...ids])) : cur.filter(x => !ids.includes(x));
      if (next.length) links[k] = next; else delete links[k];
    }
    return { ...s, reqLinks: links };
  });

  /* ── Отчёт в чат и чек-лист: только отмеченные задачи, в порядке таблицы, по папкам ── */
  const reportSections = (): ReportSection[] => {
    if (!list || !ctx) return [];
    const all = list.keys.map(k => byKey.get(k)).filter((i): i is Issue => !!i);
    const chosen = sortIssues(all, sort, ctx).filter(i => selected.has(i.key));
    return list.folderList?.length
      ? folderSections(list, chosen).map(sec => ({ folder: sec.name ?? NO_FOLDER, issues: sec.issues }))
      : [{ folder: null, issues: chosen }];
  };

  const copyText = copyToClipboard;

  const deliver = async (text: string, note: string) => {
    if (await copyText(text)) { setPendingCopy(null); setReportNote(note); }
    else { setPendingCopy(text); setReportNote("Браузер не дал скопировать автоматически — нажмите «Скопировать»."); }
  };

  /** Один лист на каждое сохранённое представление. */
  const exportExcel = async () => {
    if (!ctx || !list || excelBusy) return;
    setExcelBusy(true);
    try {
      flushSync(() => setRenderExport(true));
      const views = listViews(list);
      const tables = Array.from(exportTables.current?.querySelectorAll("table") ?? []);
      if (tables.length !== views.length) throw new Error("Не удалось подготовить таблицы представлений.");
      const defects = new Map<string, Issue[]>();
      const sheets = views.map((view, i) => jiraViewSheet(tables[i], allIssues,
        { ...ctx, list: switchView(list, view.id) }, selected, state.reqUrls, view.name, defects));
      setRenderExport(false);
      const name = await downloadJiraViews(list.name, sheets, defects, stageOf);
      setReportNote(`Выгружено в Excel: представлений ${sheets.length} — ${name}`);
    } catch (e) { setReportNote((e as Error).message); }
    finally { setRenderExport(false); setExcelBusy(false); }
  };

  const copyChatReport = async () => {
    if (!ctx) return;
    const sections = reportSections();
    const n = sections.reduce((a, x) => a + x.issues.length, 0);
    await deliver(chatReport(sections, ctx, chat?.lines, chat?.numbered), `Скопировано для чата: задач ${n}.`);
  };

  /**
   * Чек-лист: у фич с требованиями и при выбранной модели — критически важные проверки от LLM
   * (по одной фиче за раз, с прогрессом); у остальных — только «Результат проверок:».
   */
  const copyChecklist = async () => {
    if (!state) return;
    const sections = reportSections();
    const all = sections.flatMap(x => x.issues);
    const withReqs = all.filter(i => (state.reqLinks[i.key] ?? []).some(id => reqName.has(id)));
    const checks: Record<string, string[]> = {};
    let failed = 0, firstErr = "";
    cancelReport.current = false;
    setReportNote(""); setPendingCopy(null);
    if (withReqs.length && provider) {
      setReportBusy({ done: 0, total: withReqs.length });
      for (const [n, i] of withReqs.entries()) {
        if (cancelReport.current) break;
        const ids = (state.reqLinks[i.key] ?? []).filter(id => reqName.has(id));
        const sig = `${ids.join(",")}|${String(i.fields.summary ?? "")}`;
        const hit = checksCache.current.get(i.key);
        if (hit?.sig === sig) checks[i.key] = hit.checks;
        else {
          try {
            const r = await taskChecklist({ key: i.key, summary: String(i.fields.summary ?? i.key), requirement_ids: ids, provider });
            checks[i.key] = r.checks;
            checksCache.current.set(i.key, { sig, checks: r.checks });
          } catch (e) { failed++; firstErr ||= (e as Error).message; }
        }
        setReportBusy({ done: n + 1, total: withReqs.length });
      }
      setReportBusy(null);
    }
    const done = Object.keys(checks).length;
    const parts = [`Чек-лист скопирован: фич ${all.length}`];
    if (withReqs.length && !provider) parts.push("модель не выбрана — проверки не сгенерированы");
    else if (withReqs.length) parts.push(`с проверками ${done}`);
    if (cancelReport.current) parts.push("генерация прервана");
    if (failed) parts.push(`не сгенерировано ${failed}: ${firstErr.slice(0, 120)}`);
    await deliver(checklistReport(sections, checks), parts.join(" · ") + ".");
  };

  /** Исключить задачи из нагрузки (skip) или вернуть. */
  const setNoLoad = (keys: string[], skip: boolean) => updateList(l => {
    const n = { ...l.noLoad };
    for (const k of keys) { if (skip) n[k] = true; else delete n[k]; }
    return { ...l, noLoad: n };
  });

  const moveSelectedToFolder = (folder: string | null) => {
    updateList(l => [...selected].reduce((acc, k) => setFolder(acc, k, folder), l));
    setSelected(new Set());
  };

  /** Перенести задачи открытого списка в другой: выбранные — из панели выбора, или перетащенные на список слева. */
  const moveToList = (toId: string, keys: string[]) => {
    if (!activeId || !keys.length) return;
    update(st => moveIssues(st, activeId, toId, keys));
    setSelected(p => { const n = new Set(p); keys.forEach(k => n.delete(k)); return n; });
  };

  /** Статусы сменены в Jira — перечитываем эти задачи (и связанные: этап эпика мог сдвинуться). */
  /**
   * Статус (st) руками в любую сторону; null — вернуть расчёт по Jira. Каждая смена — отметка в журнале (время и этап
   * по Jira в этот момент): ручной держится, пока Jira не сдвинется, а журнал — хронология на графике.
   */
  const setStageManual = (key: string, st: Stage | null) => {
    const issue = cache[key] ?? state?.created.find(i => i.key === key);
    const base = issue ? stageKeyOf(jiraStageOf(stageOf(issue))) : "";
    update(s => {
      const m = { ...s.stageManual };
      if (st) m[key] = st; else delete m[key];
      const mark = { at: new Date().toISOString(), stage: st, base };
      return { ...s, stageManual: m, stageLog: { ...s.stageLog, [key]: [...(s.stageLog[key] ?? []), mark].slice(-200) } };
    });
  };

  /**
   * Привязать выбранные задачи к target: у эпика — Epic Link (дефекты и стори), у остальных — связь «Relates» (дефекты).
   * Идёт фоном, итог — уведомлением; затем задачи и target перечитываются из Jira — окна дефектов и сторей обновляются сами.
   */
  const linkTo = async (target: Issue, kind: "defects" | "stories", issues: Issue[]) => {
    const keys = issues.map(i => i.key);
    if (!keys.length) return;
    mergeIssues(issues);
    const mode = categoryOf(target) === "epic" ? "epic" : "relates";
    const what = kind === "stories" ? "Стори" : "Дефекты";
    try {
      const r = await linkIssues(target.key, keys, mode);
      const bad = r.results.filter(x => !x.ok);
      notify({
        kind: bad.length ? (r.done ? "info" : "error") : "success",
        title: `${what} → ${target.key}: ${mode === "epic" ? "Epic Link проставлен" : "связаны"} у ${r.done} из ${keys.length}`,
        text: bad.length ? bad.map(b => `${b.key}: ${b.error}`).join(" · ") : keys.join(", "),
      });
    } catch (e) {
      notify({ kind: "error", title: `${what} не привязаны к ${target.key}`, text: (e as Error).message });
    }
    await sync([...keys, target.key], []);
  };

  // Выбор не сбрасываем: окно остаётся открытым для следующего шага. Сброс — при закрытии окна.
  const afterTransitions = (keys: string[]) => {
    void sync(keys, []);
    // История этих задач изменилась — на графике перечитаем.
    keys.forEach(k => { histAsked.current.delete(k); delete historyCache.items[k]; });
    setHist({ ...historyCache.items });
  };

  editedHandler.current = afterTransitions;

  const saveOwn = (f: OwnField) => updateList(l => {
    const exists = l.ownFields.some(x => x.id === f.id);
    return {
      ...l,
      ownFields: exists ? l.ownFields.map(x => (x.id === f.id ? f : x)) : [...l.ownFields, f],
      columns: exists || l.columns.includes(`own:${f.id}`) ? l.columns : [...l.columns, `own:${f.id}`],
    };
  });
  const deleteOwn = (id: string) => updateList(l => ({
    ...l,
    ownFields: l.ownFields.filter(x => x.id !== id),
    columns: l.columns.filter(c => c !== `own:${id}`),
    groupBy: l.groupBy.filter(c => c !== `own:${id}`),
    values: Object.fromEntries(Object.entries(l.values).map(([k, v]) => { const { [id]: _drop, ...rest } = v; return [k, rest]; })),
  }));
  const ownUsed = (id: string) => !!list && Object.values(list.values).some(v => {
    const x = v[id]; return Array.isArray(x) ? x.length > 0 : !!x;
  });

  /** Из свёрнутой полоски: развернуть колонку и сразу открыть нужную настройку. */

  const table = list && ctx && state ? (
    <ListTable key={list.id} ctx={ctx} issues={listIssues} storyRows={storyRows} sort={sort} onSort={setSort}
      timeFmt={timeFmt} onTimeFmt={f => { setTimeFmt(f); setTimeFmtState(f); }}
      selecting={selecting} onToggleSelecting={() => (selecting ? stopSelecting() : setSelecting(true))}
      selected={selected}
      onSelect={(keys, on) => setSelected(prev => { const n = new Set(prev); keys.forEach(k => (on ? n.add(k) : n.delete(k))); return n; })}
      onValue={(key, fid, v) => updateList(l => ({ ...l, values: { ...l.values, [key]: { ...l.values[key], [fid]: v } } }))}
      colFilters={colFilters} filterOptions={filterOptions}
      onResetFilters={activeFilters.length ? () => setColFilters({}) : undefined}
      onColFilter={(c, vals) => setColFilters(f => {
        const next = { ...f };
        if (vals) next[c] = vals; else delete next[c];
        return next;
      })}
      stageManual={state.stageManual}
      onStageManual={setStageManual}
      onIcon={(key, fid, code) => updateList(l => {
        const row = { ...l.icons?.[key] };
        if (code) row[fid] = code; else delete row[fid];
        return { ...l, icons: { ...l.icons, [key]: row } };
      })}
      onParticipant={(key, id) => updateListPeople(l => {
        const a = { ...l.assignees };
        if (id) a[key] = id; else delete a[key];
        return { ...l, assignees: a };
      })}
      onRemove={key => { updateList(l => ({ ...l, keys: l.keys.filter(k => k !== key), marks: withoutMark(l.marks, key) })); setSelected(p => { const n = new Set(p); n.delete(key); return n; }); }}
      onClearMark={key => updateList(l => ({ ...l, marks: withoutMark(l.marks, key) }))}
      onOpenDefects={issue => setModal({ defectsFor: issue })}
      onOpenIssue={openIssueWin}
      onMoveRow={(key, target, place) => updateList(l => ({ ...l, keys: moveItem(l.keys, key, target, place) }))}
      onMoveColumn={(col, target, place) => updateList(l => ({ ...l, columns: moveItem(l.columns, col, target, place) }))}
      onMoveToGroup={(key, changes, target, place) => updateListPeople(l => {
        const moved = applyGroupMove(l, state.participants, key, changes);
        return target ? { ...moved, keys: moveItem(moved.keys, key, target, place) } : moved;
      })}
      onMoveToFolder={(key, folder, target, place) => updateList(l => {
        const moved = setFolder(l, key, folder);
        return target ? { ...moved, keys: moveItem(moved.keys, key, target, place) } : moved;
      })}
      onResizeColumn={(col, w) => updateList(l => {
        const widths = { ...l.widths };
        if (w === null) delete widths[col]; else widths[col] = w;
        return { ...l, widths };
      })}
      onRenameFolder={renameFolder}
      onDeleteFolder={deleteFolder}
      onMoveFolder={(name, target, place) => updateList(l => ({ ...l, folderList: moveItem(l.folderList ?? [], name, target, place) }))}
      onOpenDraft={openDraft}
      onSpend={(key, patch) => updateList(l => {
        const cur = { ...l.spend?.[key] };
        if ("plan" in patch) { if (patch.plan == null) delete cur.plan; else cur.plan = patch.plan; }
        return { ...l, spend: { ...l.spend, [key]: cur } };
      })}
      onTogglePin={col => updateList(l => {
        const p = l.pinned ?? [];
        return { ...l, pinned: p.includes(col) ? p.filter(c => c !== col) : [...p, col] };
      })}
      onToggleWrap={fid => updateList(l => ({ ...l, ownFields: l.ownFields.map(f => (f.id === fid ? { ...f, wrap: !f.wrap } : f)) }))}
      onOpenStage={issue => setModal({ stageFor: issue })}
      onRole={(key, fid, patch) => updateListPeople(l => ({
        ...l, roles: { ...l.roles, [key]: { ...l.roles?.[key], [fid]: { ...l.roles?.[key]?.[fid], ...patch } } },
      }))}
      onAddPerson={addPerson} onLeaveDirection={leaveDirection}
      onNoLoad={(key, skip) => setNoLoad([key], skip)}
      reqLinks={state.reqLinks} reqUrls={state.reqUrls} reqOptions={reqOptions} onReqs={(key, ids) => setReqs([key], ids, "set")}
      msLinks={state.msLinks} msCatalog={msCatalog.ms} msInfo={msCatalog.info} onCreateMs={createMs} msShared={msShared}
      onMs={(key, names) => setMs([key], names, "set")}
      onReqUrl={(key, u) => update(s => {
        const m = { ...s.reqUrls };
        if (u) m[key] = u; else delete m[key];
        return { ...s, reqUrls: m };
      })} />
  ) : null;

  // «д · ч · мин» считает день по норме из настроек нагрузки — до отрисовки ячеек.
  if (state) setTimeDay(state.loadSettings.dayMinutes);

  return (
    <Shell>
      {renderExport && table && ctx && list && <div ref={exportTables} aria-hidden="true" inert
        className="fixed left-[-100000px] top-0 pointer-events-none">
        {listViews(list).map(view => cloneElement(table, {
          key: view.id, tableRef: undefined, ctx: { ...ctx, list: switchView(list, view.id) },
          issues: blocks.filter(b => selected.has(b.issue.key)).map(b => b.issue),
          storyRows: issueLevel === "story" ? new Map(blocks.filter(b => b.rows[0] !== b.issue).map(b => [b.issue.key, b.rows])) : undefined,
          colFilters: {},
        }))}
      </div>}
      <div className="h-full flex gap-4 p-6 overflow-hidden">
        {collapsed ? (
          /* ── Свёрнутая полоска ── */
          <aside aria-label="Списки (свёрнуто)" className="w-12 flex-shrink-0 flex flex-col items-center gap-2 overflow-hidden animate-fade-in">
            <RailButton label="Развернуть колонку  [" onClick={() => toggleAside(false)}><PanelLeftOpen className="w-4 h-4" /></RailButton>
            <div className="w-12 flex-1 min-h-0 bg-bg-card border border-border-main rounded-xl py-1.5 flex flex-col items-center gap-1 overflow-y-auto scrollbar-thin">
              {state.lists.filter(l => !l.archivedAt || l.id === activeId).map(l => (
                <button key={l.id} type="button" onClick={() => openList(l.id)} aria-label={l.name} aria-current={l.id === activeId}
                  title={`${l.name} · ${l.project} · задач: ${l.keys.length}`}
                  className={`w-9 h-9 flex-shrink-0 rounded-lg text-[11px] font-bold transition-colors
                    ${l.id === activeId ? "bg-primary text-white" : "bg-bg-subtle text-text-muted hover:text-primary"}`}>
                  {shortName(l.name)}
                </button>
              ))}
              <button type="button" onClick={() => { toggleAside(false); setNewList(""); }} aria-label="Новый список" title="Новый список"
                className="w-9 h-9 flex-shrink-0 rounded-lg border border-dashed border-border-main text-text-muted hover:text-primary hover:border-primary/40 flex items-center justify-center">
                <Plus className="w-4 h-4" />
              </button>
            </div>
            <button type="button" onClick={() => setModal("participants")} aria-label="Справочник людей"
              title={`Справочник людей: ${state.participants.map(p => p.name).join(", ") || "пока никого"}`}
              className="w-12 flex-shrink-0 bg-bg-card border border-border-main rounded-xl py-2 flex flex-col items-center -space-y-1.5 hover:border-primary/40">
              {state.participants.slice(0, 4).map(p => (
                <span key={p.id} className="w-6 h-6 rounded-full ring-2 ring-[var(--color-bg-card,#fff)] flex items-center justify-center text-white text-[9px] font-bold"
                  style={{ backgroundColor: p.color }}>{initials(p.name)}</span>
              ))}
              {state.participants.length > 4 && <span className="pt-2 text-[10px] text-text-muted">+{state.participants.length - 4}</span>}
              {state.participants.length === 0 && <Users className="w-4 h-4 text-text-muted" />}
            </button>
            <RailButton label="Статус (st): сопоставление" onClick={() => setModal("stages")}><GitBranch className="w-4 h-4" /></RailButton>
            <span title={jira.state === "ok" ? `Jira подключена: ${jira.baseUrl}` : jira.state === "error" ? `Jira не подключена: ${jira.message}` : "Подключение к Jira…"}
              className="pb-2">
              <span className={`block w-2.5 h-2.5 rounded-full ${jira.state === "ok" ? "bg-emerald-500" : jira.state === "error" ? "bg-red-500" : "bg-amber-400 animate-pulse"}`} />
            </span>
          </aside>
        ) : (
          /* ── Развёрнутая колонка ── */
          <aside className="w-72 flex-shrink-0 flex flex-col gap-3 overflow-y-auto scrollbar-thin pr-0.5 animate-fade-in">
            <div className="bg-bg-card border border-border-main rounded-xl p-2 flex flex-col gap-0.5">
              <div className="flex items-center justify-between pl-2 pr-0.5">
                <p className="text-[10px] font-semibold uppercase tracking-wide text-text-muted py-1">Списки</p>
                <button type="button" onClick={() => toggleAside(true)} aria-label="Свернуть колонку" title="Свернуть колонку  ["
                  className="p-1 rounded-md text-text-muted hover:text-primary hover:bg-bg-subtle">
                  <PanelLeftClose className="w-4 h-4" />
                </button>
              </div>
              <ListsNav
                items={liveLists(state).map(navItem)}
                activeId={activeId} askDeleteId={askDeleteList} onArchive={archiveList}
                onOpen={openList} onAskDelete={setAskDeleteList} onCancelDelete={() => setAskDeleteList(null)}
                onConfirmDelete={id => {
                  update(s => ({ ...s, lists: s.lists.filter(x => x.id !== id) }));
                  if (id === activeId) openList(startList({ lists: state.lists.filter(x => x.id !== id) }, null) ?? "");
                  setAskDeleteList(null);
                }}
                onDropIssues={moveToList} onEdit={setEditList}
                onRename={(id, name) => update(s => ({ ...s, lists: s.lists.map(x => (x.id === id ? { ...x, name } : x)) }))}
                onMove={(id, target, place) => update(s => {
                  const byId = new Map(s.lists.map(x => [x.id, x]));
                  const ids = moveItem(s.lists.map(x => x.id), id, target, place);
                  return { ...s, lists: ids.map(x => byId.get(x)!) };
                })} />
              {newList === null ? (
                <div className="relative flex items-center">
                  <button type="button" onClick={() => setNewList("")}
                    className="flex-1 flex items-center gap-2 px-2.5 py-2 rounded-lg text-sm text-text-muted hover:text-primary">
                    <Plus className="w-4 h-4" /> Новый список
                  </button>
                </div>
              ) : (
                <div className="mx-1 flex flex-col gap-1.5 py-1">
                  <input autoFocus value={newList} onChange={e => setNewList(e.target.value)}
                    onKeyDown={e => { if (e.key === "Enter") createList(); if (e.key === "Escape") { setNewList(null); setNewTpl(""); } }}
                    placeholder="Название, Enter" aria-label="Название нового списка"
                    className="text-sm border border-primary/40 rounded-lg px-2.5 py-1.5 bg-[var(--color-input-bg)] text-text-main focus:outline-none focus:ring-2 focus:ring-primary/30" />
                  {state.templates.length > 0 && (
                    <select value={newTpl} onChange={e => setNewTpl(e.target.value)} aria-label="Шаблон нового списка"
                      className="text-sm border border-border-main rounded-lg px-2.5 py-1.5 bg-[var(--color-input-bg)] text-text-main">
                      <option value="">Без шаблона — пустой список</option>
                      {state.templates.map(t => <option key={t.id} value={t.id}>Шаблон: {t.name}</option>)}
                    </select>
                  )}
                  <div className="flex gap-1.5">
                    <button type="button" onClick={createList} disabled={!newList.trim()}
                      className="px-2.5 py-1 rounded-md bg-primary text-white text-xs font-semibold disabled:opacity-40">Создать</button>
                    {/* Список (или сразу несколько — по датам) из Excel; такие списки уже есть — обновятся. */}
                    <button type="button" onClick={() => { setExcelName(newList.trim()); setNewList(null); setNewTpl(""); setModal("excel"); }}
                      title="Создать списки из Excel: каждая дата — свой список, команда — папки; существующие списки обновятся"
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-border-main text-xs text-text-main hover:bg-bg-subtle">
                      <FileSpreadsheet className="w-3.5 h-3.5" /> Из Excel</button>
                    <button type="button" onClick={() => { setNewList(null); setNewTpl(""); }}
                      className="px-2.5 py-1 rounded-md border border-border-main text-xs text-text-muted">Отмена</button>
                  </div>
                </div>
              )}
              <ArchivedLists items={state.lists.filter(l => l.archivedAt).map(navItem)} activeId={activeId} onOpen={openList} onRestore={restoreList}
                onDelete={id => {
                  update(s => ({ ...s, lists: s.lists.filter(x => x.id !== id) }));
                  if (id === activeId) openList(startList({ lists: state.lists.filter(x => x.id !== id) }, null) ?? "");
                }} />
              {state.templates.length > 0 && (
                <div className="border-t border-border-main mt-1 pt-1.5 px-2">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-text-muted mb-1">Шаблоны</p>
                  <div className="flex flex-col gap-0.5">
                    {state.templates.map(t => (
                      <span key={t.id} className="group/tp flex items-center gap-1.5 text-xs text-text-main py-0.5"
                        title={`${t.views?.length ? `Представлений: ${t.views.length} (${t.views.map(v => v.name).join(", ")})` : `Колонок: ${t.columns.length}`} · своих полей: ${t.ownFields.length} · папок: ${t.folderList.length}`}>
                        <LayoutTemplate className="w-3.5 h-3.5 text-text-muted flex-shrink-0" />
                        <span className="truncate flex-1">{t.name}</span>
                        <button type="button" onClick={() => update(s => ({ ...s, templates: s.templates.filter(x => x.id !== t.id) }))}
                          aria-label={`Удалить шаблон ${t.name}`} title="Удалить шаблон (списки, созданные по нему, не изменятся)"
                          className="hidden group-hover/tp:inline-flex focus-visible:inline-flex p-0.5 rounded text-text-muted hover:text-red-500">
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Команда: свёрнута по умолчанию — кружки людей; раскрыта — все люди справочника с направлениями */}
            <div className="bg-bg-card border border-border-main rounded-xl">
              <div className="flex items-center gap-2 px-3 py-2">
                <button type="button" onClick={toggleTeam} aria-expanded={teamOpen}
                  className="min-w-0 flex-1 flex items-center gap-2 text-left">
                  <ChevronDown className={`w-3.5 h-3.5 flex-shrink-0 text-text-muted transition-transform ${teamOpen ? "" : "-rotate-90"}`} />
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-text-muted">Команда</span>
                  {!teamOpen && (
                    <span className="flex min-w-0 -space-x-1.5 overflow-hidden">
                      {state.participants.slice(0, 7).map(p => (
                        <span key={p.id} className="w-5 h-5 flex-shrink-0 rounded-full ring-2 ring-[var(--color-bg-card)] flex items-center justify-center text-white text-[8px] font-bold"
                          style={{ backgroundColor: p.color }}>{initials(p.name)}</span>
                      ))}
                      {state.participants.length > 7 && <span className="pl-2.5 text-[10px] text-text-muted">+{state.participants.length - 7}</span>}
                    </span>
                  )}
                  <span className="ml-auto text-[11px] text-text-muted">{state.participants.length || ""}</span>
                </button>
                <button type="button" onClick={() => setModal("participants")} title="Справочник людей: команда по направлениям"
                  className="text-xs text-primary hover:underline">Справочник</button>
              </div>
              {peopleErr && <p className="px-3 pb-2 text-[11px] text-red-600 dark:text-red-400">{peopleErr}</p>}
              {teamOpen && (
                <ul className="px-2 pb-2 space-y-0.5 animate-fade-in">
                  {state.participants.length === 0 && <li className="px-1 text-xs text-text-muted">Пока никого — добавьте людей в «Справочник».</li>}
                  {state.participants.map(p => (
                    <li key={p.id} className="flex items-center gap-2 rounded-md px-1 py-1 hover:bg-bg-subtle"
                      title={`${p.name}${p.role ? ` · ${p.role}` : ""} · задач: ${usage[p.id] ?? 0}`}>
                      <span className="w-6 h-6 flex-shrink-0 rounded-full flex items-center justify-center text-white text-[9px] font-bold"
                        style={{ backgroundColor: p.color }}>{initials(p.name)}</span>
                      <span className="min-w-0 flex-1 truncate text-xs text-text-main">{p.name}</span>
                      <span className="flex-shrink-0 truncate text-[10px] text-text-muted max-w-[7rem]">
                        {DIRECTIONS.filter(d => inDirection(p, d.id)).map(d => d.label).join(", ")}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {list && (
              <LoadPanel list={list} participants={state.participants} settings={state.loadSettings}
                skip={key => loadSkip(list, byKey.get(key), stageOf)}
                onRange={load => updateList(l => ({ ...l, load }))}
                onDetails={() => setModal("loadDetails")} />
            )}

            {/* Пересечения по микросервисам: сколько микросервисов указано у нескольких задач списка → окно с деталями */}
            {list && list.keys.some(k => state.msLinks[k]?.length) && (
              <button type="button" onClick={() => setModal("msOverlaps")}
                title="Микросервисы, которые трогают несколько задач списка: какие фичи и в каком они статусе"
                className="bg-bg-card border border-border-main rounded-xl px-3 py-2.5 text-left hover:border-primary/40">
                <span className="block text-[10px] font-semibold uppercase tracking-wide text-text-muted">Пересечения по микросервисам</span>
                <span className="flex items-baseline gap-2">
                  <b className={`text-2xl tabular-nums ${overlaps.length ? "text-amber-600 dark:text-amber-400" : "text-text-main"}`}>{overlaps.length}</b>
                  <span className="text-xs text-text-muted">{overlaps.length ? `задач в них: ${new Set(overlaps.flatMap(o => o.keys)).size} · подробно →` : "каждый микросервис — у одной задачи"}</span>
                </span>
              </button>
            )}

            <button type="button" onClick={() => setModal("stages")}
              className="flex items-center gap-2 bg-bg-card border border-border-main rounded-xl px-3 py-2.5 text-sm text-text-main hover:border-primary/40 text-left">
              <GitBranch className="w-4 h-4 text-text-muted" />
              <span className="flex-1">Статус (st)</span>
              <span className="text-[10px] text-text-muted">настроить</span>
            </button>

            <div className="mt-auto text-[11px] text-text-muted leading-relaxed px-1 pb-1 space-y-1">
              {jira.state === "ok" ? (
                <p className="flex items-center gap-1.5 min-w-0" title={jira.baseUrl}>
                  <span className="w-2 h-2 rounded-full bg-emerald-500 flex-shrink-0" />
                  <span className="truncate">Jira: {jira.baseUrl.replace(/^https?:\/\//, "")}</span>
                </p>
              ) : jira.state === "error" ? (
                <p className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-red-500 flex-shrink-0" /> Jira не подключена</p>
              ) : (
                <p>Подключение к Jira…</p>
              )}
              <p>Списки, свои поля и черновики хранятся в этом браузере, справочник людей — на сервере Shark.</p>
              <button type="button" onClick={() => setSettingsOpen(true)} className="hover:text-text-main underline-offset-2 hover:underline">
                Настройки Jira
              </button>
            </div>
          </aside>
        )}

        {/* ── Список ── */}
        <main className="flex-1 min-w-0 flex flex-col gap-3 overflow-hidden">
          {jira.state === "error" && (
            <div role="alert" className="flex items-center gap-3 px-3 py-2 rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-sm">
              <AlertTriangle className="w-4 h-4 text-red-500 flex-shrink-0" />
              <span className="min-w-0 flex-1 text-text-main"><b>Jira не подключена.</b> {jira.message}</span>
              <button type="button" onClick={() => setSettingsOpen(true)}
                className="px-3 py-1.5 rounded-lg bg-primary text-white text-sm font-semibold whitespace-nowrap">Настроить Jira</button>
              <button type="button" onClick={() => connect(true)}
                className="px-3 py-1.5 rounded-lg border border-border-main text-sm text-text-main whitespace-nowrap">Повторить</button>
            </div>
          )}
          {loadErr && jira.state === "ok" && (
            <div role="alert" className="flex items-center gap-3 px-3 py-2 rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-sm">
              <AlertTriangle className="w-4 h-4 text-red-500 flex-shrink-0" />
              <span className="min-w-0 flex-1 text-text-main">Ошибка Jira: {loadErr}</span>
              <button type="button" onClick={refreshFromJira} className="px-3 py-1.5 rounded-lg border border-border-main text-sm text-text-main whitespace-nowrap">Повторить</button>
              <button type="button" onClick={() => setLoadErr("")} aria-label="Скрыть" className="p-1 text-text-muted hover:text-text-main"><X className="w-4 h-4" /></button>
            </div>
          )}
          {jiraPeopleInfo && (
            <div role="status" className="flex items-center gap-3 px-3 py-2 rounded-lg border border-sky-200 dark:border-sky-900 bg-sky-50 dark:bg-sky-950/40 text-sm">
              <Info className="w-4 h-4 text-sky-600 dark:text-sky-400 flex-shrink-0" />
              <span className="min-w-0 flex-1 text-text-main">{jiraPeopleInfo}</span>
              {jira.state === "ok" && (
                <button type="button" onClick={pushAllPeople} title="Отправить в Jira текущих людей всех задач списка — у кого есть «Имя в Jira»"
                  className="px-2.5 py-1 rounded-md border border-border-main text-xs text-text-main hover:bg-bg-subtle whitespace-nowrap">Записать людей списка в Jira</button>
              )}
              <button type="button" onClick={() => setJiraPeopleInfo("")} aria-label="Скрыть" className="p-1 text-text-muted hover:text-text-main"><X className="w-4 h-4" /></button>
            </div>
          )}
          {jiraPeopleErr && jira.state === "ok" && (
            <div role="alert" className="flex items-center gap-3 px-3 py-2 rounded-lg border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 text-sm">
              <AlertTriangle className="w-4 h-4 text-red-500 flex-shrink-0" />
              <span className="min-w-0 flex-1 text-text-main">Jira не приняла людей (в Shark они сохранены): {jiraPeopleErr}</span>
              <button type="button" onClick={() => setJiraPeopleErr("")} aria-label="Скрыть" className="p-1 text-text-muted hover:text-text-main"><X className="w-4 h-4" /></button>
            </div>
          )}
          {!list || !ctx ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center gap-3 text-text-muted">
              <LayoutList className="w-8 h-8" />
              <p className="text-sm">Создайте первый список — например, «Дефекты релиза» или «Ретест на этой неделе».</p>
              <button type="button" onClick={() => { toggleAside(false); setNewList(""); }}
                className="px-4 py-2 rounded-lg bg-primary text-white text-sm font-semibold">Новый список</button>
            </div>
          ) : (
            <>
              {/* Шапка в две строки. Верх: представления и название слева; масштаб графика и «Список / График» — справа.
                  Низ: поиск растягивается на всю свободную ширину; колонки и группировка — значками, действия — справа. */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-3 min-w-0">
                  <ViewSwitcher views={listViews(list)} active={list.activeView ?? listViews(list)[0].id}
                    onSwitch={id => updateList(l => switchView(l, id))}
                    onAdd={() => updateList(l => addView(l, `Представление ${listViews(l).length + 1}`))}
                    onRename={(id, name) => updateList(l => renameView(l, id, name))}
                    onDelete={id => updateList(l => deleteView(l, id))} />
                  <div className="flex-1 min-w-0" title={list.name}>
                    <p className="text-sm font-semibold text-text-main truncate">
                      {list.name}
                      {list.archivedAt && <span className="ml-2 rounded bg-bg-subtle px-1.5 py-0.5 text-[10px] font-medium text-text-muted">в архиве</span>}
                    </p>
                    <p className="text-[11px] text-text-muted truncate">{issueLevel === "story"
                      ? `строк: ${filteredBlocks.reduce((sum, block) => sum + block.rows.length, 0)} · блоков: ${listIssues.length}`
                      : `задач: ${list.keys.length}`}
                      {foreign > 0 && <span title="Поля этих задач берутся из их проектов"> · из других проектов: {foreign}</span>}
                      {pending > 0 && busy > 0 && <> · загружаю из Jira: {pending}</>}
                      {refreshedAt > 0 && (
                        <span title="Задачи берутся из кэша сессии и обновляются из Jira фоном раз в 30 минут">
                          {" "}· данные Jira: {new Date(refreshedAt).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}
                        </span>
                      )}
                      {q && <> · найдено: {filteredBlocks.reduce((sum, block) => sum + block.rows.length, 0)}</>}
                      {sort && (
                        <> · сортировка: {colLabel(sort.col, list)} {sort.dir === 1 ? "↑" : "↓"}{" "}
                          <button type="button" onClick={() => setSort(null)} className="text-primary hover:underline"
                            title={issueLevel === "story" ? "Вернуть исходный порядок блоков эпиков" : "Вернуть ручной порядок — тогда строки можно перетаскивать"}>сбросить</button></>
                      )}</p>
                  </div>
                  {view === "chart" && (
                    <div className="flex items-center gap-1.5 flex-shrink-0">
                      <div role="group" aria-label="Масштаб графика" className="flex rounded-lg border border-border-main p-0.5">
                        {TL_ZOOMS.map(z => (
                          <button key={z.id} type="button" onClick={() => pickZoom(z.w)} aria-pressed={tlZoom === z.w}
                            className={`px-2.5 py-1 text-xs rounded-md transition-colors ${tlZoom === z.w ? "bg-primary/10 text-primary font-semibold" : "text-text-muted hover:text-text-main"}`}>{z.label}</button>
                        ))}
                      </div>
                      <button type="button" onClick={() => { histAsked.current.clear(); historyCache.items = {}; setHist({}); }} disabled={histBusy || jira.state !== "ok"}
                        title="Перечитать историю статусов из Jira" aria-label="Перечитать историю статусов из Jira"
                        className="p-1.5 rounded-md text-text-muted hover:text-text-main hover:bg-bg-subtle disabled:opacity-40">
                        <RefreshIcon busy={histBusy} className="h-3.5 w-3.5" /></button>
                    </div>
                  )}
                  <div role="group" aria-label="Уровень задач" className="flex flex-shrink-0 rounded-lg border border-border-main p-0.5">
                    {(["epic", "story"] as const).map(level => (
                      <button key={level} type="button" aria-label={level === "epic" ? "Режим EPIC" : "Режим STORY"}
                        aria-pressed={issueLevel === level}
                        title={level === "epic"
                          ? "EPIC — задачи списка как есть"
                          : "STORY — стори вместо эпиков. Свои ключ, тип, тема и статус (st); остальные поля общие. Сортировка переставляет эпики целиком"}
                        onClick={() => {
                          if (issueLevel === level) return;
                          setIssueLevel(level);
                          setColFilters({});
                          const owners = new Set((level === "story" ? storyBlocks(baseIssues, byEpic).map(block => block.issue) : baseIssues)
                            .map(issue => issue.key));
                          setSelected(previous => new Set([...previous].filter(key => owners.has(key))));
                          try { localStorage.setItem(ISSUE_LEVEL_KEY, level); } catch { /* выбор останется до закрытия */ }
                        }}
                        className={`rounded-md p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40
                          ${issueLevel === level ? "bg-primary/10 text-primary" : "text-text-muted hover:text-text-main"}`}>
                        <span className="pointer-events-none flex" aria-hidden>
                          <IssueTypeIcon type={level === "epic" ? "Epic" : "Story"} />
                        </span>
                      </button>
                    ))}
                  </div>
                  <div role="group" aria-label="Вид списка" className="flex flex-shrink-0 rounded-lg border border-border-main p-0.5">
                    <button type="button" onClick={() => pickView("list")} aria-pressed={view === "list"} aria-label="Список" title="Список"
                      className={`p-1.5 rounded-md transition-colors ${view === "list" ? "bg-primary/10 text-primary" : "text-text-muted hover:text-text-main"}`}>
                      <ListIcon className="h-4 w-4" /></button>
                    <button type="button" onClick={() => pickView("chart")} aria-pressed={view === "chart"} aria-label="График" title="График"
                      className={`p-1.5 rounded-md transition-colors ${view === "chart" ? "bg-primary/10 text-primary" : "text-text-muted hover:text-text-main"}`}>
                      <CalendarRange className="h-4 w-4" /></button>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {/* Поиск — растягивается по ширине окна */}
                  <label className="flex flex-1 min-w-[12rem] items-center gap-1.5 rounded-lg border border-border-main bg-[var(--color-input-bg)] px-2.5 py-1.5 focus-within:ring-2 focus-within:ring-primary/30">
                    <Search className="w-3.5 h-3.5 text-text-muted flex-shrink-0" />
                    <input value={filter} onChange={e => setFilter(e.target.value)} placeholder="Найти в списке" aria-label="Найти в списке"
                      className="flex-1 min-w-0 bg-transparent text-sm text-text-main focus:outline-none" />
                    {filter && <button type="button" onClick={() => setFilter("")} aria-label="Очистить"><X className="w-3.5 h-3.5 text-text-muted" /></button>}
                  </label>
                  <div className="flex items-center gap-2 flex-shrink-0 ml-auto">
                    {activeFilters.length > 0 && (
                      <button type="button" onClick={() => setColFilters({})} title={`Фильтр по колонкам: ${activeFilters.map(([c]) => colLabel(c, list)).join(", ")} — сбросить`}
                        className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-primary hover:bg-bg-subtle whitespace-nowrap">
                        <ListFilter className="w-3.5 h-3.5" /> фильтры: {activeFilters.length} ×</button>
                    )}
                    {/* Колонки и группировка — рядом с действиями над задачами */}
                    <FieldPicker iconOnly label="Колонки" icon={<Columns3 className="w-4 h-4" />} align="right" options={fieldOptions} selected={list.columns}
                      collapsed={jiraGroup} onChange={columns => updateList(l => ({ ...l, columns }))}
                      footer={
                        <button type="button" onClick={() => setModal({ own: null })}
                          className="w-full flex items-center gap-2 px-2 py-1.5 rounded-md text-sm text-primary hover:bg-primary/5">
                          <FilePlus2 className="w-4 h-4" /> Создать своё поле…
                        </button>
                      } />
                    <FieldPicker iconOnly label="Группировка" icon={<Layers className="w-4 h-4" />} align="right" options={groupOptions} selected={list.groupBy}
                      max={3} ordered collapsed={jiraGroup} onChange={groupBy => updateList(l => ({ ...l, groupBy }))} />
                    {STRUCTURE_ENABLED && (
                      <button type="button" onClick={() => setModal("import")} disabled={jira.state !== "ok"} title="Импорт структуры: все задачи с папками"
                        className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border-main text-sm text-text-main hover:bg-bg-subtle whitespace-nowrap disabled:opacity-40">
                        <FolderTree className="w-4 h-4" /> Структура
                      </button>
                    )}
                    <button type="button" onClick={() => setModal("add")} disabled={jira.state !== "ok"}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border-main text-sm text-text-main hover:bg-bg-subtle whitespace-nowrap disabled:opacity-40">
                      <Plus className="w-4 h-4" /> Добавить задачи
                    </button>
                    <button type="button" onClick={openCreate}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-primary text-white text-sm font-semibold hover:opacity-90 whitespace-nowrap">
                      <FilePlus2 className="w-4 h-4" /> Создать задачу
                    </button>
                  </div>
                </div>
              </div>

              {notFound.length > 0 && (
                <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-xs text-amber-800 dark:text-amber-200">
                  <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                  <span className="min-w-0 flex-1 truncate" title={notFound.join(", ")}>
                    Не найдены в Jira (удалены, перенесены или нет прав): {notFound.join(", ")}
                  </span>
                  <button type="button" onClick={() => updateList(l => ({ ...l, keys: l.keys.filter(k => !notFound.includes(k)) }))}
                    className="px-2 py-1 rounded-md border border-amber-400 dark:border-amber-700 font-semibold whitespace-nowrap">Убрать из списка</button>
                </div>
              )}

              {selecting && (
                <div className="flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-lg bg-primary/10 border border-primary/30 animate-fade-in [&_button]:whitespace-nowrap">
                  <ListChecks className="w-4 h-4 text-primary" />
                  <span className="text-sm text-text-main">
                    {selected.size ? <>Выбрано: <b>{selected.size}</b></> : "Отметьте задачи чекбоксами"}
                  </span>
                  <span className="ml-2"><IssueActions issues={selectedIssues} onDone={afterTransitions} storiesOf={k => byEpic.get(k) ?? []}
                    onStatusClosed={moved => { if (moved) setSelected(new Set()); }} /></span>
                  <button type="button" onClick={() => setModal("reqs")} disabled={!selected.size}
                    className="px-3 py-1.5 rounded-lg border border-border-main text-sm text-text-main hover:bg-bg-subtle disabled:opacity-40">Требования…</button>
                  <button type="button" onClick={() => setModal("ms")} disabled={!selected.size}
                    title="Добавить, заменить или снять микросервисы у выбранных задач"
                    className="px-3 py-1.5 rounded-lg border border-border-main text-sm text-text-main hover:bg-bg-subtle disabled:opacity-40">Микросервисы…</button>
                  <select value="" disabled={!selected.size} aria-label="Нагрузка для выбранных"
                    onChange={e => { if (e.target.value) { setNoLoad([...selected], e.target.value === "skip"); setSelected(new Set()); } }}
                    className="px-2 py-1.5 rounded-lg border border-border-main text-sm text-text-main bg-[var(--color-input-bg)] disabled:opacity-40">
                    <option value="">Нагрузка…</option>
                    <option value="skip">Не учитывать</option>
                    <option value="count">Учитывать</option>
                  </select>
                  {!!list.folderList?.length && (
                    <select value="" onChange={e => e.target.value && moveSelectedToFolder(e.target.value === "__none__" ? null : e.target.value)}
                      aria-label="Переложить выбранные в папку" disabled={!selected.size}
                      className="px-2 py-1.5 rounded-lg border border-border-main text-sm text-text-main bg-[var(--color-input-bg)] disabled:opacity-40">
                      <option value="">В папку…</option>
                      {list.folderList.map(f => <option key={f} value={f}>{f}</option>)}
                      <option value="__none__">{NO_FOLDER}</option>
                    </select>
                  )}
                  {liveLists(state).some(l => l.id !== activeId) && (
                    <select value="" onChange={e => e.target.value && moveToList(e.target.value, [...selected])}
                      aria-label="Перенести выбранные в другой список" disabled={!selected.size}
                      title="Перенести в другой список — с участником, трудозатратами и своими полями, которые есть и там. Или перетащите строки на список слева"
                      className="px-2 py-1.5 rounded-lg border border-border-main text-sm text-text-main bg-[var(--color-input-bg)] disabled:opacity-40">
                      <option value="">В список…</option>
                      {liveLists(state).filter(l => l.id !== activeId).map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
                    </select>
                  )}
                  {/* Удаление из списка — справа, отдельно от массовых действий и красным: его легко перепутать */}
                  <button type="button" onClick={() => {
                    updateList(l => ({ ...l, keys: l.keys.filter(k => !selected.has(k)), marks: [...selected].reduce((m, k) => withoutMark(m, k), l.marks) }));
                    setSelected(new Set());
                  }}
                    disabled={!selected.size}
                    className="ml-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-red-600 text-white text-sm font-semibold hover:bg-red-700 disabled:opacity-40">
                    <Trash2 className="w-4 h-4" /> Убрать из списка{selected.size ? ` (${selected.size})` : ""}</button>
                  <button type="button" onClick={stopSelecting}
                    className="px-3 py-1.5 rounded-lg border border-border-main text-sm text-text-muted hover:text-text-main">Отмена</button>
                </div>
              )}

              <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
                {list.keys.length === 0 ? (
                  <div className="flex-1 flex flex-col items-center justify-center gap-3 border-2 border-dashed border-border-main rounded-xl text-text-muted">
                    <p className="text-sm">Список пуст. Добавьте задачи проекта {list.project} из Jira или создайте задачу.</p>
                    <div className="flex gap-2">
                      <button type="button" onClick={() => setModal("add")} disabled={jira.state !== "ok"}
                        className="px-4 py-2 rounded-lg bg-primary text-white text-sm font-semibold disabled:opacity-40">Добавить задачи</button>
                      {STRUCTURE_ENABLED && (
                        <button type="button" onClick={() => setModal("import")} disabled={jira.state !== "ok"}
                          className="px-4 py-2 rounded-lg border border-border-main text-sm text-text-main disabled:opacity-40">Импорт структуры</button>
                      )}
                    </div>
                  </div>
                ) : searched.length === 0 && !q ? (
                  <p className="text-sm text-text-muted p-4">
                    {busy > 0 ? "Загружаю задачи из Jira…" : jira.state === "ok" ? "Задачи списка не загрузились — нажмите «Обновить из Jira»." : "Задачи списка хранятся в Jira — подключите её, чтобы их увидеть."}
                  </p>
                ) : searched.length === 0 ? (
                  <p className="text-sm text-text-muted p-4">По «{filter}» в списке ничего нет.</p>
                ) : view === "chart" ? (
                  <JiraTimeline sections={folderSections(list, listIssues).map(section => ({ ...section,
                    issues: sortIssues(section.issues, sort, ctx).flatMap(issue => storyRows?.get(issue.key) ?? [issue]),
                  }))} timelines={timelines} stageOf={stageOf} teamOf={issue => teamOf(displayOwners.get(issue.key) ?? issue)}
                    dayW={tlZoom} onDayW={pickZoom} onOpenIssue={openIssueWin} onStageManual={setStageManual}
                    onPlanSaved={key => { histAsked.current.delete(key); delete historyCache.items[key]; setHist({ ...historyCache.items }); }}
                    loading={histBusy} error={histErr} toolbar={chartToolbar} />
                ) : (
                  table
                )}
              </div>

              {/* Отчёты по отмеченным задачам — только в режиме выбора (карандаш) */}
              {selecting && (
                <div className="flex items-center gap-4 flex-wrap text-sm -mt-1">
                  <ChatCopyControls cfg={chat} onCopy={copyChatReport} disabled={!selected.size || !!reportBusy}
                    count={selected.size ? String(selected.size) : ""}
                    title="Статус (st), номер и название; под задачей — «Поля в чат» и её неустранённые дефекты" />
                  <button type="button" onClick={copyChecklist} disabled={!selected.size || !!reportBusy}
                    title="Код и наименование фичи, проверки по требованиям (если привязаны и выбрана модель) и «Результат проверок:»"
                    className="flex items-center gap-1.5 text-text-muted hover:text-primary disabled:opacity-40 disabled:hover:text-text-muted">
                    <ClipboardCheck className="w-4 h-4" /> Чек-лист
                  </button>
                  {view === "list" && <button type="button" onClick={exportExcel} disabled={!selected.size || !!reportBusy || excelBusy}
                    title="Отмеченные задачи во всех представлениях и отдельные листы с дефектами"
                    className="flex items-center gap-1.5 text-text-muted hover:text-primary disabled:opacity-40 disabled:hover:text-text-muted">
                    {excelBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSpreadsheet className="w-4 h-4" />} Выгрузить в Excel
                  </button>}
                  {reportBusy && (
                    <span className="flex items-center gap-2 text-xs text-text-muted" role="status">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" /> Проверки по требованиям: {reportBusy.done} из {reportBusy.total}
                      <button type="button" onClick={() => { cancelReport.current = true; }} className="underline hover:text-text-main">прервать</button>
                    </span>
                  )}
                  {pendingCopy !== null && (
                    <button type="button" onClick={() => void deliver(pendingCopy, "Скопировано.")}
                      className="px-2.5 py-1 rounded-md bg-primary text-white text-xs font-semibold">Скопировать</button>
                  )}
                  {reportNote && !reportBusy && <span className="text-xs text-text-muted" role="status">{reportNote}</span>}
                  {!selected.size && <span className="text-xs text-text-muted">Отметьте задачи — отчёт соберётся по ним.</span>}
                </div>
              )}
            </>
          )}
        </main>
      </div>

      {linkFor && list && (() => {
        const t = linkFor.issue;
        const epic = categoryOf(t) === "epic";
        const linked = linkFor.kind === "stories" ? (byEpic.get(t.key) ?? []) : (defectsOf(t) ?? []);
        return (
          <AddIssuesModal open project={projectKeyOfIssue(t.key)} onClose={() => setLinkFor(null)}
            inList={new Set([t.key, ...linked.map(i => i.key)])} already="уже привязаны"
            title={`${linkFor.kind === "stories" ? "Добавить стори к" : "Добавить дефекты к"} ${t.key}`}
            saveLabel={epic ? "Проставить Epic Link" : "Связать"}
            intro={epic
              ? `Выбранным задачам в Jira проставится Epic Link → ${t.key}. Прежний эпик у них заменится.`
              : `Выбранные задачи свяжутся с ${t.key} в Jira связью «Relates».`}
            onAdd={issues => { void linkTo(t, linkFor.kind, issues); }} />
        );
      })()}
      {modal === "add" && list && (
        <AddIssuesModal open project={list.project} onClose={() => setModal(null)} inList={new Set(list.keys)}
          onAdd={(issues, sources: PickedSource[], extra) => {
            mergeIssues([...extra, ...issues]);
            markFresh();
            const now = nowStamp();
            updateList(l => sources.reduce(
              (acc, src) => upsertSource(acc, { ...src, id: newId("src"), checkedAt: now }),
              { ...l, keys: [...l.keys, ...issues.map(i => i.key).filter(k => !l.keys.includes(k))] } as TaskList,
            ));
          }} />
      )}
      {modal && typeof modal === "object" && "stageFor" in modal && (
        <StageModal open issue={modal.stageFor} stories={byEpic.get(modal.stageFor.key) ?? []} stageOf={stageOf} defectsOf={defectsOf} chat={chat}
          ownStageOf={i => ownStageInfo(stageOf(i), defectIdx.get(i.key))} onTransitions={afterTransitions} onClose={() => setModal(null)}
          onAdd={modal.stageFor.local ? undefined : () => setLinkFor({ issue: modal.stageFor, kind: "stories" })} />
      )}
      {modal === "excel" && state && <ExcelImportModal list={null} initialName={excelName} lists={liveLists(state).map(l => ({ id: l.id, name: l.name }))} participants={state.participants} onImport={importExcel} onClose={() => setModal(null)}
        stages={[...stageOrder(state.customStages), "excluded"].map(id => ({ id, label: STAGE_LABEL[id] ?? state.customStages.find(c => c.id === id)?.label ?? id }))} />}
      {STRUCTURE_ENABLED && modal === "import" && list && (
        <ImportStructureModal open listName={list.name} onImport={importStructure} onClose={() => setModal(null)} />
      )}
      {modal === "participants" && (
        <ParticipantsModal open participants={state.participants} usage={usage} onClose={() => setModal(null)}
          jiraOk={jira.state === "ok"} jiraFields={jiraFields} onPushAll={() => { setModal(null); pushAllPeople(); }}
          onJiraFields={f => {
            const prev = jiraFields;
            setJiraFields(f);
            saveJiraPeopleFields(f).then(() => setPeopleErr(""), e => {
              setJiraFields(prev);
              setPeopleErr(`Поля Jira направлений не сохранились: ${(e as Error).message}`);
            });
          }}
          onChange={participants => update(s => {
            const ids = new Set(participants.map(p => p.id));
            // Удалённого участника снимаем со всех задач во всех списках.
            const lists = s.lists.map(l => ({ ...l, assignees: Object.fromEntries(Object.entries(l.assignees).filter(([, p]) => ids.has(p))) }));
            return { ...s, participants, lists };
          })} />
      )}
      {modal === "msOverlaps" && (
        <MsOverlapModal open overlaps={overlaps} issueOf={k => byKey.get(k)} stageOf={stageOf} info={msCatalog.info} onClose={() => setModal(null)} />
      )}
      {modal === "ms" && (
        <MsAssignModal open count={selected.size} catalog={msCatalog.ms} info={msCatalog.info} onCreate={createMs}
          onClose={() => setModal(null)} onApply={(names, mode) => setMs([...selected], names, mode)} />
      )}
      {modal === "reqs" && (
        <ReqAssignModal open count={selected.size} options={reqOptions} onClose={() => setModal(null)}
          onApply={(ids, mode) => setReqs([...selected], ids, mode)} />
      )}
      {modal === "stages" && (
        <StageMappingModal open project={list?.project ?? "SBER911"} projects={state.lists.map(l => l.project)}
          mapping={state.mapping} styles={state.stageStyles} custom={state.customStages} onClose={() => setModal(null)}
          onSave={(mapping, stageStyles, customStages) => update(s => ({ ...s, mapping, stageStyles, customStages }))} />
      )}
      {modal === "loadDetails" && list && (
        <LoadDetailsModal list={list} people={state.participants} settings={state.loadSettings} issueOf={key => byKey.get(key)}
          skip={key => loadSkip(list, byKey.get(key), stageOf)} onClose={() => setModal(null)}
          onRange={load => updateList(l => ({ ...l, load }))}
          onWidget={loadDirs => updateList(l => ({ ...l, loadDirs }))}
          onSettings={() => setLoadSettingsOpen(true)} />
      )}
      {loadSettingsOpen && (
        <LoadSettingsModal open settings={state.loadSettings} participants={state.participants} onClose={() => setLoadSettingsOpen(false)}
          onSave={loadSettings => update(s => ({ ...s, loadSettings }))}
          list={list ? {
            name: list.name, weekends: !!list.loadWeekends, auto: list.loadAuto !== false,
            onWeekends: on => updateList(l => ({ ...l, loadWeekends: on || undefined })),
            onAuto: on => updateList(l => ({ ...l, loadAuto: on ? undefined : false })),
            dirs: list.loadDirs?.length ? list.loadDirs : [TESTING],
            onDirs: loadDirs => updateList(l => ({ ...l, loadDirs })),
          } : undefined} />
      )}
      {issueWins.map(w => (
        <IssueModal key={w.key} open issue={w} onClose={() => setIssueWins(list => list.filter(x => x.key !== w.key))}
          onPlanSaved={key => { histAsked.current.delete(key); delete historyCache.items[key]; setHist({ ...historyCache.items }); }} />
      ))}
      {modal && typeof modal === "object" && "defectsFor" in modal && (
        <DefectsModal open issue={modal.defectsFor} defects={defectsOf(modal.defectsFor) ?? []} stageOf={stageOf} chat={chat}
          onCreate={modal.defectsFor.local ? undefined : () => openDefect(modal.defectsFor)} onTransitions={afterTransitions} onClose={() => setModal(null)}
          onAdd={modal.defectsFor.local ? undefined : () => setLinkFor({ issue: modal.defectsFor, kind: "defects" })} />
      )}
      {modal && typeof modal === "object" && "own" in modal && (
        <OwnFieldModal open initial={modal.own} typeLocked={!!modal.own && ownUsed(modal.own.id)} onClose={() => setModal(null)}
          sources={fieldOptions}
          valuesOf={ref => {
            if (!ctx || !list) return [];
            const all = list.keys.map(k => byKey.get(k)).filter((i): i is Issue => !!i).flatMap(i => colValues(ref, i, ctx));
            return Array.from(new Set(all.map(String))).sort((a, b) => a.localeCompare(b, "ru"));
          }}
          onSave={saveOwn} onDelete={modal.own ? () => deleteOwn(modal.own!.id) : undefined} />
      )}
      {editList && (() => {
        const el = state.lists.find(l => l.id === editList);
        if (!el) return null;
        const upd = (fn: (l: TaskList) => TaskList) => update(s => ({ ...s, lists: s.lists.map(l => (l.id === el.id ? fn(l) : l)) }));
        return (
          <ListEditModal list={el} templateNames={state.templates.map(t => t.name)} onClose={() => setEditList(null)}
            templates={state.templates.map(t => ({ id: t.id, name: t.name }))}
            onApplyTemplate={id => { const t = state.templates.find(x => x.id === id); if (t) upd(l => applyTemplate(l, t)); }}
            onRename={name => upd(l => ({ ...l, name }))}
            onSaveTemplate={name => { const t = templateOf(el, name); update(s => ({ ...s, templates: [...s.templates.filter(x => x.name !== name), t] })); }}
            onAddFolder={name => upd(l => ({ ...l, folderList: Array.from(new Set([...(l.folderList ?? []), name])) }))}
            onRenameFolder={(name, next) => upd(l => ({
              ...l,
              folderList: Array.from(new Set((l.folderList ?? []).map(f => (f === name ? next : f)))),
              folders: Object.fromEntries(Object.entries(l.folders ?? {}).map(([k, f]) => [k, f === name ? next : f])),
            }))}
            onDeleteFolder={name => upd(l => ({
              ...l,
              folderList: (l.folderList ?? []).filter(f => f !== name),
              folders: Object.fromEntries(Object.entries(l.folders ?? {}).filter(([, f]) => f !== name)),
            }))}
            onOwn={f => { if (el.id !== activeId) openList(el.id); setEditList(null); setModal({ own: f }); }}
            onUntrack={id => upd(l => ({ ...l, sources: (l.sources ?? []).filter(x => x.id !== id) }))}
            onArchive={() => { archiveList(el.id); setEditList(null); }}
            onRestore={() => restoreList(el.id)}
            onDelete={() => {
              update(s => ({ ...s, lists: s.lists.filter(l => l.id !== el.id) }));
              if (el.id === activeId) openList(startList({ lists: state.lists.filter(l => l.id !== el.id) }, null) ?? "");
              setEditList(null);
            }} />
        );
      })()}
      <JiraSettingsModal open={settingsOpen} onClose={() => { setSettingsOpen(false); connect(true); }} />
    </Shell>
  );
}

/**
 * Нагрузка по списку. На виджете — только период и итог; всё остальное — в «Подробно»: все команды, а там же
 * «Настройки» (норма дня, резервы, выходные и какие команды показывать здесь; по умолчанию — тестирование).
 * Одна команда — люди с полосами «план / норма»; несколько — общий итог и «Развернуть» — люди по командам.
 */
function LoadPanel({ list, participants, settings, skip, onRange, onDetails }: {
  list: TaskList;
  participants: Participant[];
  settings: LoadSettings;
  skip: (key: string) => ReturnType<typeof loadSkip>;
  onRange: (r: { from: string; to: string }) => void;
  onDetails: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const range = list.load ?? defaultLoadRange();
  const dirs = DIRECTIONS.filter(d => (list.loadDirs?.length ? list.loadDirs : [TESTING]).includes(d.id));
  const loads = dirs.map(d => directionLoad(list, d, participants, range, skip, settings));
  const single = loads.length === 1;
  const planned = loads.reduce((n, d) => n + d.planned, 0);
  const capacity = loads.reduce((n, d) => n + d.capacity, 0);
  const over = planned > capacity;
  const pct = capacity ? Math.min(100, Math.round((planned / capacity) * 100)) : planned ? 100 : 0;
  // Резервы у всех — в общую строку нормы; личные — в подсказке и под строкой участника.
  const common = settings.reserves.filter(r => r.minutes > 0 && isCommonReserve(r));
  const commonMin = common.reduce((n, r) => n + r.minutes, 0);
  const { days, weekend } = calendarDays(range.from, range.to, !!list.loadWeekends);
  const dateCls = "min-w-0 flex-1 text-xs border border-border-main rounded-md px-1.5 py-1 bg-[var(--color-input-bg)] text-text-main " +
    "focus:outline-none focus:ring-2 focus:ring-primary/30";
  return (
    <div className="bg-bg-card border border-border-main rounded-xl p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 truncate text-[10px] font-semibold uppercase tracking-wide text-text-muted" title={dirs.map(d => d.label).join(", ")}>
          Нагрузка · {single ? dirs[0].label : `команд ${dirs.length}`}
        </p>
        <button type="button" onClick={onDetails} title="Все команды и настройки нагрузки"
          className="flex-shrink-0 text-xs text-primary hover:underline">Подробно</button>
      </div>
      <div className="flex items-center gap-1">
        <input type="date" value={range.from} max={range.to} onChange={e => e.target.value && onRange({ ...range, from: e.target.value })}
          aria-label="Нагрузка: с даты" className={dateCls} />
        <span className="text-xs text-text-muted">—</span>
        <input type="date" value={range.to} min={range.from} onChange={e => e.target.value && onRange({ ...range, to: e.target.value })}
          aria-label="Нагрузка: по дату" className={dateCls} />
      </div>
      <p className="text-[11px] text-text-muted" title="Праздники не учитываются. Норма дня, резервы и выходные — «Подробно» → «Настройки».">
        {weekend ? <>Дней: {days}, из них выходных {weekend}</> : <>Рабочих дней: {days}</>} · в день {fmtMinutes(settings.dayMinutes, "hm")}
        {commonMin > 0 && <> − {common.map(r => `${r.name} ${fmtMinutes(r.minutes, "hm")}`).join(", ")} = <b className="font-medium text-text-main">{fmtMinutes(Math.max(0, settings.dayMinutes - commonMin), "hm")}</b></>}
      </p>
      {single ? (
        loads[0].rows.length === 0 ? (
          <p className="text-xs text-text-muted">Добавьте людей команды в справочник и назначьте их на задачи — здесь появится их нагрузка.</p>
        ) : (
          <ul className="space-y-1.5">{loads[0].rows.map(r => <LoadRowView key={r.participant.id} r={r} bars />)}</ul>
        )
      ) : (
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <span className="flex-1 h-1.5 rounded-full bg-bg-subtle overflow-hidden" aria-hidden>
              <span className={`block h-full rounded-full ${over ? "bg-red-500" : "bg-primary/70"}`} style={{ width: `${pct}%` }} />
            </span>
            <span className={`text-xs tabular-nums whitespace-nowrap ${over ? "font-semibold text-red-600 dark:text-red-400" : "text-text-main"}`}
              title="План выбранных команд / их норма за период">
              {fmtMinutes(planned)} / {fmtMinutes(capacity)}
            </span>
          </div>
          <button type="button" onClick={() => setExpanded(e => !e)} aria-expanded={expanded}
            className="flex items-center gap-1 text-xs text-text-muted hover:text-text-main">
            <ChevronDown className={`w-3.5 h-3.5 transition-transform ${expanded ? "" : "-rotate-90"}`} />
            {expanded ? "Свернуть" : "Развернуть"} · людей {loads.reduce((n, d) => n + d.rows.length, 0)}
          </button>
          {expanded && loads.map(d => (
            <div key={d.id} className="space-y-1">
              <p className="flex items-center justify-between text-[11px] font-semibold text-text-muted">
                <span>{d.label}</span>
                <span className={`tabular-nums font-normal ${d.planned > d.capacity ? "text-red-600 dark:text-red-400" : ""}`}>{fmtMinutes(d.planned)} / {fmtMinutes(d.capacity)}</span>
              </p>
              {d.rows.length === 0 ? <p className="text-[11px] text-text-muted">нет людей</p>
                : <ul className="space-y-1.5">{d.rows.map(r => <LoadRowView key={r.participant.id} r={r} bars />)}</ul>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function RailButton({ label, onClick, badge, children }: { label: string; onClick: () => void; badge?: number; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} title={label}
      className="relative w-10 h-10 flex-shrink-0 rounded-xl border border-border-main bg-bg-card flex items-center justify-center text-text-muted hover:text-primary">
      {children}
      {badge !== undefined && (
        <span className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-primary text-white text-[9px] font-bold flex items-center justify-center">{badge}</span>
      )}
    </button>
  );
}

/** Название раздела — в шапке панели (вместе с «Обновить»), здесь его не повторяем. */
function Shell({ children }: { children: React.ReactNode }) {
  return <div className="h-full overflow-hidden">{children}</div>;
}
