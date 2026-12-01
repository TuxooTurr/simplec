"use client";

/**
 * Редактор блокнота алерта в виде схемы маршрутов (мультискрипт).
 *
 * Скрипт читается сверху вниз. Общие блоки стоят на основной линии. «⑂ Разветвить» разводит её на ветки — цветные линии,
 * как на схеме метро; у каждой ветки на участке свои блоки («станции»). «Сойтись в общий шаг» сводит линии обратно, после
 * общего шага можно снова разветвиться — на те же ветки. Ветки постоянные: имя, порядок и цвет у ветки одни на весь
 * скрипт. Данные — плоский список ячеек: lane у блока = ветка (см. lib/alertBranches).
 */

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlignLeft, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Code, GitBranch, GitMerge, Loader2,
  Maximize2, Minimize2, Plus, Sparkles, Trophy, Upload, X,
} from "lucide-react";
import { parseNotebook, type NotebookCell, type ScriptBranch } from "@/lib/api";
import { branchProblems, laneColor, newLaneId, runCells, stagesOf, type Stage } from "@/lib/alertBranches";

export const CELL_TYPES = {
  markdown: { label: "Markdown", color: "bg-blue-100 text-blue-700 hover:bg-blue-200",   border: "border-blue-200" },
  init:     { label: "Init",     color: "bg-green-100 text-green-700 hover:bg-green-200", border: "border-green-200" },
  loop:     { label: "Loop",     color: "bg-amber-100 text-amber-700 hover:bg-amber-200", border: "border-amber-200" },
} as const;

export type EditableCellType = "markdown" | "init" | "loop";

export function normType(t: string): EditableCellType {
  if (t === "loop") return "loop";
  if (t === "markdown") return "markdown";
  return "init";
}

