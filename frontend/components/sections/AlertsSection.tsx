"use client";

import { useState, useRef, useEffect, useMemo } from "react";
import {
  Bell, Plus, Trash2, Pencil, Loader2, X,
  Code, GripVertical,
  BookOpen, Settings2, Play, Square, Timer,
  CircleCheck, CircleX, Wifi, WifiOff, RefreshCw,
  RotateCcw, Eye, EyeOff,
  FolderOpen, FolderClosed, FolderPlus, ChevronRight,
  Maximize2, Minimize2, Copy, Sparkles, GitBranch,
} from "lucide-react";
import { Select } from "@/components/ui";
import Modal from "@/components/ui/Modal";
import {
  saveAlertScript, saveAlertScriptBatch, deleteAlertScript, reorderAlertScripts,
  saveAlertFolder, deleteAlertFolder,
  kernelAllStatus, saveJob, getJobs, listTestDataConnections,
  type AlertScript, type AlertScriptDraft, type AlertFolder, type DynamicParam, type NotebookCell, type ScriptBranch,
  type ParamFieldType, type KernelInfo, type JobDef, type TestDataConnection,
} from "@/lib/api";
import { useAlertsScheduler, missingParams } from "@/contexts/AlertsSchedulerContext";
import KernelChat from "@/components/alerts/KernelChat";
import KernelAuditModal from "@/components/alerts/KernelAuditModal";
import { usePanelAudit, type PanelAudit } from "@/components/PanelAudit";
import { useAuth } from "@/contexts/AuthContext";
import AiScriptModal, { type AiTarget } from "@/components/alerts/AiScriptModal";
import SqlJobForm, { emptySqlJob, sqlJobDraft, type SqlJobDraft } from "@/components/alerts/SqlJobForm";
import SqlJobsPanel from "@/components/alerts/SqlJobsPanel";
import { validateSql } from "@/lib/sqlAssist";
import { notify } from "@/lib/notifications";
import { branchProblems, branchesOf, cloneParams, laneColor, newLaneId, runCells, runParams, stagesOf } from "@/lib/alertBranches";
import ScriptFlowEditor, { RouteStrip, normType, type LaneStageRef } from "@/components/alerts/ScriptFlowEditor";

const KERNEL_AUDIT: PanelAudit = { id: "alert-kernels", render: onClose => <KernelAuditModal onClose={onClose} /> };

// ── Styles ───────────────────────────────────────────────────────────────────

const INPUT_CLS =
  "w-full border border-border-main rounded-lg px-3 py-2 text-sm " +
  "bg-[var(--color-input-bg)] text-text-main placeholder:text-text-muted/60 " +
  "focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary/40 " +
  "transition-shadow duration-150";

const LABEL_CLS = "block text-xs font-semibold text-text-muted uppercase tracking-wide mb-1.5";

const FREQS = [
  { label: "10с",   secs: 10  },
  { label: "30с",   secs: 30  },
  { label: "1 мин", secs: 60  },
  { label: "5 мин", secs: 300 },
  { label: "10 мин",secs: 600 },
  { label: "30 мин",secs: 1800},
  { label: "1 ч",   secs: 3600},
];

const FIELD_TYPE_LABELS: Record<ParamFieldType, string> = {
  text:           "Свободный ввод",
  select:         "Выпадающий список",
  multiselect:    "Множественный выбор",
  dropdown:       "Список (один)",
  dropdown_multi: "Список (несколько)",
  datetime:       "Дата и время",
  json:           "JSON-тело",
};

/** JSON-параметры редактируются и показываются отдельно от обычных полей. */
const isJsonParam = (p: DynamicParam) => p.field_type === "json";

// ── Helpers ───────────────────────────────────────────────────────────────────

function newParam(): DynamicParam {
  return {
    id: `param-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    label: "", code_key: "", placeholder: "",
    field_type: "text", options: [],
  };
}

function formatDatetime(d: Date): string {
  const pad = (n: number, len = 2) => String(n).padStart(len, "0");
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}.000`;
}

function datetimeToInputValue(val: string): string {
  const m = val.match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{2})-(\d{2})-(\d{2})/);
  if (!m) return "";
  return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}`;
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}ч ${String(m).padStart(2, "0")}м`;
  if (m > 0) return `${m}м ${String(s).padStart(2, "0")}с`;
  return `${s}с`;
}

function inputValueToDatetime(val: string): string {
  if (!val) return "";
  const d = new Date(val);
  if (isNaN(d.getTime())) return val;
  return formatDatetime(d);
}

/** Вертикальный разделитель колонок — тонкая полоса, подсвечивается при наведении. */
function ColumnResizer({ onDrag, title }: { onDrag: (e: React.MouseEvent) => void; title: string }) {
  return (
    <div
      onMouseDown={onDrag}
      title={title}
      role="separator"
      aria-orientation="vertical"
      className="group relative w-2 flex-shrink-0 cursor-col-resize flex items-center justify-center"
    >
      <div className="h-10 w-1 rounded-full bg-border-main transition-colors group-hover:bg-primary/60" />
    </div>
  );
}

/** Поле для JSON-тела: многострочный ввод с проверкой синтаксиса и форматированием.
 *
 * Значение подставляется в код как обычный параметр (текстовой заменой образца),
 * поэтому в скрипте плейсхолдер должен стоять внутри кавычек — тогда сюда можно
 * вставить любое тело, а скрипт разберёт его через json.loads. */
function JsonParamInput({ value, onChange, placeholder }: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  const [rows, setRows] = useState(10);
  const [full, setFull] = useState(false);

  const trimmed = value.trim();
  let error = "";
  if (trimmed) {
    try { JSON.parse(trimmed); } catch (e) { error = e instanceof Error ? e.message : String(e); }
  }
  const valid = !!trimmed && !error;

  const format = () => {
    try { onChange(JSON.stringify(JSON.parse(value), null, 2)); } catch { /* невалидный — не трогаем */ }
  };

  const field = (
    <textarea
      value={value}
      onChange={e => onChange(e.target.value)}
      spellCheck={false}
      placeholder={placeholder || '{\n  "table_name": "…",\n  "data": [ … ]\n}'}
      rows={full ? undefined : rows}
      className={`w-full px-3 py-2 text-xs font-mono leading-relaxed rounded-lg border bg-[var(--color-input-bg)]
        text-text-main placeholder:text-text-muted/50 focus:outline-none focus:ring-2 transition
        ${full ? "flex-1 min-h-0 resize-none" : "resize-y"}
        ${error ? "border-red-300 focus:ring-red-300/40 dark:border-red-800"
                : "border-border-main focus:ring-primary/30 focus:border-primary/40"}`}
    />
  );

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        {valid && (
          <span className="inline-flex items-center gap-1 text-[11px] text-green-600 dark:text-green-400">
            <CircleCheck className="w-3 h-3" /> Валидный JSON
          </span>
        )}
        {error && (
          <span className="inline-flex items-center gap-1 text-[11px] text-red-600 dark:text-red-400 truncate" title={error}>
            <CircleX className="w-3 h-3 flex-shrink-0" /> {error}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1">
          <button type="button" onClick={format} disabled={!valid} title="Форматировать"
            className="px-2 py-0.5 rounded text-[11px] text-text-muted hover:text-text-main hover:bg-bg-subtle disabled:opacity-40 transition-colors">
            Форматировать
          </button>
          <button type="button" onClick={() => setFull(true)} title="Развернуть на весь экран"
            className="p-1 rounded text-text-muted hover:text-primary hover:bg-bg-subtle transition-colors">
            <Maximize2 className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {!full && field}
      {!full && (
        <input type="range" min={5} max={40} value={rows}
          onChange={e => setRows(Number(e.target.value))}
          title={`${rows} строк`}
          className="w-full h-1 accent-[var(--color-primary)] cursor-pointer" />
      )}

      {full && (
        <div className="fixed inset-0 z-[60] bg-black/60 p-4 sm:p-8 animate-fade-in flex">
          <div className="bg-bg-card rounded-2xl shadow-2xl flex flex-col flex-1 min-h-0 overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-2.5 border-b border-border-main bg-bg-subtle flex-shrink-0">
              <Code className="w-4 h-4 text-primary" />
              <span className="text-sm font-semibold text-text-main">JSON-тело</span>
              {valid && <span className="text-[11px] text-green-600 dark:text-green-400">валидный</span>}
              {error && <span className="text-[11px] text-red-600 dark:text-red-400 truncate">{error}</span>}
              <button type="button" onClick={format} disabled={!valid}
                className="ml-auto px-2 py-1 rounded text-xs text-text-muted hover:text-text-main hover:bg-bg-muted disabled:opacity-40 transition-colors">
                Форматировать
              </button>
              <button type="button" onClick={() => setFull(false)} title="Свернуть"
                className="p-1.5 rounded-lg text-text-muted hover:text-text-main hover:bg-bg-muted transition-colors">
                <Minimize2 className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 min-h-0 flex p-3">{field}</div>
          </div>
        </div>
      )}
    </div>
  );
}

// ── ParamInput — renders the proper input based on field_type ──────────────────

function ParamInput({ param, value, onChange }: {
  param: DynamicParam;
  value: string;
  onChange: (v: string) => void;
}) {
  const ft = param.field_type || "text";
  const options = param.options ?? [];

  if (ft === "json") {
    return <JsonParamInput value={value} onChange={onChange} placeholder={param.placeholder} />;
  }

  if (ft === "datetime") {
    return (
      <input
        type="datetime-local"
        step="1"
        value={datetimeToInputValue(value)}
        onChange={e => onChange(inputValueToDatetime(e.target.value))}
        className={`${INPUT_CLS} text-xs`}
      />
    );
  }

  if (ft === "select" || ft === "dropdown") {
    return (
      <Select
        value={value}
        onChange={(value) => onChange(value)}
        
      >
        <option value="">— выберите —</option>
        {options.map(opt => (
          <option key={opt} value={opt}>{opt}</option>
        ))}
      </Select>
    );
  }

  if (ft === "multiselect" || ft === "dropdown_multi") {
    const selected = value ? value.split(",").map(s => s.trim()).filter(Boolean) : [];
    const toggle = (opt: string) => {
      const next = selected.includes(opt)
        ? selected.filter(s => s !== opt)
        : [...selected, opt];
      onChange(next.join(", "));
    };

    if (ft === "dropdown_multi") {
      return (
        <div>
          <Select
            value=""
            onChange={(value) => {
              if (value && !selected.includes(value)) {
                onChange([...selected, value].join(", "));
              }
            }}
            className="mb-1.5"
          >
            <option value="">— добавить —</option>
            {options.filter(o => !selected.includes(o)).map(opt => (
              <option key={opt} value={opt}>{opt}</option>
            ))}
          </Select>
          {selected.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {selected.map(s => (
                <span key={s} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-[var(--color-active-bg)] border border-indigo-200 text-xs text-indigo-700">
                  {s}
                  <button type="button" onClick={() => toggle(s)} className="hover:text-red-500">×</button>
                </span>
              ))}
            </div>
          )}
        </div>
      );
    }

    return (
      <div className="flex flex-wrap gap-1.5">
        {options.map(opt => (
          <button
            key={opt}
            type="button"
            onClick={() => toggle(opt)}
            className={`px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors ${
              selected.includes(opt)
                ? "border-indigo-200 bg-[var(--color-active-bg)] text-indigo-700"
                : "border-border-main bg-bg-card text-text-muted hover:border-indigo-200"
            }`}
          >
            {opt}
          </button>
        ))}
      </div>
    );
  }

  return (
    <input
      value={value}
      onChange={e => onChange(e.target.value)}
      className={INPUT_CLS}
      placeholder={param.placeholder}
    />
  );
}

