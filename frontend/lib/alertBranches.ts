/**
 * Мультискрипт: ветки — постоянные «линии маршрута» (script.branches). Блок с lane принадлежит ветке, без lane — общий.
 * Блокнот плоский и читается сверху вниз, поэтому участки чередуются сколько угодно: общий → ветки → общий шаг → снова
 * ветки… Запуск ветки = общие блоки + её блоки по порядку. Тот же разбор — в backend/api/alerts.py (run_cells).
 */
import type { AlertScript, DynamicParam, NotebookCell, ScriptBranch } from "@/lib/api";

/** Участок схемы: общий (индексы блоков) или ветвление (индексы блоков каждой ветки). */
export type Stage =
  | { kind: "common"; cells: number[] }
  | { kind: "branch"; start: number; end: number; byLane: Record<string, number[]> };

export function stagesOf(cells: NotebookCell[], lanes: ScriptBranch[]): Stage[] {
  const known = new Set(lanes.map(l => l.id));
  const out: Stage[] = [];
  cells.forEach((c, i) => {
    const lane = c.lane && known.has(c.lane) ? c.lane : null;
    const last = out[out.length - 1];
    if (!lane) {
      if (last?.kind === "common") last.cells.push(i); else out.push({ kind: "common", cells: [i] });
      return;
    }
    if (last?.kind === "branch") { (last.byLane[lane] ??= []).push(i); last.end = i + 1; }
    else out.push({ kind: "branch", start: i, end: i + 1, byLane: { [lane]: [i] } });
  });
  return out;
}

export const branchesOf = (script: Pick<AlertScript, "branches">): ScriptBranch[] => script.branches ?? [];

/** Ветка для запуска: выбранная, если она ещё есть, иначе первая; null — у скрипта нет веток. */
export function resolveBranch(script: Pick<AlertScript, "branches">, wanted?: string | null): string | null {
  const bs = branchesOf(script);
  if (!bs.length) return null;
  return bs.some(b => b.id === wanted) ? wanted! : bs[0].id;
}

/** Блоки, которые выполняет ветка: общие и её собственные, по порядку; без веток — весь блокнот. */
export function runCells(cells: NotebookCell[], lane: string | null): NotebookCell[] {
  return cells.filter(c => !c.lane || c.lane === lane);
}

/** Поля запуска ветки; без веток — поля скрипта. */
export function runParams(script: Pick<AlertScript, "branches" | "dynamic_params" | "branch_params">, lane: string | null): DynamicParam[] {
  const id = resolveBranch(script, lane);
  if (!id) return script.dynamic_params ?? [];
  return script.branch_params?.[id] ?? [];
}

/** Почему ветки нельзя сохранить — те же правила, что на сервере. */
export function branchProblems(lanes: ScriptBranch[], cells: NotebookCell[]): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  for (const l of lanes) {
    const name = l.name.trim();
    if (!name) problems.push("У каждой ветки должно быть имя");
    else if (names.has(name.toLocaleLowerCase("ru"))) problems.push(`Имя ветки «${name}» повторяется`);
    names.add(name.toLocaleLowerCase("ru"));
  }
  const ids = new Set(lanes.map(l => l.id));
  if (cells.some(c => c.lane && !ids.has(c.lane))) problems.push("Блок относится к удалённой ветке");
  return [...new Set(problems)];
}

/** Цвета линий — как на схеме метро; номер линии = позиция ветки. */
export const LANE_COLORS = [
  "#7c3aed", "#0284c7", "#059669", "#d97706", "#e11d48", "#4f46e5", "#0d9488", "#ea580c", "#c026d3", "#65a30d",
] as const;
export const laneColor = (index: number) => LANE_COLORS[index % LANE_COLORS.length];

export const newLaneId = () => `lane-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/** Копия полей с новыми id — у каждой ветки свой набор, значения при запуске не смешиваются. */
export const cloneParams = (params: DynamicParam[]): DynamicParam[] =>
  params.map(p => ({ ...p, options: [...(p.options ?? [])], id: `param-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` }));