export function newCell(type: EditableCellType, lane?: string): NotebookCell {
  return { id: `cell-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, type, source: "", ...(lane ? { lane } : {}) };
}

/** Участок ветки для ИИ: какие блоки ветки заменить и куда вставить ответ. */
export interface LaneStageRef { ids: string[]; beforeId: string | null }

// Геометрия схемы: линия идёт по центру «желоба» слева от блоков; колонки веток фиксированной ширины — так линии
// развилки и схождения рисуются точно в центр каждой колонки.
const RAIL_X = 14;
const COL = 400;
const GAP = 16;
const LINK_H = 44;
const MAIN = "#64748b";

const isCode = (c: NotebookCell) => c.type !== "markdown" && !!c.source.trim();

/** Изогнутая линия от (x1, 0) до (x2, h) — развилка или схождение. */
const curve = (x1: number, x2: number, h: number) => `M ${x1} 0 C ${x1} ${h * 0.55}, ${x2} ${h * 0.45}, ${x2} ${h}`;

function Links({ lanes, mode, animKey }: { lanes: ScriptBranch[]; mode: "fork" | "merge"; animKey: string }) {
  const width = lanes.length * (COL + GAP);
  return (
    <svg width={width} height={LINK_H} className="block overflow-visible" aria-hidden>
      {lanes.map((l, i) => {
        const x = i * (COL + GAP) + RAIL_X;
        const d = mode === "fork" ? curve(RAIL_X, x, LINK_H) : curve(x, RAIL_X, LINK_H);
        return (
          <path key={`${animKey}-${l.id}`} d={d} pathLength={1} className="flow-draw" fill="none"
            stroke={laneColor(i)} strokeWidth={3} strokeLinecap="round" style={{ animationDelay: `${i * 70}ms` }} />
        );
      })}
    </svg>
  );
}

/** Вертикальная линия участка — фоном за блоками. */
const RailLine = ({ color, dashed }: { color: string; dashed?: boolean }) => (
  <span aria-hidden className="absolute top-0 bottom-0 w-[3px] rounded-full"
    style={{ left: RAIL_X - 1.5, background: dashed ? `repeating-linear-gradient(${color} 0 6px, transparent 6px 11px)` : color }} />
);

/** Станция на линии — у каждого блока. */
const Station = ({ color, hollow }: { color: string; hollow?: boolean }) => (
  <svg width={28} height={28} className="absolute top-1 left-0" aria-hidden>
    <circle cx={RAIL_X} cy={14} r={6.5} className="flow-station" fill={hollow ? "var(--color-bg-card, #fff)" : color}
      stroke={color} strokeWidth={3} />
  </svg>
);

export default function ScriptFlowEditor({ cells, lanes, onChange, onAi, onLaneAdded, activeLane, onSelectLane }: {
  cells: NotebookCell[];
  lanes: ScriptBranch[];
  /** Ветка, чьи поля сейчас редактируются, — подсвечена; клик по колонке или карточке выбирает ветку. */
  activeLane?: string | null;
  onSelectLane?: (laneId: string) => void;
  onChange: (cells: NotebookCell[], lanes: ScriptBranch[]) => void;
  /** ✨ у ветки на участке — ИИ-генератор для этого участка ветки. */
  onAi?: (laneId: string, stage: LaneStageRef) => void;
  /** Появилась ветка — окно раскрывается во всю ширину. */
  onLaneAdded?: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<"editor" | "upload">("editor");
  const [uploading, setUploading] = useState(false);
  const [uploadErr, setUploadErr] = useState("");
  const [fullscreenId, setFullscreenId] = useState<string | null>(null);
  const [cellRows, setCellRows] = useState(6);
  const [focusLane, setFocusLane] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const stages = useMemo(() => stagesOf(cells, lanes), [cells, lanes]);
  const problems = branchProblems(lanes, cells);
  const fullscreenCell = fullscreenId ? cells.find(c => c.id === fullscreenId) ?? null : null;
  const set = (next: NotebookCell[], nextLanes: ScriptBranch[] = lanes) => onChange(next, nextLanes);
  const insertAt = (at: number, added: NotebookCell[]) => set([...cells.slice(0, at), ...added, ...cells.slice(at)]);

  // Новая ветка — показать её: прокрутить ленту к колонке и поставить курсор в имя.
  useEffect(() => {
    if (!focusLane) return;
    // Ветка видна на всех участках — показываем колонку, где у неё появился блок.
    const all = [...(rootRef.current?.querySelectorAll<HTMLElement>(`[data-lane="${focusLane}"]`) ?? [])];
    const el = all.find(x => x.querySelector("textarea")) ?? all[0];
    el?.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" });
    el?.querySelector<HTMLInputElement>("input")?.focus();
  }, [focusLane, lanes.length]);

  // ── Операции над схемой ──────────────────────────────────────────────────
  /** Разветвить перед позицией at: веток нет — две новые, есть — по пустому блоку каждой ветке. */
  const forkAt = (at: number) => {
    if (!lanes.length) {
      const a = { id: newLaneId(), name: "" }, b = { id: newLaneId(), name: "" };
      onChange([...cells.slice(0, at), newCell("init", a.id), newCell("init", b.id), ...cells.slice(at)], [a, b]);
      setFocusLane(a.id); onLaneAdded?.();
      return;
    }
    insertAt(at, lanes.map(l => newCell("init", l.id)));
  };
  /** Можно ли разветвиться перед позицией at: следом не должен идти участок веток (иначе он бы просто расширился). */
  const canForkAt = (at: number) => !cells[at]?.lane;
  const mergeAfter = (stage: Extract<Stage, { kind: "branch" }>) => insertAt(stage.end, [newCell("init")]);
  const addLane = (stage: Extract<Stage, { kind: "branch" }>) => {
    const lane = { id: newLaneId(), name: "" };
    onChange([...cells.slice(0, stage.end), newCell("init", lane.id), ...cells.slice(stage.end)], [...lanes, lane]);
    setFocusLane(lane.id); onLaneAdded?.();
  };
  const renameLane = (id: string, name: string) => set(cells, lanes.map(l => (l.id === id ? { ...l, name } : l)));
  const moveLane = (id: string, dir: -1 | 1) => {
    const i = lanes.findIndex(l => l.id === id), j = i + dir;
    if (i < 0 || j < 0 || j >= lanes.length) return;
    const next = [...lanes]; [next[i], next[j]] = [next[j], next[i]];
    set(cells, next);
  };
  const deleteLane = (id: string) => {
    const lane = lanes.find(l => l.id === id);
    const own = cells.filter(c => c.lane === id);
    if (own.some(c => c.source.trim()) && !confirm(`Удалить ветку «${lane?.name || "без имени"}» и все её блоки (${own.length})?`)) return;
    set(cells.filter(c => c.lane !== id), lanes.filter(l => l.id !== id));
  };
  const addToLane = (stage: Extract<Stage, { kind: "branch" }>, laneId: string, type: EditableCellType) => {
    const own = stage.byLane[laneId] ?? [];
    insertAt(own.length ? own[own.length - 1] + 1 : stage.end, [newCell(type, laneId)]);
  };
  const addCommon = (after: number, type: EditableCellType) => insertAt(after + 1, [newCell(type)]);
  const updateSrc = (id: string, source: string) => set(cells.map(c => (c.id === id ? { ...c, source } : c)));
  const removeCell = (id: string) => set(cells.filter(c => c.id !== id));
  const cycleType = (id: string) => {
    const order: EditableCellType[] = ["markdown", "init", "loop"];
    set(cells.map(c => (c.id === id ? { ...c, type: order[(order.indexOf(normType(c.type)) + 1) % order.length] } : c)));
  };
  /** Поменять блок с соседним в своей группе (общий участок или ветка на участке). */
  const swap = (group: number[], pos: number, dir: -1 | 1) => {
    const a = group[pos], b = group[pos + dir];
    if (a === undefined || b === undefined) return;
    const next = [...cells]; [next[a], next[b]] = [next[b], next[a]];
    set(next);
  };

  const handleUpload = async (file: File) => {
    setUploading(true); setUploadErr("");
    try {
      const res = await parseNotebook(file);
      set(res.cells.map(c => ({ ...c, type: normType(c.type) })), []);
      setTab("editor");
    } catch (e) { setUploadErr(String(e)); }
    finally { setUploading(false); }
  };

  // ── Блок ─────────────────────────────────────────────────────────────────
  const renderCell = (idx: number, group: number[], pos: number, color: string, side?: React.ReactNode) => {
    const cell = cells[idx];
    const t = normType(cell.type);
    const cfg = CELL_TYPES[t];
    return (
      <div key={cell.id} className="relative flex items-start gap-1 pl-8 pb-2 flow-rise">
        <Station color={color} hollow={!cell.source.trim()} />
        <div className={`flex-1 min-w-0 border rounded-lg overflow-hidden bg-bg-card shadow-sm ${cfg.border}`}>
          <div className={`flex items-center gap-1.5 px-2 py-1 border-b ${cfg.border} bg-bg-card/60`}>
            <button type="button" onClick={() => cycleType(cell.id)} title="Сменить тип (Markdown → Init → Loop)"
              className={`flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold transition-colors ${cfg.color}`}>
              {t === "markdown" ? <AlignLeft className="w-2.5 h-2.5" /> : <Code className="w-2.5 h-2.5" />}{cfg.label}
            </button>
            {t === "init" && <span className="text-[9px] text-green-600 bg-green-50 px-1.5 py-0.5 rounded-full">однократно</span>}
            {t === "loop" && <span className="text-[9px] text-amber-600 bg-amber-50 px-1.5 py-0.5 rounded-full">циклично</span>}
            <span className="ml-auto text-[10px] text-text-muted/50">#{idx + 1}</span>
            <button type="button" onClick={() => setFullscreenId(cell.id)} title="Развернуть на весь экран" aria-label="Развернуть блок"
              className="p-0.5 text-text-muted hover:text-primary"><Maximize2 className="w-3 h-3" /></button>
            <button type="button" onClick={() => swap(group, pos, -1)} disabled={pos === 0} aria-label="Блок выше"
              className="p-0.5 text-text-muted hover:text-text-main disabled:opacity-20"><ChevronUp className="w-3 h-3" /></button>
            <button type="button" onClick={() => swap(group, pos, 1)} disabled={pos === group.length - 1} aria-label="Блок ниже"
              className="p-0.5 text-text-muted hover:text-text-main disabled:opacity-20"><ChevronDown className="w-3 h-3" /></button>
            <button type="button" onClick={() => removeCell(cell.id)} aria-label="Удалить блок"
              className="p-0.5 text-text-muted hover:text-red-500"><X className="w-3 h-3" /></button>
          </div>
          <textarea value={cell.source} onChange={e => updateSrc(cell.id, e.target.value)} spellCheck={false}
            rows={t === "markdown" ? Math.max(3, Math.round(cellRows / 2)) : cellRows}
            placeholder={t === "markdown" ? "# Заголовок\n\nТекст описания..."
              : t === "init" ? "# Один раз при запуске\nfrom kafka import KafkaProducer\nproducer = KafkaProducer(...)"
              : "# Каждый тик планировщика\nproducer.send('topic', value=b'...')"}
            className="w-full px-3 py-2 text-xs font-mono resize-y bg-transparent focus:outline-none" />
        </div>
        {side}
      </div>
    );
  };

  const addButtons = (onAdd: (t: EditableCellType) => void, extra?: React.ReactNode) => (
    <div className="flex flex-wrap items-center gap-1.5">
      {(["init", "loop", "markdown"] as const).map(t => (
        <button key={t} type="button" onClick={() => onAdd(t)}
          className="flex items-center gap-0.5 px-2 py-1 rounded-md border border-dashed border-border-main text-[11px] text-text-muted hover:text-primary hover:border-primary/40">
          <Plus className="w-3 h-3" /> {CELL_TYPES[t].label}</button>
      ))}
      {extra}
    </div>
  );

  const forkButton = (at: number, label = "Разветвить здесь") => (
    <button type="button" onClick={() => forkAt(at)}
      title={lanes.length ? `Новый участок: у каждой из ${lanes.length} веток свои блоки` : "Скрипт разойдётся на две ветки — у каждой свои блоки и поля"}
      className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-violet-600 text-white text-[11px] font-semibold shadow-sm hover:bg-violet-700 active:scale-[0.97] transition">
      <GitBranch className="w-3 h-3" /> {label}</button>
  );

  // ── Участки ──────────────────────────────────────────────────────────────
  const renderCommon = (stage: Extract<Stage, { kind: "common" }>, k: number) => {
    const last = stage.cells[stage.cells.length - 1];
    return (
      <div key={`c-${k}-${stage.cells[0]}`} className="relative">
        <RailLine color={MAIN} />
        {stage.cells.map((idx, pos) => renderCell(idx, stage.cells, pos, MAIN,
          canForkAt(idx + 1) ? (
            <button type="button" onClick={() => forkAt(idx + 1)} aria-label={`Разветвить после блока #${idx + 1}`}
              title="Разветвить после этого блока"
              className="mt-1 flex-shrink-0 w-6 h-6 flex items-center justify-center rounded-full border border-dashed border-violet-300 text-violet-600 hover:bg-violet-50 hover:scale-110 transition dark:hover:bg-violet-950/40">
              <GitBranch className="w-3.5 h-3.5" /></button>
          ) : <span className="w-6 flex-shrink-0" />))}
        <div className="relative pl-8 pb-2">
          {addButtons(t => addCommon(last, t), canForkAt(last + 1) ? forkButton(last + 1) : null)}
        </div>
      </div>
    );
  };

  const renderBranch = (stage: Extract<Stage, { kind: "branch" }>, k: number) => {
    const prev = stages[k - 1], next = stages[k + 1];
    const animKey = `${k}-${lanes.length}`;
    return (
      <div key={`b-${k}-${stage.start}`} className="overflow-x-auto scrollbar-thin -mx-1 px-1 pb-1" role="group" aria-label={`Участок веток ${k + 1}`}>
        <div style={{ width: lanes.length * (COL + GAP) + 180 }}>
          {!prev && (
            <svg width={28} height={16} aria-hidden className="block">
              <circle cx={RAIL_X} cy={8} r={7} fill={MAIN} className="flow-station" /></svg>
          )}
          <Links lanes={lanes} mode="fork" animKey={`f${animKey}`} />
          <div className="flex items-stretch" style={{ gap: GAP }}>
            {lanes.map((lane, i) => {
              const color = laneColor(i);
              const own = stage.byLane[lane.id] ?? [];
              const empty = !lane.name.trim();
              const active = activeLane === lane.id;
              return (
                <section key={lane.id} data-lane={lane.id} aria-label={`Ветка ${lane.name || "без имени"}`} aria-current={active || undefined}
                  onPointerDown={() => onSelectLane?.(lane.id)} onFocus={() => onSelectLane?.(lane.id)}
                  title={active ? undefined : "Выбрать ветку — ниже откроются её поля"}
                  className="relative flex-shrink-0 rounded-xl pr-2 pt-0.5 pb-1 flow-rise transition-shadow duration-200"
                  style={{ width: COL, background: `color-mix(in srgb, ${color} ${active ? 12 : 6}%, transparent)`,
                    boxShadow: active ? `0 0 0 2px ${color}` : undefined }}>
                  <RailLine color={color} />
                  <div className="relative flex items-center gap-1.5 pb-2">
                    <span className="relative z-10 flex-shrink-0 w-7 h-7 rounded-full text-white text-xs font-bold flex items-center justify-center ring-4 ring-[var(--color-bg-card,#fff)] shadow"
                      style={{ background: color }} title={`Линия ${i + 1}`}>{i + 1}</span>
                    <input value={lane.name} onChange={e => renameLane(lane.id, e.target.value)} maxLength={80}
                      aria-label="Имя ветки" aria-invalid={empty} placeholder="Имя ветки (обязательно)"
                      className={`min-w-0 flex-1 rounded-md border bg-[var(--color-input-bg)] px-2 py-1 text-xs font-semibold text-text-main focus:outline-none focus:ring-2 focus:ring-primary/30 ${
                        empty ? "border-red-400" : "border-border-main"}`} />
                    {onAi && (
                      <button type="button" onClick={() => onAi(lane.id, { ids: own.map(x => cells[x].id), beforeId: cells[stage.end]?.id ?? null })}
                        title="ИИ-генератор: блоки этой ветки на этом участке" aria-label={`ИИ-генератор ветки ${lane.name || ""}`}
                        className="p-1 rounded text-primary hover:bg-primary/10"><Sparkles className="w-3.5 h-3.5" /></button>
                    )}
                    <button type="button" onClick={() => moveLane(lane.id, -1)} disabled={i === 0} aria-label="Ветку левее"
                      className="p-0.5 text-text-muted hover:text-text-main disabled:opacity-20"><ChevronLeft className="w-3.5 h-3.5" /></button>
                    <button type="button" onClick={() => moveLane(lane.id, 1)} disabled={i === lanes.length - 1} aria-label="Ветку правее"
                      className="p-0.5 text-text-muted hover:text-text-main disabled:opacity-20"><ChevronRight className="w-3.5 h-3.5" /></button>
                    <button type="button" onClick={() => deleteLane(lane.id)} aria-label={`Удалить ветку ${lane.name || ""}`}
                      title="Удалить ветку со всеми её блоками" className="p-0.5 text-text-muted hover:text-red-500"><X className="w-3.5 h-3.5" /></button>
                  </div>
                  {own.length === 0 && (
                    <p className="relative pl-8 pb-2 text-[11px] text-text-muted">На этом участке ветка едет без остановок.</p>
                  )}
                  {own.map((idx, pos) => renderCell(idx, own, pos, color))}
                  <div className="relative pl-8">{addButtons(t => addToLane(stage, lane.id, t))}</div>
                </section>
              );
            })}
            <button type="button" onClick={() => addLane(stage)} title="Новая ветка — появится на всех участках"
              className="flex-shrink-0 w-40 self-stretch flex flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed border-violet-200 text-xs font-medium text-violet-600 hover:bg-violet-50 hover:border-violet-400 transition dark:border-violet-900 dark:hover:bg-violet-950/30">
              <Plus className="w-5 h-5" /> Ветка</button>
          </div>
          {next ? <Links lanes={lanes} mode="merge" animKey={`m${animKey}`} /> : (
            <div className="pt-3">
              <button type="button" onClick={() => mergeAfter(stage)} title="Ветки сойдутся: следующие блоки выполнятся в каждой ветке"
                className="flex items-center gap-1 px-2.5 py-1 rounded-md bg-sky-600 text-white text-[11px] font-semibold shadow-sm hover:bg-sky-700 active:scale-[0.97] transition">
                <GitMerge className="w-3 h-3" /> Сойтись в общий шаг</button>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div ref={rootRef} className="border border-border-main rounded-xl overflow-hidden">
      <div className="flex items-center border-b border-border-main bg-bg-subtle">
        {(["editor", "upload"] as const).map(t => (
          <button key={t} type="button" onClick={() => setTab(t)}
            className={`flex items-center gap-1.5 px-4 py-2 text-xs font-medium transition-colors ${
              tab === t ? "text-primary border-b-2 border-primary bg-bg-card" : "text-text-muted hover:text-text-main"}`}>
            {t === "editor" ? <><AlignLeft className="w-3.5 h-3.5" /> Схема скрипта</> : <><Upload className="w-3.5 h-3.5" /> Загрузить .ipynb</>}
          </button>
        ))}
        {cells.length > 0 && (
          <div className="ml-auto mr-3 flex items-center gap-2">
            <span className="text-[10px] text-text-muted/70 hidden sm:inline">Высота полей</span>
            <input type="range" min={3} max={30} step={1} value={cellRows} onChange={e => setCellRows(Number(e.target.value))}
              title={`${cellRows} строк`} aria-label="Высота полей кода" className="w-20 accent-[var(--color-primary)] cursor-pointer" />
            <span className="text-xs text-text-muted">{cells.length} бл.</span>
          </div>
        )}
      </div>

      {tab === "editor" && (
        <div className="p-3 space-y-0">
          <RoutesBar cells={cells} lanes={lanes} activeLane={activeLane} onSelectLane={onSelectLane} />
          {problems.length > 0 && (
            <div role="alert" className="tone-danger rounded-lg px-3 py-2 mb-3 text-xs space-y-0.5">
              {problems.map(p => <p key={p}>• {p}</p>)}
            </div>
          )}
          {cells.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border-main px-4 py-6 text-center space-y-3">
              <p className="text-xs text-text-muted">Начните с общего блока — библиотеки и подключения — или сразу разветвите скрипт.</p>
              <div className="flex justify-center">{addButtons(t => set([newCell(t)]), forkButton(0, "Сразу разветвить"))}</div>
            </div>
          ) : (
            stages.map((st, k) => (st.kind === "common" ? renderCommon(st, k) : renderBranch(st, k)))
          )}
        </div>
      )}

      {tab === "upload" && (
        <div className="p-4">
          <input ref={fileRef} type="file" accept=".ipynb" className="hidden"
            onChange={e => { const f = e.target.files?.[0]; if (f) void handleUpload(f); if (fileRef.current) fileRef.current.value = ""; }} />
          <button type="button" onClick={() => fileRef.current?.click()} disabled={uploading}
            className="w-full flex flex-col items-center gap-2 py-8 border-2 border-dashed border-border-main rounded-xl text-text-muted hover:border-primary/50 hover:text-primary disabled:opacity-50 transition-all">
            {uploading
              ? <><Loader2 className="w-6 h-6 animate-spin" /><span className="text-sm">Парсим ноутбук...</span></>
              : <><Upload className="w-6 h-6" /><span className="text-sm font-medium">Нажмите чтобы выбрать .ipynb файл</span>
                <span className="text-xs">Ячейки code → Init{lanes.length ? " · ветки будут убраны" : ""}</span></>}
          </button>
          {uploadErr && <p className="mt-2 text-xs text-red-600 bg-red-50 rounded-lg px-3 py-2">{uploadErr}</p>}
        </div>
      )}

      {fullscreenCell && (
        <CellFullscreen cell={fullscreenCell} index={cells.findIndex(c => c.id === fullscreenCell.id) + 1}
          onChange={src => updateSrc(fullscreenCell.id, src)} onClose={() => setFullscreenId(null)} />
      )}
    </div>
  );
}

/**
 * «Маршруты»: у каждой ветки — номер линии, имя и число станций (блоков с кодом, которые она проходит). Ветка готова, когда
 * у неё есть имя и хотя бы одна своя станция. Все готовы — кубок.
 */
function RoutesBar({ cells, lanes, activeLane, onSelectLane }: {
  cells: NotebookCell[]; lanes: ScriptBranch[]; activeLane?: string | null; onSelectLane?: (id: string) => void;
}) {
  if (!lanes.length) {
    return cells.length ? (
      <p className="mb-3 flex items-center gap-1.5 text-[11px] text-text-muted">
        <GitBranch className="w-3 h-3 text-violet-500" /> Нажмите значок ветвления справа от блока или «Разветвить здесь» — скрипт разойдётся на ветки, у каждой свои блоки и поля.
      </p>
    ) : null;
  }
  const stats = lanes.map((l, i) => ({
    lane: l, color: laneColor(i), stations: runCells(cells, l.id).filter(isCode).length,
    ready: !!l.name.trim() && cells.some(c => c.lane === l.id && isCode(c)),
  }));
  const done = stats.filter(s => s.ready).length;
  const all = done === lanes.length;
  return (
    <div className="mb-3 rounded-xl border border-border-main bg-bg-subtle/60 px-3 py-2 space-y-2">
      <div className="flex items-center gap-2 text-[11px]">
        <span className="font-semibold uppercase tracking-wide text-text-muted">Маршруты</span>
        <div className="h-1.5 flex-1 max-w-48 rounded-full bg-bg-muted overflow-hidden" role="progressbar" aria-valuemin={0} aria-valuemax={lanes.length} aria-valuenow={done}
          aria-label="Готовые маршруты">
          <div className="h-full rounded-full bg-gradient-to-r from-violet-500 to-emerald-500 transition-all duration-500" style={{ width: `${(done / lanes.length) * 100}%` }} />
        </div>
        <span className={all ? "flex items-center gap-1 font-semibold text-emerald-600" : "text-text-muted"}>
          {all && <Trophy className="w-3.5 h-3.5" />}{all ? "Все маршруты готовы" : `Готово ${done} из ${lanes.length}`}
        </span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {stats.map((s, i) => (
          <button type="button" key={s.lane.id} onClick={() => onSelectLane?.(s.lane.id)} aria-pressed={activeLane === s.lane.id}
            className={`inline-flex items-center gap-1.5 rounded-full border bg-bg-card pl-0.5 pr-2 py-0.5 text-[11px] transition hover:-translate-y-px hover:shadow-sm ${s.ready ? "border-emerald-300" : "border-border-main"}`}
            style={activeLane === s.lane.id ? { boxShadow: `0 0 0 2px ${s.color}` } : undefined}
            title={`${s.ready ? "Готова: есть имя и свои блоки" : "Нужно имя и хотя бы один свой блок с кодом"} · клик — её поля`}>
            <span className="w-5 h-5 rounded-full text-white text-[10px] font-bold flex items-center justify-center" style={{ background: s.color }}>{i + 1}</span>
            <span className={s.lane.name.trim() ? "font-medium text-text-main" : "italic text-red-500"}>{s.lane.name.trim() || "без имени"}</span>
            <span className="text-text-muted">· {s.stations} ст.</span>
            {s.ready && <span className="text-emerald-600" aria-label="готова">✓</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Схема маршрута выбранной ветки на запуске: общие станции — серые, станции ветки — её цвета; по линии бежит ток.
 * Сразу видно, что выполнится и в каком порядке.
 */
export function RouteStrip({ cells, lanes, laneId }: { cells: NotebookCell[]; lanes: ScriptBranch[]; laneId: string | null }) {
  const i = lanes.findIndex(l => l.id === laneId);
  if (i < 0) return null;
  const color = laneColor(i);
  const route = runCells(cells, laneId).filter(c => c.type !== "markdown");
  const STEP = 22, R = 6, W = Math.max(route.length, 1) * STEP + 8;
  return (
    <div className="mt-2 overflow-x-auto scrollbar-thin">
      <svg width={W} height={22} role="img" aria-label={`Маршрут: ${route.length} блоков, из них своих — ${route.filter(c => c.lane).length}`}>
        <line x1={R + 2} y1={11} x2={W - R - 2} y2={11} stroke={color} strokeOpacity={0.25} strokeWidth={4} strokeLinecap="round" />
        <line x1={R + 2} y1={11} x2={W - R - 2} y2={11} stroke={color} strokeWidth={2} className="flow-current" />
        {route.map((c, k) => (
          <circle key={c.id} cx={R + 2 + k * STEP} cy={11} r={R} className="flow-station" style={{ animationDelay: `${k * 40}ms` }}
            fill={c.lane ? color : "var(--color-bg-card, #fff)"} stroke={c.lane ? color : MAIN} strokeWidth={2.5} />
        ))}
      </svg>
      <p className="text-[10px] text-text-muted">
        <span className="inline-block w-2 h-2 rounded-full border-2 align-middle mr-1" style={{ borderColor: MAIN }} />общие ·
        <span className="inline-block w-2 h-2 rounded-full align-middle mx-1" style={{ background: color }} />ветки
      </p>
    </div>
  );
}

/** Одна ячейка на весь экран — поверх модалки редактора (z выше, чем у неё). */
function CellFullscreen({ cell, index, onChange, onClose }: {
  cell: NotebookCell; index: number; onChange: (source: string) => void; onClose: () => void;
}) {
  const t = normType(cell.type);
  const cfg = CELL_TYPES[t];
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[60] bg-black/60 p-4 sm:p-8 animate-fade-in flex">
      <div className="bg-bg-card rounded-2xl shadow-2xl flex flex-col flex-1 min-h-0 overflow-hidden">
        <div className={`flex items-center gap-2 px-4 py-2.5 border-b ${cfg.border} bg-bg-subtle flex-shrink-0`}>
          <span className={`flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold ${cfg.color}`}>
            {t === "markdown" ? <AlignLeft className="w-2.5 h-2.5" /> : <Code className="w-2.5 h-2.5" />}{cfg.label}
          </span>
          <span className="text-xs text-text-muted">Блок #{index}</span>
          <span className="ml-auto text-[10px] text-text-muted/60 hidden sm:inline">Esc — свернуть</span>
          <button type="button" onClick={onClose} title="Свернуть" aria-label="Свернуть"
            className="p-1.5 rounded-lg text-text-muted hover:text-text-main hover:bg-bg-muted"><Minimize2 className="w-4 h-4" /></button>
        </div>
        <textarea value={cell.source} onChange={e => onChange(e.target.value)} autoFocus spellCheck={false}
          className="flex-1 min-h-0 w-full px-4 py-3 text-sm font-mono leading-relaxed resize-none bg-bg-card text-text-main focus:outline-none scrollbar-thin" />
      </div>
    </div>
  );
}