// ── Create / Edit Modal ───────────────────────────────────────────────────────

function ScriptModal({ initial, initialJob, folders, defaultFolderId, onSave, onJobSaved, onClose }: {
  initial?: AlertScript | null;
  folders:  AlertFolder[];
  /** Папка для нового алерта — та, из которой его создают. */
  defaultFolderId?: string | null;
  /** Правка SQL Job — окно сразу в режиме SQL, без переключателя. */
  initialJob?: JobDef | null;
  onJobSaved?: (job: JobDef) => void;
  onSave:   (scripts: AlertScript[], selected: AlertScript) => void;
  onClose:  () => void;
}) {
  const { isSuperuser } = useAuth();
  const editing = !!initial?.id;
  const [name,     setName]     = useState(initial?.name  ?? "");
  const [folderId, setFolderId] = useState<string>(
    initialJob ? (initialJob.alert_folder_id ?? "") : initial ? (initial.folder_id ?? "") : (defaultFolderId ?? ""));
  const [cells,    setCellsRaw] = useState<NotebookCell[]>(
    (initial?.notebook ?? []).map(c => ({ ...c, type: normType(c.type) }))
  );
  // Ветки-линии мультискрипта: имя, порядок и цвет — одни на весь скрипт; блок ветки помечен lane.
  const [lanes, setLanes] = useState<ScriptBranch[]>(initial?.branches ?? []);
  const normParams = (ps: DynamicParam[] | undefined) => (ps ?? []).map(p => ({ ...p, field_type: p.field_type || "text", options: p.options ?? [] }));
  // Поля запуска: без веток — одни на скрипт, с ветками — свои у каждой ветки (id ветки → поля).
  const [plainParams, setPlainParams] = useState<DynamicParam[]>(normParams(initial?.dynamic_params));
  const [branchParams, setBranchParams] = useState<Record<string, DynamicParam[]>>(
    Object.fromEntries(Object.entries(initial?.branch_params ?? {}).map(([k, v]) => [k, normParams(v)])));
  const [paramBranch, setParamBranch] = useState<string | null>(null);
  const editBranch = lanes.find(b => b.id === paramBranch)?.id ?? lanes[0]?.id ?? null;
  const params = editBranch ? (branchParams[editBranch] ?? []) : plainParams;
  const editLaneIdx = lanes.findIndex(l => l.id === editBranch);
  const setParams = (fn: (ps: DynamicParam[]) => DynamicParam[]) => {
    if (editBranch) setBranchParams(prev => ({ ...prev, [editBranch]: fn(prev[editBranch] ?? []) }));
    else setPlainParams(fn);
  };

  /** Схема поменялась. У новой ветки — копия полей открытой ветки (первая ветка забирает поля скрипта как есть);
   *  ветки пропали все — поля первой из них снова становятся полями скрипта. */
  const setFlow = (next: NotebookCell[], nextLanes: ScriptBranch[]) => {
    const had = lanes;
    const added = nextLanes.filter(l => !had.some(h => h.id === l.id));
    if (added.length) {
      setBranchParams(prev => {
        const out = { ...prev };
        const source = (editBranch && prev[editBranch]) || plainParams;
        added.forEach((l, i) => { out[l.id] = !had.length && i === 0 ? source : cloneParams(source); });
        return out;
      });
      setParamBranch(added[0].id);
    }
    if (had.length && !nextLanes.length) setPlainParams(branchParams[had[0].id] ?? plainParams);
    setLanes(nextLanes);
    setCellsRaw(next);
  };
  const [visibleToMon, setVisibleToMon] = useState(initial?.visible_to_monitoring ?? false);
  const [saving, setSaving] = useState(false);
  const [err,    setErr]    = useState("");
  // Ветки идут колонками и листаются вбок — скрипт с ветками сразу открывается во всю ширину.
  const [wide,   setWide]   = useState(() => (initial?.branches ?? []).length > 0);

  const [editTab, setEditTab] = useState<"fields" | "json">("fields");

  /* ── Вид скрипта: Jupyter Notebook (алерт ядра) или SQL Jobs (джоб к БД). Переключатель — только у нового скрипта.
     Высота тела при переключении фиксируется по текущей — окно не прыгает по размеру. ── */
  const [kind, setKind] = useState<"jupyter" | "sql">(initialJob ? "sql" : "jupyter");
  const [sqlJob, setSqlJob] = useState<SqlJobDraft>(() => (initialJob ? sqlJobDraft(initialJob) : emptySqlJob()));
  const bodyRef = useRef<HTMLDivElement>(null);
  const [lockH, setLockH] = useState<number | undefined>(undefined);
  const switchKind = (k: "jupyter" | "sql") => {
    if (k === kind) return;
    setLockH(h => Math.max(h ?? 0, bodyRef.current?.offsetHeight ?? 0) || undefined);
    setKind(k); setErr("");
  };

  /* ── ИИ-генератор — окном: для всего скрипта (веток нет) или для участка ветки. Черновики правятся здесь же ── */
  const [aiTarget, setAiTarget] = useState<AiTarget | null>(null);
  const [aiStage, setAiStage] = useState<LaneStageRef | null>(null);
  const [aiMsg, setAiMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [aiNotes, setAiNotesList] = useState<string[]>([]);
  const [drafts, setDrafts] = useState<AlertScriptDraft[]>([]);
  const [draftIndex, setDraftIndex] = useState(0);
  const draftEdits = () => drafts.map((draft, index) => index === draftIndex
    ? { ...draft, name, notebook: cells, dynamic_params: plainParams } : draft);
  function showDraft(draft: AlertScriptDraft, index: number) {
    setDraftIndex(index);
    setName(draft.name);
    setCellsRaw(draft.notebook.map(c => ({ ...c, type: normType(c.type) })));
    setLanes([]);
    setPlainParams(normParams(draft.dynamic_params));
    setBranchParams({});
    setEditTab("fields");
  }
  const draftCells = (d: AlertScriptDraft, lane: string) => d.notebook.map(c => ({ ...c, type: normType(c.type), lane }));
  /** Участок ветки по умолчанию (✨ в шапке): последний участок, где ветка есть; нет — в конец блокнота. */
  const defaultStage = (laneId: string): LaneStageRef => {
    const st = [...stagesOf(cells, lanes)].reverse().find(s => s.kind === "branch");
    if (!st || st.kind !== "branch") return { ids: [], beforeId: null };
    return { ids: (st.byLane[laneId] ?? []).map(i => cells[i].id), beforeId: cells[st.end]?.id ?? null };
  };
  const openAi = (laneId: string | null, stage?: LaneStageRef) => {
    if (!laneId) { setAiStage(null); setAiTarget({ branchId: null, branchName: "", commonCode: "" }); return; }
    const ref = stage ?? defaultStage(laneId);
    const skip = new Set(ref.ids);
    const code = runCells(cells, laneId).filter(c => c.type !== "markdown" && !skip.has(c.id)).map(c => c.source).join("\n\n");
    setAiStage(ref);
    setAiTarget({ branchId: laneId, branchName: lanes.find(l => l.id === laneId)?.name ?? "", commonCode: code });
  };
  /** Ответ ИИ: весь скрипт — как раньше (несколько вариантов — отдельные скрипты). Участок ветки — её блоки там
   *  заменяются первым черновиком, остальные варианты становятся новыми ветками с блоками на этом же участке. */
  const applyDrafts = (generated: AlertScriptDraft[], laneId: string | null) => {
    setAiNotesList(generated.flatMap(d => d.notes ?? []));
    if (!laneId) {
      const first = generated.length === 1 && !drafts.length && name.trim() ? { ...generated[0], name } : generated[0];
      setDrafts([first, ...generated.slice(1)]);
      showDraft(first, 0);
      setAiMsg({ ok: true, text: `Черновиков: ${generated.length}. Проверьте код и поля перед сохранением.` });
      return;
    }
    const ref = aiStage ?? { ids: [], beforeId: null };
    const drop = new Set(ref.ids);
    const firstOld = cells.findIndex(c => drop.has(c.id));
    const kept = cells.filter(c => !drop.has(c.id));
    let at = firstOld >= 0 ? cells.slice(0, firstOld).filter(c => !drop.has(c.id)).length
      : ref.beforeId ? kept.findIndex(c => c.id === ref.beforeId) : kept.length;
    if (at < 0) at = kept.length;
    const extra = generated.slice(1).map(d => ({ lane: { id: newLaneId(), name: d.name.slice(0, 80) }, draft: d }));
    const added = [...draftCells(generated[0], laneId), ...extra.flatMap(x => draftCells(x.draft, x.lane.id))];
    setBranchParams(prev => {
      const out = { ...prev, [laneId]: normParams(generated[0].dynamic_params) };
      for (const x of extra) out[x.lane.id] = normParams(x.draft.dynamic_params);
      return out;
    });
    setLanes([...lanes, ...extra.map(x => x.lane)]);
    setCellsRaw([...kept.slice(0, at), ...added, ...kept.slice(at)]);
    setParamBranch(laneId);
    setAiMsg({ ok: true, text: extra.length
      ? `Ветка обновлена, добавлено новых веток: ${extra.length}. Проверьте имена, код и поля.`
      : "Ветка обновлена. Проверьте код и поля перед сохранением." });
  };
  const jsonParams  = params.filter(isJsonParam);
  const fieldParams = params.filter(p => !isJsonParam(p));
  const visibleParams = editTab === "json" ? jsonParams : fieldParams;

  const addParam = (type: ParamFieldType = "text") =>
    setParams(ps => [...ps, { ...newParam(), field_type: type }]);
  const removeParam = (id: string) => setParams(ps => ps.filter(p => p.id !== id));
  const updateParam = (id: string, field: string, val: unknown) =>
    setParams(ps => ps.map(p => p.id === id ? { ...p, [field]: val } : p));

  // ── Проверка образцов подстановки ────────────────────────────────────────
  // Подстановка ищет «Значение в коде» как обычную строку. Отсюда три способа
  // молча сломать скрипт: образца нет в коде (параметр-пустышка), он встречается
  // несколько раз (заменятся все), или два параметра делят один образец
  // (сработает только первый). Раньше ничего из этого не проверялось.
  const paramIssues = useMemo(() => {
    const code = runCells(cells, editBranch).map(c => c.source ?? "").join("\n");
    const issues: { id: string; text: string; hard: boolean }[] = [];
    const seen = new Map<string, string>();

    for (const p of params) {
      const ph = p.placeholder;
      const who = p.label || p.code_key || "без названия";
      if (!ph) continue;

      const dup = seen.get(ph);
      if (dup) {
        issues.push({ id: p.id, hard: true,
          text: `«${who}»: образец ${JSON.stringify(ph)} уже занят параметром «${dup}» — сработает только первый` });
      } else {
        seen.set(ph, who);
      }

      const cnt = code.split(ph).length - 1;
      if (cnt === 0) {
        issues.push({ id: p.id, hard: true,
          text: `«${who}»: образец ${JSON.stringify(ph)} не найден в коде — значение никуда не подставится` });
      } else if (cnt > 1) {
        issues.push({ id: p.id, hard: false,
          text: `«${who}»: образец ${JSON.stringify(ph)} встречается ${cnt} раз — заменятся все вхождения` });
      }
      if (ph.length < 8) {
        issues.push({ id: p.id, hard: false,
          text: `«${who}»: образец ${JSON.stringify(ph)} короткий (${ph.length} симв.) — может случайно совпасть внутри другого слова` });
      }
    }
    return issues;
  }, [cells, params, editBranch]);

  const hardIssues = paramIssues.filter(i => i.hard);

  const saveSqlJob = async () => {
    if (!sqlJob.name.trim()) { setErr("Имя джоба обязательно"); return; }
    if (!sqlJob.connectionId) { setErr("Выберите подключение"); return; }
    const bad = validateSql(sqlJob.sql).filter(i => i.level === "error");
    if (bad.length) { setErr(`SQL: ${bad.map(i => i.text).join("; ")}`); return; }
    setSaving(true); setErr("");
    try {
      const job = await saveJob({
        ...(initialJob ?? {}),
        name: sqlJob.name.trim(), connection_id: sqlJob.connectionId, update_sql: sqlJob.sql.trim(),
        folder_id: initialJob?.folder_id ?? null,
        alert_folder_id: folderId || null,
      });
      notify({ kind: "success", title: `SQL Job «${job.name}» сохранён` });
      if (onJobSaved) onJobSaved(job); else onClose();
    } catch (e) { setErr((e as Error).message); setSaving(false); }
  };

  const handleSave = async () => {
    if (kind === "sql") { await saveSqlJob(); return; }
    if (!name.trim()) { setErr("Название обязательно"); return; }
    const problems = branchProblems(lanes, cells);
    if (problems.length) { setErr(problems.join("; ")); return; }
    setSaving(true); setErr("");
    try {
      const options = { visible_to_monitoring: visibleToMon, folder_id: folderId || null };
      if (drafts.length) {
        const scripts = draftEdits().map(draft => ({
          id: draft.id, name: draft.name.trim(), topic: draft.topic,
          notebook: draft.notebook, dynamic_params: draft.dynamic_params, ...options,
        }));
        if (scripts.some(script => !script.name)) throw new Error("Укажите название каждого черновика.");
        const saved = await saveAlertScriptBatch(scripts);
        onSave(saved.scripts, saved.scripts[draftIndex]);
        return;
      }
      const ids = lanes.map(b => b.id);
      const saved = await saveAlertScript({
        id: initial?.id,
        name: name.trim(),
        topic: initial?.topic ?? "",
        notebook: cells,
        branches: lanes.map(l => ({ ...l, name: l.name.trim() })),
        dynamic_params: ids.length ? (branchParams[ids[0]] ?? []) : plainParams,
        branch_params: Object.fromEntries(ids.map(id => [id, branchParams[id] ?? []])),
        ...options,
      });
      onSave([saved], saved);
    } catch (e) { setErr((e as Error).message); } finally { setSaving(false); }
  };

  // Папка алертов — общая для обоих видов: SQL Job показывается в той же папке, что и алерты.
  const folderField = folders.length > 0 && (
    <div>
      <label className={LABEL_CLS}>Папка</label>
      <Select value={folderId} onChange={value => setFolderId(value)} aria-label="Папка">
        <option value="">— без папки —</option>
        {folders.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
      </Select>
    </div>
  );

  return (
    // Ширина переключается: обычная — для названия и папки, широкая — когда пишешь код (в max-w-4xl редактор ячеек едва помещается).
    <Modal open onClose={() => { if (!saving) onClose(); }} title={initialJob ? "Редактировать SQL Job" : editing ? "Редактировать алерт" : kind === "sql" ? "Новый SQL Job" : "Новый алерт"} size={wide ? "max-w-none" : "max-w-4xl"}
      headerExtra={(<>
        <button type="button" onClick={() => openAi(lanes.length ? editBranch : null)} disabled={saving || kind === "sql"}
          title={lanes.length ? "ИИ-генератор для ветки, чьи поля открыты (её последний участок)" : "ИИ-генератор скрипта"} aria-label="ИИ-генератор"
          className="p-1 rounded-lg text-primary hover:bg-primary/10 transition-colors"><Sparkles className="w-4 h-4" /></button>
        <button onClick={() => setWide(w => !w)} title={wide ? "Обычная ширина" : "Во всю ширину"} aria-label={wide ? "Обычная ширина" : "Во всю ширину"}
          className="p-1 rounded-lg text-text-muted hover:text-text-main hover:bg-bg-subtle transition-colors">
          {wide ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
        </button>
      </>)}
      footer={<div className="flex items-center justify-end gap-3">
        <button onClick={onClose} disabled={saving} className="px-4 py-2 text-sm text-text-muted border border-border-main rounded-lg">Отмена</button>
        <button onClick={handleSave} disabled={saving} className="flex items-center gap-2 px-5 py-2 text-sm font-semibold bg-primary text-white rounded-lg hover:bg-primary-dark disabled:opacity-40">
          {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : null} {kind === "jupyter" && drafts.length > 1 ? `Сохранить скрипты (${drafts.length})` : "Сохранить"}
        </button>
      </div>}>
      <div ref={bodyRef} className="space-y-5" style={lockH ? { minHeight: lockH } : undefined}>
        {!editing && !initialJob && !drafts.length && (
          <div role="radiogroup" aria-label="Вид скрипта" className="inline-flex rounded-lg border border-border-main bg-bg-subtle p-0.5">
            {([["jupyter", "Jupyter Notebook"], ["sql", "SQL Jobs"]] as const).map(([k, label]) => (
              <button key={k} type="button" role="radio" aria-checked={kind === k} disabled={saving} onClick={() => switchKind(k)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40
                  ${kind === k ? "bg-bg-card text-primary shadow-sm" : "text-text-muted hover:text-text-main"}`}>{label}</button>
            ))}
          </div>
        )}
        {kind === "sql" ? (<>
          <SqlJobForm value={sqlJob} onChange={setSqlJob} inputCls={INPUT_CLS} labelCls={LABEL_CLS} />
          {folderField}
          {err && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{err}</p>}
        </>) : (<>
        {(aiMsg || drafts.length > 1 || aiNotes.length > 0) && <section aria-label="Результат ИИ-генератора" className="rounded-xl border border-primary/25 bg-primary/5 p-3 space-y-2">
          {aiMsg && <p role={aiMsg.ok ? "status" : "alert"} className={`text-xs ${aiMsg.ok ? "tone-success-text" : "tone-danger"}`}>{aiMsg.text}</p>}
          {drafts.length > 1 && <div>
            <p className="mb-1 text-xs text-text-muted">Вариант сценария</p>
            <Select aria-label="Вариант сценария" value={String(draftIndex)} disabled={saving} onChange={value => {
              const changed = draftEdits();
              setDrafts(changed);
              showDraft(changed[Number(value)], Number(value));
            }}>
              {drafts.map((draft, index) => <option key={draft.id} value={String(index)}>{index === draftIndex ? name : draft.name}</option>)}
            </Select>
          </div>}
          {aiNotes.length > 0 && <ul className="list-disc pl-4 text-xs text-text-muted">{aiNotes.map(n => <li key={n}>{n}</li>)}</ul>}
        </section>}
        {!editing && !drafts.length && !cells.length && (
          <button type="button" onClick={() => openAi(null)}
            className="w-full flex items-center justify-center gap-2 rounded-xl border border-dashed border-primary/40 bg-primary/5 px-3 py-2.5 text-sm font-medium text-primary hover:bg-primary/10">
            <Sparkles className="w-4 h-4" /> Сгенерировать скрипт по требованиям (ИИ)</button>
        )}
        {/* Name */}
        <div>
          <label className={LABEL_CLS}>Название *</label>
          <input aria-label="Название скрипта" value={name} onChange={e => setName(e.target.value)} className={INPUT_CLS} placeholder="МПР" />
        </div>

        {folderField}

        {/* Visibility toggle for superuser */}
        {isSuperuser && (
          <label className="flex items-center gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={visibleToMon}
              onChange={e => setVisibleToMon(e.target.checked)}
              className="h-4 w-4 rounded border-border-main accent-primary"
            />
            <span className="text-sm text-text-main">
              Доступен пользователю <span className="font-semibold text-blue-600">Monitoring</span>
            </span>
            {visibleToMon
              ? <Eye className="w-3.5 h-3.5 text-green-600" />
              : <EyeOff className="w-3.5 h-3.5 text-text-muted" />}
          </label>
        )}

        {/* Cell type legend */}
        <div className="flex gap-3 text-xs">
          <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-green-50 text-green-700 border border-green-200">
            <Code className="w-3 h-3" /> <b>Init</b> — один раз при запуске
          </span>
          <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-amber-50 text-amber-700 border border-amber-200">
            <RefreshCw className="w-3 h-3" /> <b>Loop</b> — каждый тик планировщика
          </span>
          <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-violet-50 text-violet-700 border border-violet-200 dark:bg-violet-950/30 dark:text-violet-300 dark:border-violet-800">
            <GitBranch className="w-3 h-3" /> <b>Ветвление</b> — значок справа от блока; у каждой ветки свои блоки и поля
          </span>
        </div>

        {/* Notebook */}
        <div>
          <label className={`${LABEL_CLS} flex items-center gap-1.5 mb-2`}>
            <BookOpen className="w-3.5 h-3.5" /> Ноутбук{cells.length > 0 ? ` (${cells.length})` : ""}
          </label>
          <ScriptFlowEditor cells={cells} lanes={lanes} onChange={setFlow}
            activeLane={editBranch} onSelectLane={setParamBranch}
            onAi={drafts.length ? undefined : (id, stage) => openAi(id, stage)} onLaneAdded={() => setWide(true)} />
        </div>

        {/* Dynamic params */}
        <div>
          <div className="flex items-center justify-between mb-2">
            <label className={`${LABEL_CLS} flex items-center gap-1.5`} style={{ marginBottom: 0 }}>
              <Settings2 className="w-3.5 h-3.5" /> Динамические параметры{params.length > 0 ? ` (${params.length})` : ""}
            </label>
            {/* Чьи поля: ветка выбирается на схеме (клик по колонке или по карточке в «Маршрутах») */}
            {editLaneIdx >= 0 && (
              <span className="ml-3 mr-auto inline-flex items-center gap-1.5 rounded-full border px-1 py-0.5 pr-2.5 text-xs font-semibold"
                style={{ borderColor: laneColor(editLaneIdx), color: laneColor(editLaneIdx) }} aria-live="polite">
                <span className="w-5 h-5 rounded-full text-white text-[10px] flex items-center justify-center" style={{ background: laneColor(editLaneIdx) }}>{editLaneIdx + 1}</span>
                Поля ветки «{lanes[editLaneIdx].name || "без имени"}»
                <span className="font-normal text-text-muted">· выберите ветку на схеме</span>
              </span>
            )}
            <button onClick={() => addParam(editTab === "json" ? "json" : "text")}
              className="flex items-center gap-1 text-xs text-primary font-medium">
              <Plus className="w-3.5 h-3.5" /> Добавить
            </button>
          </div>

          {/* Кнопки / JSON — раздельные наборы параметров */}
          <div className="flex gap-1.5 mb-3">
            {([["fields", "Кнопки", fieldParams], ["json", "JSON", jsonParams]] as const).map(([id, label, list]) => (
              <button key={id} onClick={() => setEditTab(id)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-all ${
                  editTab === id
                    ? "border-primary bg-[var(--color-active-bg)] text-primary"
                    : "border-border-main text-text-muted hover:border-primary/40"}`}>
                {label}
                <span className="text-[10px] text-text-muted/70">{list.length}</span>
              </button>
            ))}
          </div>

          {editTab === "json" && (
            <div className="rounded-lg px-3 py-2.5 mb-3 border border-border-main bg-bg-subtle text-xs text-text-muted space-y-1">
              <p className="font-semibold text-text-main">Как подставить тело в код</p>
              <p>В «Значение в коде» впишите плейсхолдер, который стоит в скрипте <b>внутри кавычек</b> — тогда вставленный JSON попадёт в переменную как строка:</p>
              <pre className="bg-[var(--color-code-bg)] rounded px-2 py-1.5 font-mono text-[11px] overflow-x-auto">{`JSON_BODY = """__JSON_BODY__"""`}</pre>
              <p>Скрипт разберёт её сам: <code className="font-mono">json.loads(JSON_BODY)</code>. При запуске поле принимает любое тело — оно заменит плейсхолдер целиком.</p>
            </div>
          )}
          {paramIssues.length > 0 && (
            <div className={`rounded-lg px-3 py-2.5 mb-3 border text-xs space-y-1 ${
              hardIssues.length > 0
                ? "tone-danger"
                : "tone-warning"}`}>
              <p className="font-semibold">
                {hardIssues.length > 0
                  ? "Подстановка не сработает как задумано:"
                  : "Обратите внимание на подстановку:"}
              </p>
              {paramIssues.map((i, idx) => (
                <p key={`${i.id}-${idx}`} className="leading-relaxed">• {i.text}</p>
              ))}
            </div>
          )}
          {visibleParams.length === 0 ? (
            <p className="text-xs text-text-muted bg-bg-subtle rounded-lg px-3 py-3">
              {editTab === "json"
                ? "Добавьте JSON-параметр — при запуске в это поле можно будет вставить любое тело сообщения"
                : "Добавьте параметры — их значения будут подставляться в код перед выполнением"}
            </p>
          ) : (
            <div className="space-y-3">
              {visibleParams.map(p => (
                <div key={p.id} className="bg-bg-subtle rounded-lg px-3 py-3 space-y-2">
                  <div className="grid grid-cols-[1fr_1fr_1fr_28px] gap-2 items-center">
                    <div>
                      <span className="text-[10px] font-semibold text-text-muted uppercase tracking-wide">Имя</span>
                      <input value={p.label} onChange={e => updateParam(p.id, "label", e.target.value)} className={`${INPUT_CLS} text-xs py-1.5`} placeholder="Система" />
                    </div>
                    <div>
                      <span className="text-[10px] font-semibold text-text-muted uppercase tracking-wide">Ключ в коде</span>
                      <input value={p.code_key} onChange={e => updateParam(p.id, "code_key", e.target.value)} className={`${INPUT_CLS} text-xs py-1.5 font-mono`} placeholder="systems" />
                    </div>
                    <div>
                      <span className="text-[10px] font-semibold text-text-muted uppercase tracking-wide">Значение в коде</span>
                      <input value={p.placeholder} onChange={e => updateParam(p.id, "placeholder", e.target.value)} className={`${INPUT_CLS} text-xs py-1.5 font-mono`} placeholder="CI0000000" />
                    </div>
                    <button onClick={() => removeParam(p.id)}
                      className="flex items-center justify-center w-7 h-7 rounded-lg text-text-muted hover:text-red-500 hover:bg-red-50 mt-4">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                  <div className="grid grid-cols-[1fr_2fr] gap-2 items-start">
                    <div>
                      <span className="text-[10px] font-semibold text-text-muted uppercase tracking-wide">Тип поля</span>
                      <Select
                        value={p.field_type || "text"}
                        onChange={(value) => updateParam(p.id, "field_type", value)}
                        className="text-xs py-1.5"
                      >
                        {Object.entries(FIELD_TYPE_LABELS).map(([k, v]) => (
                          <option key={k} value={k}>{v}</option>
                        ))}
                      </Select>
                      {!isJsonParam(p) && (
                        <label className="mt-1.5 flex items-center gap-1.5 text-xs text-text-muted cursor-pointer"
                          title="Пустое поле не блокирует запуск: в коде остаётся «Значение в коде»">
                          <input type="checkbox" checked={!!p.optional}
                            onChange={e => updateParam(p.id, "optional", e.target.checked)} />
                          Необязательное
                        </label>
                      )}
                    </div>
                    {(p.field_type === "select" || p.field_type === "multiselect" || p.field_type === "dropdown" || p.field_type === "dropdown_multi") && (
                      <div>
                        <span className="text-[10px] font-semibold text-text-muted uppercase tracking-wide">Варианты (через запятую)</span>
                        <input
                          value={(p.options ?? []).join(", ")}
                          onChange={e => updateParam(p.id, "options", e.target.value.split(",").map(s => s.trim()).filter(Boolean))}
                          className={`${INPUT_CLS} text-xs py-1.5`}
                          placeholder="вариант1, вариант2, вариант3"
                        />
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {err && <p className="text-sm text-red-600 bg-red-50 rounded-lg px-3 py-2">{err}</p>}
        </>)}
      </div>
      {aiTarget && <AiScriptModal target={aiTarget} onClose={() => setAiTarget(null)}
        onResult={generated => applyDrafts(generated, aiTarget.branchId)} />}
    </Modal>
  );
}

// ── Main component ─────────────────────────────────────────────────────────────

function pluralAlerts(n: number): string {
  const d = n % 10, h = n % 100;
  if (d === 1 && h !== 11) return "алерт";
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return "алерта";
  return "алертов";
}

/**
 * folderId не задан — полный раздел с деревом папок (прежний вид).
 * folderId задан — раздел одной папки: так его открывает плитка в «Генераторах
 * событий». null — алерты без папки.
 */
export default function AlertsSection({ folderId, onFolderDeleted }: {
  folderId?:        string | null;
  onFolderDeleted?: () => void;
} = {}) {
  const { isSuperuser } = useAuth();
  usePanelAudit(isSuperuser ? KERNEL_AUDIT : null);
  const scoped = folderId !== undefined;

  const {
    scripts, setScripts, folders, setFolders, loadErr,
    selectedId, setSelectedId,
    sessions,
    values, setValues,
    kernelAlive, kernelConnecting,
    connectKernel, disconnectKernel,
    connectKernelFor, disconnectKernelFor,
    executing, output, clearOutput,
    schedMode, setSchedMode,
    schedFreq, setSchedFreq,
    schedFrom, setSchedFrom,
    schedTo, setSchedTo,
    schedActive, schedCount,
    doExecuteCore, startSchedule, stopSchedule, stopScheduleFor,
    runFolderScripts,
    branchId, setBranch,
  } = useAlertsScheduler();

  const [showModal,  setShowModal]  = useState(false);
  const [editScript, setEditScript] = useState<AlertScript | null>(null);

  /* SQL Jobs: джобы живут в папках алертов (alert_folder_id); старые джобы без папки — в «Без папки». */
  const [jobs, setJobs] = useState<JobDef[]>([]);
  const [dbConns, setDbConns] = useState<TestDataConnection[]>([]);
  const [editJob, setEditJob] = useState<JobDef | null>(null);
  useEffect(() => {
    getJobs().then(setJobs).catch(() => { /* джобы недоступны — папка покажет только алерты */ });
    listTestDataConnections().then(setDbConns).catch(() => { /* имя БД покажется её id */ });
  }, []);
  const [allKernels, setAllKernels] = useState<KernelInfo[]>([]);

  const [openFolders,     setOpenFolders]     = useState<Set<string>>(new Set());
  const [newFolderName,   setNewFolderName]   = useState("");
  const [showNewFolder,   setShowNewFolder]   = useState(false);

  // Тикаем раз в секунду, чтобы "работает X" в статусах обновлялось живьём —
  // только пока хоть один планировщик активен (не тратим таймер впустую).
  const [nowTick, setNowTick] = useState(() => Date.now());
  const anySchedActive = Object.values(sessions).some(s => s.schedActive);
  useEffect(() => {
    if (!anySchedActive) return;
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [anySchedActive]);
  const [renamingFolder,  setRenamingFolder]  = useState<string | null>(null);
  const [renameValue,     setRenameValue]     = useState("");

  const toggleFolder = (fid: string) =>
    setOpenFolders(prev => { const n = new Set(prev); n.has(fid) ? n.delete(fid) : n.add(fid); return n; });

  const handleCreateFolder = async () => {
    const name = newFolderName.trim();
    if (!name) return;
    try {
      const saved = await saveAlertFolder({ name });
      setFolders(prev => [...prev, saved]);
      setOpenFolders(prev => new Set(prev).add(saved.id));
      setNewFolderName("");
      setShowNewFolder(false);
    } catch (e) { alert(String(e)); }
  };

  const handleRenameFolder = async (fid: string) => {
    const name = renameValue.trim();
    if (!name) return;
    try {
      const saved = await saveAlertFolder({ id: fid, name });
      setFolders(prev => prev.map(f => f.id === fid ? saved : f));
      setRenamingFolder(null);
    } catch (e) { alert(String(e)); }
  };

  const handleDeleteFolder = async (fid: string): Promise<boolean> => {
    if (!confirm("Удалить папку? Алерты из неё переместятся в «Без папки».")) return false;
    try {
      await deleteAlertFolder(fid);
      setFolders(prev => prev.filter(f => f.id !== fid));
      setScripts(prev => prev.map(s => s.folder_id === fid ? { ...s, folder_id: null } : s));
      return true;
    } catch (e) { alert(String(e)); return false; }
  };

  // ── Ширины колонок (тянутся мышью, запоминаются) ─────────────────────────
  // Фиксированные w-56 и 50/50 обрезали длинные названия алертов и параметров.
  const mainRowRef = useRef<HTMLDivElement>(null);
  const [listW,    setListW]    = useState(224);  // прежний w-56
  const [splitPct, setSplitPct] = useState(50);

  useEffect(() => {
    try {
      const w = Number(localStorage.getItem("st_alerts_list_w"));
      if (w >= 160 && w <= 560) setListW(w);
      const p = Number(localStorage.getItem("st_alerts_split"));
      if (p >= 20 && p <= 80) setSplitPct(p);
    } catch { /* ignore */ }
  }, []);

  const beginDrag = (onMove: (e: MouseEvent) => void, persist: () => void) => {
    const stop = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", stop);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      persist();
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", stop);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  const dragList = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX, startW = listW;
    // Верхний предел — доля от реальной ширины строки, иначе на узком экране
    // список вытеснит рабочую область за край.
    const rowW = mainRowRef.current?.getBoundingClientRect().width ?? 900;
    const maxW = Math.max(200, Math.min(560, rowW * 0.4));
    let latest = startW;
    beginDrag(
      ev => { latest = Math.max(160, Math.min(maxW, startW + ev.clientX - startX)); setListW(latest); },
      () => { try { localStorage.setItem("st_alerts_list_w", String(Math.round(latest))); } catch { /* ignore */ } },
    );
  };

  const dragSplit = (e: React.MouseEvent) => {
    e.preventDefault();
    const row = mainRowRef.current;
    if (!row) return;
    let latest = splitPct;
    beginDrag(
      ev => {
        const box = row.getBoundingClientRect();
        const available = box.width - listW;           // область под две колонки
        const x = ev.clientX - box.left - listW;
        latest = Math.max(20, Math.min(80, (x / available) * 100));
        setSplitPct(latest);
      },
      () => { try { localStorage.setItem("st_alerts_split", String(Math.round(latest))); } catch { /* ignore */ } },
    );
  };

  const scopedScripts = scoped ? scripts.filter(s => (s.folder_id ?? null) === folderId) : scripts;
  const scopedFolder  = scoped && folderId ? folders.find(f => f.id === folderId) ?? null : null;
  // Джоб с удалённой или неизвестной папкой тоже не теряется — он в «Без папки».
  const knownFolder = (id?: string | null) => !!id && folders.some(f => f.id === id);
  const scopedJobs = !scoped ? [] : jobs.filter(j => (folderId ? j.alert_folder_id === folderId : !knownFolder(j.alert_folder_id)));
  const connName = (id: string) => dbConns.find(c => c.id === id)?.display_name ?? id;
  const handleJobSaved = (job: JobDef) => {
    setJobs(prev => (prev.some(j => j.id === job.id) ? prev.map(j => (j.id === job.id ? job : j)) : [...prev, job]));
    setShowModal(false); setEditScript(null); setEditJob(null);
  };
  const selected = scopedScripts.find(s => s.id === selectedId) ?? null;

  // Открыли папку, а выбран алерт из другой — выбираем первый в этой папке.
  useEffect(() => {
    if (!scoped) return;
    if (!scopedScripts.some(s => s.id === selectedId)) setSelectedId(scopedScripts[0]?.id ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scoped, folderId, scopedScripts.length]);

  // Обычные поля и JSON-тела разведены по вкладкам: JSON-поле высокое и
  // вытесняло бы остальные параметры за пределы экрана.
  const [paramTab, setParamTab] = useState<"fields" | "json">("fields");
  // Мультискрипт: поля и блоки выбранной ветки.
  const selBranches    = selected ? branchesOf(selected) : [];
  const branchFields   = selected ? runParams(selected, branchId) : [];
  const runJsonParams  = branchFields.filter(isJsonParam);
  const runFieldParams = branchFields.filter(p => !isJsonParam(p));
  // Если у скрипта только JSON-параметры — показываем их, вкладок не будет.
  const visibleRunParams =
    runFieldParams.length === 0 ? runJsonParams :
    runJsonParams.length  === 0 ? runFieldParams :
    paramTab === "json"          ? runJsonParams : runFieldParams;

  // Незаполненные параметры блокируют запуск: пустое поле больше не подменяется
  // образцом из шаблона, поэтому скрипт с пустым параметром просто не поедет.
  const missing = selected ? missingParams(branchFields, values) : [];

  // ── Ручной порядок скриптов (перетаскивание) ──
  // Порядок — это порядок в общем файле скриптов на сервере: одинаковый у всей
  // команды и на любой машине. Раньше он жил в localStorage браузера.
  // Перетаскивать можно только внутри своей папки; менять — только суперюзеру.
  const [scriptDragId, setScriptDragId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<{ id: string; place: "before" | "after" } | null>(null);
  const sortByPref = (list: typeof scripts) => list;          // порядок уже с сервера
  const folderOf = (id: string) => scripts.find(x => x.id === id)?.folder_id ?? null;

  /** Переставить drag перед/после target в пределах папки и сохранить на сервере. */
  const reorderScript = async (drag: string, target: string, place: "before" | "after") => {
    if (drag === target || folderOf(drag) !== folderOf(target)) return;
    const folder = folderOf(drag);
    const inFolder = scripts.filter(s => (s.folder_id ?? null) === folder).map(s => s.id).filter(id => id !== drag);
    inFolder.splice(inFolder.indexOf(target) + (place === "after" ? 1 : 0), 0, drag);
    // Тот же алгоритм, что на сервере: скрипты папки встают по порядку на свои же места.
    const slots = scripts.map((s, i) => ((s.folder_id ?? null) === folder ? i : -1)).filter(i => i >= 0);
    const byId = new Map(scripts.map(s => [s.id, s]));
    const prev = scripts;
    const next = [...scripts];
    slots.forEach((slot, k) => { next[slot] = byId.get(inFolder[k])!; });
    setScripts(next);
    try { await reorderAlertScripts(inFolder); }
    catch (e) { setScripts(prev); alert(`Порядок не сохранился: ${e}`); }
  };

  // Порядок, настроенный раньше в этом браузере, переносим на сервер один раз.
  useEffect(() => {
    if (!isSuperuser || !scripts.length) return;
    let local: string[] = [];
    try { local = JSON.parse(localStorage.getItem("st_alert_script_order") ?? "[]"); } catch { /* ignore */ }
    if (!local.length) return;
    const pos = (id: string) => { const i = local.indexOf(id); return i === -1 ? Number.MAX_SAFE_INTEGER : i; };
    const ordered = [...scripts].sort((a, b) => pos(a.id) - pos(b.id)).map(s => s.id);
    reorderAlertScripts(ordered)
      .then(() => {
        const byId = new Map(scripts.map(s => [s.id, s]));
        setScripts(ordered.map(id => byId.get(id)!));
        try { localStorage.removeItem("st_alert_script_order"); } catch { /* ignore */ }
      })
      .catch(() => { /* попробуем при следующем открытии */ });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSuperuser, scripts.length]);

  useEffect(() => {
    if (!isSuperuser) return;
    const load = () => { kernelAllStatus().then(setAllKernels).catch(() => {}); };
    load();
    const timer = setInterval(load, 10000);
    return () => clearInterval(timer);
  }, [isSuperuser]);

  const handleSelectScript = (s: AlertScript) => {
    setSelectedId(s.id);
  };

  const handleModalSave = (saved: AlertScript[], selected: AlertScript) => {
    setScripts(prev => {
      const byId = new Map(prev.map(script => [script.id, script]));
      for (const script of saved) byId.set(script.id, script);
      return [...byId.values()];
    });
    setShowModal(false); setEditScript(null);
    setSelectedId(selected.id);
    setValues(prev => {
      const v: Record<string, string> = {};
      for (const p of runParams(selected, branchId)) v[p.id] = prev[p.id] ?? "";
      return v;
    });
  };

  // Копия создаётся сразу на сервере (новый id, та же папка) и встаёт в списке
  // следующей за оригиналом — так её видно рядом и не надо искать в конце.
  const handleDuplicate = async (s: AlertScript) => {
    try {
      const copy = await saveAlertScript({
        name:                  `${s.name} (копия)`,
        topic:                 s.topic,
        notebook:              s.notebook.map(c => ({ ...c })),
        dynamic_params:        s.dynamic_params.map(p => ({ ...p, options: [...(p.options ?? [])] })),
        branches:              (s.branches ?? []).map(b => ({ ...b })),
        branch_params:         Object.fromEntries(Object.entries(s.branch_params ?? {}).map(([k, ps]) => [k, ps.map(p => ({ ...p, options: [...(p.options ?? [])] }))])),
        visible_to_monitoring: s.visible_to_monitoring,
        folder_id:             s.folder_id ?? null,
      });
      // Копия встаёт следующей за оригиналом — и в списке, и в общем порядке на сервере.
      const at = scripts.findIndex(x => x.id === s.id);
      setScripts(prev => { const n = [...prev]; n.splice(at < 0 ? n.length : at + 1, 0, copy); return n; });
      const inFolder = scripts.filter(x => (x.folder_id ?? null) === (s.folder_id ?? null)).map(x => x.id);
      inFolder.splice(inFolder.indexOf(s.id) + 1, 0, copy.id);
      reorderAlertScripts(inFolder).catch(() => { /* не критично: копия просто окажется в конце */ });
      setSelectedId(copy.id);
    } catch (e) { alert(String(e)); }
  };

  const handleDelete = async (s: AlertScript) => {
    if (!confirm(`Удалить алерт "${s.name}"?`)) return;
    try {
      await deleteAlertScript(s.id);
      const next = scripts.filter(x => x.id !== s.id);
      setScripts(next);
      if (selectedId === s.id) {
        if (next.length > 0) setSelectedId(next[0].id);
        else setSelectedId(null);
      }
    } catch (e) { alert(String(e)); }
  };

  const freqLabel = FREQS.find(f => f.secs === schedFreq)?.label ?? `${schedFreq}с`;
  const branchRun = runCells(selected?.notebook ?? [], branchId);
  const initCount = branchRun.filter(c => c.type === "init" || c.type === "code").length;
  const loopCount = branchRun.filter(c => c.type === "loop").length;

  const getKernelForScript = (scriptId: string) => allKernels.find(k => k.script_id === scriptId && k.alive);

  // Строка алерта в списке. compact — внутри папки дерева (мельче шрифт и иконки).
  const renderRow = (s: AlertScript, compact: boolean) => {
    const sess = sessions[s.id];
    const alive      = !!sess?.kernelAlive;
    const connecting = !!sess?.kernelConnecting;
    const sched      = !!sess?.schedActive;
    const exec       = !!sess?.executing;
    const kInfo = isSuperuser ? getKernelForScript(s.id) : null;

    let statusLabel = "";
    let statusColor = "";
    let dotColor    = "bg-bg-muted";

    if (sched) {
      const elapsed = sess?.schedStartedAt ? formatElapsed(nowTick - sess.schedStartedAt) : "";
      statusLabel = `Работает ${elapsed} · #${sess?.schedCount ?? 0}`.trim();
      statusColor = "text-green-600"; dotColor = "bg-green-500 animate-pulse";
    }
    else if (exec) { statusLabel = "Выполняется..."; statusColor = "text-amber-600"; dotColor = "bg-amber-400 animate-pulse"; }
    else if (connecting) { statusLabel = "Подключение..."; statusColor = "text-amber-500"; dotColor = "bg-amber-400 animate-pulse"; }
    else if (alive) { statusLabel = "Ядро подключено"; statusColor = "text-green-600"; dotColor = "bg-green-500"; }
    else if (isSuperuser && kInfo) { statusLabel = kInfo.started_by; statusColor = "text-blue-500"; dotColor = "bg-blue-400"; }

    const isActive = alive || sched || connecting;
    const icon = compact ? "w-2.5 h-2.5" : "w-3 h-3";
    const btn  = compact ? "p-0.5" : "p-1";

    return (
      <div key={s.id} onClick={() => handleSelectScript(s)}
        draggable={isSuperuser}
        tabIndex={0}
        title={isSuperuser ? "Перетащите, чтобы поменять порядок в папке (или Alt+↑/↓)" : undefined}
        onKeyDown={e => {
          if (e.key === "Enter") { handleSelectScript(s); return; }
          if (!isSuperuser || !e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
          e.preventDefault();
          const same = scripts.filter(x => (x.folder_id ?? null) === (s.folder_id ?? null));
          const i = same.findIndex(x => x.id === s.id);
          const nb = same[e.key === "ArrowUp" ? i - 1 : i + 1];
          if (nb) reorderScript(s.id, nb.id, e.key === "ArrowUp" ? "before" : "after");
        }}
        onDragStart={e => { e.stopPropagation(); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", s.id); setScriptDragId(s.id); }}
        onDragEnd={() => { setScriptDragId(null); setDropAt(null); }}
        onDragOver={e => {
          // Только внутри своей папки; иначе гасим, чтобы раскладка не показывала «можно».
          e.stopPropagation();
          if (!scriptDragId || scriptDragId === s.id || folderOf(scriptDragId) !== (s.folder_id ?? null)) {
            e.dataTransfer.dropEffect = "none";
            return;
          }
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          const place = e.clientY < r.top + r.height / 2 ? "before" : "after";
          if (dropAt?.id !== s.id || dropAt.place !== place) setDropAt({ id: s.id, place });
        }}
        onDrop={e => {
          e.preventDefault(); e.stopPropagation();
          if (scriptDragId && dropAt?.id === s.id) reorderScript(scriptDragId, s.id, dropAt.place);
          setScriptDragId(null); setDropAt(null);
        }}
        className={`group relative flex items-start ${compact ? "gap-2 px-2.5 py-1.5" : "gap-2.5 px-3 py-2"} rounded-lg transition-all
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40
          ${isSuperuser ? "cursor-grab active:cursor-grabbing" : "cursor-pointer"} ${
          dropAt?.id === s.id && dropAt.place === "before" ? "shadow-[inset_0_2px_0_0_var(--color-primary,#6366f1)]" : ""} ${
          dropAt?.id === s.id && dropAt.place === "after" ? "shadow-[inset_0_-2px_0_0_var(--color-primary,#6366f1)]" : ""} ${
          scriptDragId === s.id ? "opacity-50" : ""} ${
          selectedId === s.id ? "bg-[var(--color-active-bg)] border border-primary/30 shadow-sm"
          : isActive ? "bg-green-50/50 border border-green-200/50 hover:bg-green-50"
          : "hover:bg-bg-subtle border border-transparent"}`}>
        {isSuperuser && (
          <GripVertical aria-hidden className={`${compact ? "w-3 h-3" : "w-3.5 h-3.5"} -ml-1.5 -mr-1 mt-0.5 flex-shrink-0 text-text-muted/50 opacity-0 group-hover:opacity-100`} />
        )}
        <div className="relative flex-shrink-0 mt-0.5">
          <Bell className={`${compact ? "w-3.5 h-3.5" : "w-4 h-4"} ${selectedId === s.id ? "text-primary" : isActive ? "text-green-600" : "text-text-muted"}`} />
          {(isActive || kInfo) && <span className={`absolute -top-0.5 -right-0.5 ${compact ? "w-2 h-2 border" : "w-2.5 h-2.5 border-2"} rounded-full border-white ${dotColor}`} />}
        </div>
        <div className="flex-1 min-w-0">
          <span className={`${compact ? "text-xs leading-4" : "text-sm leading-5"} block truncate ${selectedId === s.id ? "font-semibold text-primary" : isActive ? "font-medium text-text-main" : "text-text-main"}`}>{s.name}</span>
          {statusLabel && <span className={`${compact ? "text-[9px] leading-3" : "text-[10px] leading-4"} font-medium block truncate ${statusColor}`}>{statusLabel}</span>}
        </div>
        {isSuperuser && (
          <div className="hidden group-hover:flex items-center gap-0.5 flex-shrink-0 mt-0.5">
            <button onClick={e => { e.stopPropagation(); setEditScript(s); setShowModal(true); }} className={`${btn} rounded text-text-muted hover:text-primary hover:bg-[var(--color-active-bg)]`} title="Редактировать"><Pencil className={icon} /></button>
            <button onClick={e => { e.stopPropagation(); handleDuplicate(s); }} className={`${btn} rounded text-text-muted hover:text-primary hover:bg-[var(--color-active-bg)]`} title="Копировать"><Copy className={icon} /></button>
            <button onClick={e => { e.stopPropagation(); handleDelete(s); }} className={`${btn} rounded text-text-muted hover:text-red-500 hover:bg-red-50`} title="Удалить"><Trash2 className={icon} /></button>
          </div>
        )}
      </div>
    );
  };

  const runningAlerts = scripts.filter(s => {
    const sess = sessions[s.id];
    return sess?.kernelAlive || sess?.schedActive;
  });

  if (loadErr) {
    return <div className="p-6"><p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl p-4">{loadErr}</p></div>;
  }

  return (
    <div className="p-6 overflow-y-auto scrollbar-thin animate-slide-up h-full flex flex-col gap-4">

      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="min-w-0">
          {scoped && renamingFolder === folderId && folderId ? (
            <input
              autoFocus
              value={renameValue}
              onChange={e => setRenameValue(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") handleRenameFolder(folderId); if (e.key === "Escape") setRenamingFolder(null); }}
              onBlur={() => handleRenameFolder(folderId)}
              aria-label="Название папки"
              className="text-xl font-bold text-text-main mb-1 bg-transparent border-b border-primary/40 focus:outline-none"
            />
          ) : !scoped && (
            // В папке заголовок уже в шапке хаба — здесь только сводка.
            <h1 className="text-xl font-bold text-text-main mb-1 truncate">Алерты</h1>
          )}
          <p className="text-sm text-text-muted">
            {scoped && <>{scopedScripts.length} {pluralAlerts(scopedScripts.length)}{scopedJobs.length > 0 && <> · SQL Jobs: {scopedJobs.length}</>} · </>}
            Jupyter-ядро · Init (однократно) + Loop (цикл)
            {runningAlerts.length > 0 && (
              <span className="ml-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-green-100 text-green-700 text-xs font-semibold">
                <span className="w-1.5 h-1.5 rounded-full bg-green-500 animate-pulse" />
                {runningAlerts.length} акт.
              </span>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          {scoped && folderId && scopedScripts.length > 0 && (
            <button onClick={() => runFolderScripts(folderId)} title="Запустить все алерты папки"
              className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium border border-green-200 text-green-700 hover:bg-green-50 transition-all">
              <Play className="w-3.5 h-3.5" /> Запустить все
            </button>
          )}
          {scoped && folderId && isSuperuser && (
            <>
              <button onClick={() => { setRenamingFolder(folderId); setRenameValue(scopedFolder?.name ?? ""); }}
                aria-label="Переименовать папку" title="Переименовать папку"
                className="p-2 rounded-lg border border-border-main text-text-muted hover:text-primary hover:bg-bg-subtle transition-all">
                <Pencil className="w-3.5 h-3.5" />
              </button>
              <button onClick={async () => { if (await handleDeleteFolder(folderId)) onFolderDeleted?.(); }}
                aria-label="Удалить папку" title="Удалить папку (алерты переедут в «Без папки»)"
                className="p-2 rounded-lg border border-border-main text-text-muted hover:text-red-500 hover:bg-red-50 transition-all">
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            </>
          )}
          {isSuperuser && (
            <button onClick={() => { setEditScript(null); setEditJob(null); setShowModal(true); }}
              className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium bg-primary text-white hover:bg-primary-dark transition-all">
              <Plus className="w-4 h-4" /> Новый алерт
            </button>
          )}
        </div>
      </div>

      {scopedJobs.length > 0 && (
        <SqlJobsPanel jobs={scopedJobs} connName={connName} isSuperuser={isSuperuser}
          onEdit={j => { setEditScript(null); setEditJob(j); setShowModal(true); }}
          onDeleted={id => setJobs(prev => prev.filter(j => j.id !== id))} />
      )}

      {scopedScripts.length === 0 && scopedJobs.length > 0 ? null : scopedScripts.length === 0 ? (
        <div className="flex flex-col items-center justify-center flex-1 text-center gap-3 text-text-muted">
          <Bell className="w-12 h-12 opacity-20" />
          <p className="text-sm">
            {scoped ? "В папке нет алертов." : "Нет алертов."}{" "}
            {isSuperuser ? "Создайте первый." : "Суперюзер ещё не открыл вам доступ."}
          </p>
        </div>
      ) : (
        <div ref={mainRowRef} className="flex gap-1 flex-1 min-h-0 min-w-0">

          {/* Alert list with folders — ширина тянется за разделитель справа */}
          <div style={{ width: listW }}
            className="flex-shrink-0 bg-bg-card border border-border-main rounded-xl p-3 overflow-y-auto scrollbar-thin flex flex-col gap-1">

            {/* Режим одной папки — плоский список, без дерева */}
            {scoped && sortByPref(scopedScripts).map(s => renderRow(s, false))}

            {/* New folder button + inline input */}
            {!scoped && isSuperuser && (
              showNewFolder ? (
                <div className="flex items-center gap-1 px-2 py-1.5">
                  <input
                    autoFocus
                    value={newFolderName}
                    onChange={e => setNewFolderName(e.target.value)}
                    onKeyDown={e => { if (e.key === "Enter") handleCreateFolder(); if (e.key === "Escape") setShowNewFolder(false); }}
                    placeholder="Имя папки..."
                    className="flex-1 min-w-0 text-xs border border-border-main rounded px-2 py-1 focus:outline-none focus:ring-1 focus:ring-primary/30"
                  />
                  <button onClick={handleCreateFolder} className="p-1 text-green-600 hover:bg-green-50 rounded" title="Создать">
                    <CircleCheck className="w-3.5 h-3.5" />
                  </button>
                  <button onClick={() => setShowNewFolder(false)} className="p-1 text-text-muted hover:bg-bg-subtle rounded" title="Отмена">
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : (
                <button onClick={() => setShowNewFolder(true)}
                  className="flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] text-text-muted hover:text-primary hover:bg-[var(--color-active-bg)]/50 rounded-lg transition-colors">
                  <FolderPlus className="w-3.5 h-3.5" /> Новая папка
                </button>
              )
            )}

            {/* Root-level alerts (no folder) */}
            {!scoped && sortByPref(scripts.filter(s => !s.folder_id)).map(s => renderRow(s, false))}

            {/* Folders */}
            {!scoped && folders.map(folder => {
              const isOpen = openFolders.has(folder.id);
              const folderScripts = sortByPref(scripts.filter(s => s.folder_id === folder.id));
              const hasActive = folderScripts.some(s => {
                const sess = sessions[s.id];
                return sess?.kernelAlive || sess?.schedActive;
              });

              return (
                <div key={folder.id}>
                  {/* Folder header */}
                  <div className="group flex items-center gap-1.5 px-2 py-1.5 rounded-lg cursor-pointer hover:bg-bg-subtle transition-colors"
                    onClick={() => toggleFolder(folder.id)}>
                    <ChevronRight className={`w-3 h-3 text-text-muted transition-transform ${isOpen ? "rotate-90" : ""}`} />
                    {isOpen
                      ? <FolderOpen className={`w-4 h-4 flex-shrink-0 ${hasActive ? "text-green-600" : "text-amber-500"}`} />
                      : <FolderClosed className={`w-4 h-4 flex-shrink-0 ${hasActive ? "text-green-600" : "text-amber-500"}`} />}

                    {renamingFolder === folder.id ? (
                      <input
                        autoFocus
                        value={renameValue}
                        onChange={e => setRenameValue(e.target.value)}
                        onKeyDown={e => { if (e.key === "Enter") handleRenameFolder(folder.id); if (e.key === "Escape") setRenamingFolder(null); }}
                        onBlur={() => handleRenameFolder(folder.id)}
                        onClick={e => e.stopPropagation()}
                        className="flex-1 min-w-0 text-xs font-medium border border-primary/30 rounded px-1.5 py-0.5 focus:outline-none focus:ring-1 focus:ring-primary/30"
                      />
                    ) : (
                      <span className="flex-1 min-w-0 text-xs font-semibold text-text-main truncate">{folder.name}</span>
                    )}

                    {hasActive && <span className="w-2 h-2 rounded-full bg-green-500 animate-pulse flex-shrink-0" />}
                    <span className="text-[10px] text-text-muted/50">{folderScripts.length}</span>

                    {/* Run all scripts in folder */}
                    {folderScripts.length > 0 && (
                      <button
                        onClick={e => { e.stopPropagation(); runFolderScripts(folder.id); }}
                        className="p-0.5 rounded text-green-600 hover:bg-green-50 flex-shrink-0 opacity-0 group-hover:opacity-100 transition-opacity"
                        title="Запустить все скрипты в папке"
                      >
                        <Play className="w-3 h-3" />
                      </button>
                    )}

                    {isSuperuser && renamingFolder !== folder.id && (
                      <div className="hidden group-hover:flex items-center gap-0.5 flex-shrink-0">
                        <button onClick={e => { e.stopPropagation(); setRenamingFolder(folder.id); setRenameValue(folder.name); }}
                          className="p-0.5 rounded text-text-muted hover:text-primary hover:bg-[var(--color-active-bg)]" title="Переименовать">
                          <Pencil className="w-2.5 h-2.5" />
                        </button>
                        <button onClick={e => { e.stopPropagation(); handleDeleteFolder(folder.id); }}
                          className="p-0.5 rounded text-text-muted hover:text-red-500 hover:bg-red-50" title="Удалить папку">
                          <Trash2 className="w-2.5 h-2.5" />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Folder children */}
                  {isOpen && (
                    <div className="ml-3 pl-2 border-l border-border-main/50 flex flex-col gap-0.5 mt-0.5 mb-1">
                      {folderScripts.length === 0 && (
                        <p className="text-[10px] text-text-muted/50 px-2 py-1 italic">Пусто</p>
                      )}
                      {folderScripts.map(s => renderRow(s, true))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <ColumnResizer onDrag={dragList} title="Ширина списка алертов" />

          {/* Main area — grid во fr, чтобы обе колонки сжимались вместе с окном:
              на flex с процентной шириной и flex-shrink-0 правая колонка вылезала
              за край, когда список алертов растягивали. */}
          {selected ? (
            <div className="flex-1 min-w-0 grid"
              style={{ gridTemplateColumns: `minmax(0, ${splitPct}fr) auto minmax(0, ${100 - splitPct}fr)` }}>

              {/* Left: kernel + params + notebook preview */}
              <div className="min-w-0 bg-bg-card border border-border-main rounded-xl p-5 overflow-y-auto scrollbar-thin flex flex-col gap-4">

                {/* Kernel status */}
                <div className={`flex items-center gap-3 rounded-xl px-4 py-3 border ${
                  kernelAlive ? "bg-green-50 border-green-200" : "bg-bg-subtle border-border-main"}`}>
                  <div className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${
                    kernelConnecting ? "bg-amber-400 animate-pulse" :
                    kernelAlive      ? "bg-green-500 animate-pulse" : "bg-bg-muted"}`} />
                  <div className="flex-1 min-w-0">
                    <p className={`text-xs font-semibold ${kernelAlive ? "text-green-700" : "text-text-muted"}`}>
                      {kernelConnecting ? "Подключение..." : kernelAlive ? "Ядро активно" : "Ядро не подключено"}
                    </p>
                    {kernelAlive && (
                      <p className="text-[10px] text-green-600/70">
                        Init: {initCount} яч. · Loop: {loopCount} яч.
                      </p>
                    )}
                  </div>
                  {kernelAlive ? (
                    <button onClick={disconnectKernel}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-red-200 text-red-600 hover:bg-red-50 transition-colors flex-shrink-0">
                      <WifiOff className="w-3.5 h-3.5" /> Отключить
                    </button>
                  ) : (
                    <button onClick={connectKernel} disabled={kernelConnecting}
                      className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-primary text-white hover:bg-primary-dark transition-colors disabled:opacity-50 flex-shrink-0">
                      {kernelConnecting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Wifi className="w-3.5 h-3.5" />}
                      Подключить
                    </button>
                  )}
                </div>

                {/* Мультискрипт: переключатель веток. Смена ветки перезапускает ядро — переменные веток не смешиваются */}
                {selBranches.length > 0 && (
                  <div>
                    <p className={`${LABEL_CLS} flex items-center gap-1.5`}>
                      <GitBranch className="w-3.5 h-3.5" /> Ветка скрипта
                      <span className="normal-case font-normal text-text-muted/70">· {selBranches.length}</span>
                    </p>
                    {/* Выпадающий список: веток бывает и десяток — кнопки в ряд не помещаются */}
                    <Select aria-label="Ветка скрипта" value={branchId ?? ""} disabled={executing || kernelConnecting}
                      onChange={v => void setBranch(v)}>
                      {selBranches.map(b => <option key={b.id} value={b.id}>{b.name || "без имени"}</option>)}
                    </Select>
                    <RouteStrip cells={selected?.notebook ?? []} lanes={selBranches} laneId={branchId} />
                    {kernelAlive && <p className="mt-1 text-[11px] text-text-muted">Смена ветки перезапустит ядро.</p>}
                  </div>
                )}

                {/* Переключатель показывается только когда у скрипта есть оба вида
                    параметров — иначе он был бы лишним элементом. */}
                {runFieldParams.length > 0 && runJsonParams.length > 0 && (
                  <div className="flex gap-1.5">
                    {([["fields", "Поля", runFieldParams], ["json", "JSON", runJsonParams]] as const).map(([id, label, list]) => {
                      const unfilled = missingParams(list, values).length;
                      return (
                        <button key={id} onClick={() => setParamTab(id)}
                          className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-all ${
                            paramTab === id
                              ? "border-primary bg-[var(--color-active-bg)] text-primary"
                              : "border-border-main text-text-muted hover:border-primary/40"}`}>
                          {label}
                          <span className="text-[10px] text-text-muted/70">{list.length}</span>
                          {unfilled > 0 && <span className="w-1.5 h-1.5 rounded-full bg-amber-500" title={`${unfilled} не заполнено`} />}
                        </button>
                      );
                    })}
                  </div>
                )}

                {/* Dynamic param inputs — typed.
                    Значение больше не подменяется образцом (p.placeholder): образец
                    показывается серой подсказкой внутри поля, а пустое поле остаётся
                    пустым и блокирует запуск. */}
                {visibleRunParams.map(p => {
                  // JSON-тело необязательно: пустое поле = работает генерация скрипта,
                  // поэтому пометку «не заполнено» на него не вешаем.
                  const isMissing = !!p.placeholder && !p.optional && !isJsonParam(p) && !(values[p.id] ?? "").trim();
                  return (
                    <div key={p.id}>
                      <label className={LABEL_CLS}>
                        {p.label || p.code_key || "Параметр"}
                        {p.code_key && <span className="ml-1.5 normal-case font-mono font-normal text-text-muted/70">.{p.code_key}</span>}
                        <span className="ml-1.5 normal-case font-normal text-text-muted/50">({FIELD_TYPE_LABELS[p.field_type || "text"]})</span>
                        {p.optional && <span className="ml-1.5 normal-case font-normal text-text-muted/50">· необязательно</span>}
                        {isMissing && <span className="ml-1.5 normal-case font-normal text-amber-600 dark:text-amber-400">— не заполнено</span>}
                      </label>
                      <ParamInput
                        param={p}
                        value={values[p.id] ?? ""}
                        onChange={v => setValues(prev => ({ ...prev, [p.id]: v }))}
                      />
                    </div>
                  );
                })}

              </div>

              <ColumnResizer onDrag={dragSplit} title="Соотношение колонок" />

              {/* Right: output console + scheduler */}
              <div className="min-w-0 bg-bg-card border border-border-main rounded-xl p-5 flex flex-col gap-3 overflow-hidden">

                <KernelChat output={output} executing={executing} onClear={clearOutput} />

                {/* Scheduling */}
                <div className="border-t border-border-main pt-3 flex-shrink-0 space-y-2.5">
                  <div className="flex items-center gap-2">
                    <Timer className="w-3.5 h-3.5 text-text-muted" />
                    <span className="text-xs font-semibold text-text-muted uppercase tracking-wide">Режим</span>
                    <div className="flex gap-1.5 ml-auto">
                      {(["once", "periodic"] as const).map(m => (
                        <button key={m} onClick={() => { setSchedMode(m); if (m === "once") stopSchedule(); }}
                          className={`px-3 py-1 rounded-lg text-xs font-medium border transition-all ${
                            schedMode === m ? "border-primary bg-[var(--color-active-bg)] text-primary" : "border-border-main text-text-muted hover:border-primary/40"}`}>
                          {m === "once" ? "Разовая" : "Периодическая"}
                        </button>
                      ))}
                    </div>
                  </div>

                  {schedMode === "periodic" && (
                    <>
                      <div className="flex flex-wrap gap-1.5">
                        {FREQS.map(f => (
                          <button key={f.secs} onClick={() => setSchedFreq(f.secs)}
                            className={`px-2.5 py-1 rounded-lg text-xs font-medium border transition-all ${
                              schedFreq === f.secs ? "border-primary bg-[var(--color-active-bg)] text-primary" : "border-border-main text-text-muted hover:border-primary/40"}`}>
                            {f.label}
                          </button>
                        ))}
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <span className="text-[10px] text-text-muted mb-1 block font-medium uppercase tracking-wide">С</span>
                          <input type="datetime-local" value={schedFrom} onChange={e => setSchedFrom(e.target.value)} className={`${INPUT_CLS} text-xs py-1.5`} />
                        </div>
                        <div>
                          <span className="text-[10px] text-text-muted mb-1 block font-medium uppercase tracking-wide">По</span>
                          <input type="datetime-local" value={schedTo} onChange={e => setSchedTo(e.target.value)} className={`${INPUT_CLS} text-xs py-1.5`} />
                        </div>
                      </div>
                      {(schedActive || schedCount > 0) && (
                        <div className={`flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-medium ${
                          schedActive ? "bg-green-50 text-green-700 border border-green-200" : "bg-bg-subtle text-text-muted border border-border-main"}`}>
                          {schedActive && <div className="w-2 h-2 rounded-full bg-green-500 animate-pulse flex-shrink-0" />}
                          {schedActive
                            ? `Работает · каждые ${freqLabel}${schedTo ? ` · до ${new Date(schedTo).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}` : ""} · выполнено: ${schedCount}`
                            : `Остановлено · выполнено: ${schedCount}`}
                        </div>
                      )}
                    </>
                  )}
                </div>

                {/* Action buttons */}
                <div className="flex items-center gap-2 flex-shrink-0">
                  <button onClick={() => { stopSchedule(); }} disabled={!schedActive}
                    className="flex items-center gap-1.5 text-sm px-3 py-1.5 border border-border-main rounded-lg text-text-muted hover:bg-bg-subtle disabled:opacity-30 transition-all">
                    <RotateCcw className="w-3.5 h-3.5" /> Сброс
                  </button>

                  <div className="ml-auto">
                    {!kernelAlive ? (
                      <button disabled className="flex items-center gap-2 px-3 py-1.5 bg-gray-200 text-text-muted rounded-lg text-sm font-semibold cursor-not-allowed">
                        <Wifi className="w-4 h-4" /> Подключите ядро
                      </button>
                    ) : missing.length > 0 ? (
                      <button disabled
                        title={`Заполните: ${missing.map(p => p.label || p.code_key || "без названия").join(", ")}`}
                        className="flex items-center gap-2 px-3 py-1.5 bg-gray-200 text-text-muted rounded-lg text-sm font-semibold cursor-not-allowed dark:bg-bg-muted">
                        <Play className="w-4 h-4" /> Заполните параметры ({missing.length})
                      </button>
                    ) : schedMode === "once" ? (
                      <button onClick={() => doExecuteCore()} disabled={executing}
                        className="flex items-center gap-2 px-3 py-1.5 bg-primary text-white rounded-lg text-sm font-semibold hover:bg-primary-dark disabled:opacity-40 shadow-sm">
                        {executing ? <><Loader2 className="w-4 h-4 animate-spin" /> Выполняю...</> : <><Play className="w-4 h-4 fill-current" /> Запустить</>}
                      </button>
                    ) : schedActive ? (
                      <button onClick={stopSchedule}
                        className="flex items-center gap-2 px-3 py-1.5 bg-red-500 text-white rounded-lg text-sm font-semibold hover:bg-red-600 shadow-sm">
                        <Square className="w-4 h-4 fill-current" /> Остановить
                      </button>
                    ) : (
                      <button onClick={() => startSchedule(schedFreq)} disabled={executing}
                        className="flex items-center gap-2 px-3 py-1.5 bg-green-600 text-white rounded-lg text-sm font-semibold hover:bg-green-700 disabled:opacity-40 shadow-sm">
                        <Play className="w-4 h-4 fill-current" /> Запустить · {freqLabel}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex-1 flex items-center justify-center text-text-muted">
              <p className="text-sm">Выберите алерт из списка</p>
            </div>
          )}
        </div>
      )}

      {showModal && (
        <ScriptModal
          initial={editScript}
          initialJob={editJob}
          folders={folders}
          defaultFolderId={scoped ? folderId : undefined}
          onSave={handleModalSave}
          onJobSaved={handleJobSaved}
          onClose={() => { setShowModal(false); setEditScript(null); setEditJob(null); }}
        />
      )}
    </div>
  );
}
