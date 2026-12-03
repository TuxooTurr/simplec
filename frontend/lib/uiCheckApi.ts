/**
 * «Проверка UI» — клиент /api/ui-check: сценарии (с версиями), черновики из Zephyr/требований, снятие элементов
 * страницы и прогоны в SberBrowser через DevTools MCP. Все вызовы — с authHeaders() (через fetchJson).
 */

import { ApiRequestError, fetchJson } from "./api";
import { authHeaders } from "./authApi";

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "";
const P = "/api/ui-check";

export type UiAction =
  | "goto" | "click" | "fill" | "press_key" | "hover" | "wait_for"
  | "assert_text" | "assert_url" | "screenshot" | "check" | "todo";
export type LocatorKind = "text" | "testid" | "css" | "xpath";

export interface UiTarget { by: LocatorKind; value: string; role: string; index: number; exact: boolean }
export interface UiStep {
  action: UiAction; url: string; target: UiTarget | null; value: string; key: string; text: string; name: string;
  timeout_s: number; note: string; expected: string;
}
export interface UiChecks { console_levels_fail: string[]; network_status_fail_min: number; network_failed_fail: boolean; dom_min_nodes: number }
export interface UiSource { kind: "manual" | "zephyr" | "requirement" | "import"; ref: string; title: string }
export interface UiScenario {
  format: number; id: string; version: number; name: string; description: string; folder: string; base_url: string;
  viewport: { width: number; height: number }; steps: UiStep[]; checks: UiChecks; ignore: string[];
  on_fail: "stop" | "continue"; source: UiSource; author: string; created_at: string; updated_at: string;
}
export interface UiScenarioSummary {
  id: string; version: number; name: string; folder: string; description: string; base_url: string; updated_at: string;
  author: string; steps: number; todo: number; source: Partial<UiSource>;
}
export interface UiHealth {
  enabled: boolean; reason: string; mode: string; entry_exists: boolean; node: string; browser: string; demo: boolean;
  call_timeout: number; run_timeout: number;
  busy: { kind: "run" | "inspect"; label: string; owner: string; run_id: string | null } | null;
}
export interface UiProblem {
  severity: "high" | "medium"; kind: "network" | "console" | "step" | "assert" | "dom"; title: string; detail: string;
  step: number | null; screenshot: string; method: string; url: string; status: string; evidence: string[]; next_action: string;
}
export interface UiStepResult {
  index: number; action: UiAction; title: string; status: "ok" | "fail" | "error" | "skipped" | "pending";
  detail: string; screenshot: string; ms: number; note: string; expected: string;
}
export type UiVerdict = "PASS" | "FAIL" | "BLOCKED";
export interface UiReport {
  verdict: string; status: UiVerdict; blocked_reason: string;
  counts: { console: number; network: number; dom: string; steps_ok: number; steps_total: number };
  url: string; started_at: string; duration_s: number; scenario: { id: string; version: number; name: string };
  steps: UiStepResult[]; problems: UiProblem[]; ignored: { kind: string; text: string; pattern: string }[];
  limitations: string[]; checked: string[]; shots: string[];
}
export interface UiRun {
  run_id: string; scenario_id: string; scenario_version: number | null; scenario_name: string; inline: boolean; owner: string;
  started_at: string; duration_s: number | null; status: "queued" | "running" | "done" | "failed" | "cancelled";
  verdict: UiVerdict | ""; verdict_line?: string; counts: Partial<UiReport["counts"]>; url: string; detail: string;
  problems?: number; progress?: number; text?: string; seconds?: number; report?: UiReport | null;
}
export interface UiElement { role: string; name: string; interactive: boolean }
export interface UiInspect { url: string; elements: UiElement[]; total: number; screenshot: string }
export interface UiDraft { scenario: UiScenario; warnings: string[] }
interface UiJob<T> { kind: string; status: "running" | "done" | "error" | "cancelled" | "timeout"; progress: number; text: string; seconds: number; result?: T; detail?: string }

/** Действия шагов: подпись, подсказка и какие поля нужны — редактор рисует строку шага по этой таблице. */
export const ACTIONS: { id: UiAction; label: string; hint: string; fields: ("url" | "target" | "value" | "key" | "text" | "name" | "timeout")[] }[] = [
  { id: "goto", label: "Открыть адрес", hint: "Полный адрес или путь от базового (/builds)", fields: ["url", "timeout"] },
  { id: "click", label: "Нажать", hint: "Кнопка, ссылка, вкладка, пункт меню", fields: ["target"] },
  { id: "fill", label: "Ввести значение", hint: "Поле ввода или список: элемент + значение", fields: ["target", "value"] },
  { id: "press_key", label: "Нажать клавишу", hint: "Enter, Escape, Tab, Control+A…", fields: ["key"] },
  { id: "hover", label: "Навести курсор", hint: "Подсказка, выпадающее меню", fields: ["target"] },
  { id: "wait_for", label: "Дождаться текста", hint: "Ждёт появления текста на странице", fields: ["text", "timeout"] },
  { id: "assert_text", label: "Проверить текст", hint: "Текст уже есть на странице, иначе — находка", fields: ["text"] },
  { id: "assert_url", label: "Проверить адрес", hint: "Адрес страницы содержит фрагмент", fields: ["text"] },
  { id: "screenshot", label: "Скриншот", hint: "Снимок экрана в отчёт", fields: ["name"] },
  { id: "check", label: "Проверить консоль и сеть", hint: "Ошибки консоли, запросы ≥ порога, пустая страница", fields: [] },
  { id: "todo", label: "Уточнить шаг", hint: "Заготовка из Zephyr/требований — замените действием", fields: [] },
];
export const LOCATORS: { id: LocatorKind; label: string; placeholder: string }[] = [
  { id: "text", label: "Подпись", placeholder: "Текст кнопки, ссылки или поля" },
  { id: "testid", label: "data-testid", placeholder: "search-input" },
  { id: "css", label: "CSS", placeholder: "#search, .toolbar button" },
  { id: "xpath", label: "XPath", placeholder: "//button[@type='submit']" },
];

export const emptyTarget = (): UiTarget => ({ by: "text", value: "", role: "", index: 0, exact: false });
export const emptyStep = (action: UiAction = "click"): UiStep => ({
  action, url: "", target: ["click", "fill", "hover"].includes(action) ? emptyTarget() : null, value: "", key: "", text: "",
  name: "", timeout_s: 0, note: "", expected: "",
});
export function emptyScenario(name = "Новый сценарий"): UiScenario {
  return {
    format: 1, id: "", version: 1, name, description: "", folder: "", base_url: "", viewport: { width: 1440, height: 900 },
    steps: [emptyStep("goto")], checks: { console_levels_fail: ["error"], network_status_fail_min: 400, network_failed_fail: true, dom_min_nodes: 10 },
    ignore: ["favicon", "DevTools"], on_fail: "stop", source: { kind: "manual", ref: "", title: "" }, author: "", created_at: "", updated_at: "",
  };
}

const json = (method: string, body?: unknown, signal?: AbortSignal): RequestInit =>
  ({ method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal });

export const getHealth = () => fetchJson<UiHealth>(`${P}/health`);
export const listScenarios = () => fetchJson<UiScenarioSummary[]>(`${P}/scenarios`);
export const getScenario = (id: string, version?: number) =>
  fetchJson<UiScenario>(`${P}/scenarios/${encodeURIComponent(id)}${version ? `?version=${version}` : ""}`);
export const createScenario = (sc: UiScenario) => fetchJson<UiScenario>(`${P}/scenarios`, json("POST", sc));
export const updateScenario = (sc: UiScenario) => fetchJson<UiScenario>(`${P}/scenarios/${encodeURIComponent(sc.id)}`, json("PUT", sc));
export const deleteScenario = (id: string) => fetchJson<{ ok: boolean }>(`${P}/scenarios/${encodeURIComponent(id)}`, { method: "DELETE" });
export const scenarioVersions = (id: string) =>
  fetchJson<{ version: number; updated_at: string; author: string; steps: number }[]>(`${P}/scenarios/${encodeURIComponent(id)}/versions`);
export const validateScenario = (sc: UiScenario) => fetchJson<{ save: string[]; run: string[] }>(`${P}/scenarios/validate`, json("POST", sc));
export const presetScenario = (url: string, name = "") => fetchJson<UiScenario>(`${P}/scenarios/preset`, json("POST", { url, name }));

export interface DraftRequest {
  source: "zephyr" | "requirement" | "text"; ref?: string; project?: string; text?: string; base_url?: string; hints?: string;
  provider: string; use_ai?: boolean; elements?: { role: string; name: string }[];
}

async function pollJob<T>(id: string, signal: AbortSignal | undefined, onProgress?: (text: string, progress: number) => void): Promise<T> {
  for (;;) {
    await new Promise(r => setTimeout(r, 700));
    if (signal?.aborted) {
      fetchJson(`${P}/jobs/${id}`, { method: "DELETE" }).catch(() => undefined);
      throw new DOMException("Отменено", "AbortError");
    }
    const j = await fetchJson<UiJob<T>>(`${P}/jobs/${id}`);
    onProgress?.(j.text, j.progress);
    if (j.status === "done" && j.result) return j.result;
    if (j.status !== "running") throw new ApiRequestError(j.detail || (j.status === "cancelled" ? "Отменено" : "Задача не выполнена"), 500);
  }
}

export async function makeDraft(req: DraftRequest, opts: { signal?: AbortSignal; onProgress?: (t: string, p: number) => void } = {}) {
  const { id } = await fetchJson<{ id: string }>(`${P}/drafts`, json("POST", req, opts.signal));
  return pollJob<UiDraft>(id, opts.signal, opts.onProgress);
}

export async function inspectPage(url: string, opts: { signal?: AbortSignal; onProgress?: (t: string, p: number) => void } = {}) {
  const { id } = await fetchJson<{ id: string }>(`${P}/inspect`, json("POST", { url }, opts.signal));
  const res = await pollJob<UiInspect>(id, opts.signal, opts.onProgress);
  return { ...res, jobId: id };
}

export const startRun = (body: { scenario_id?: string; version?: number; inline?: UiScenario }) =>
  fetchJson<{ run_id: string }>(`${P}/runs`, json("POST", body));
export const listRuns = () => fetchJson<UiRun[]>(`${P}/runs`);
export const getRun = (id: string) => fetchJson<UiRun>(`${P}/runs/${id}`);
export const cancelRun = (id: string) => fetchJson<{ ok: boolean }>(`${P}/runs/${id}/cancel`, { method: "POST" });
export const deleteRun = (id: string) => fetchJson<{ ok: boolean }>(`${P}/runs/${id}`, { method: "DELETE" });

/** Артефакт прогона (скриншот, report.json, verdict.md) — fetch с authHeaders → blob. URL освобождает вызывающий. */
export async function fetchArtifact(path: string): Promise<Blob> {
  const res = await fetch(`${API_BASE}${P}/${path}`, { headers: authHeaders() });
  if (!res.ok) throw new ApiRequestError(`Файл недоступен (${res.status})`, res.status);
  return res.blob();
}
export const runFilePath = (runId: string, name: string) => `runs/${runId}/files/${name}`;
export const inspectShotPath = (jobId: string) => `jobs/${jobId}/screenshot`;

export async function downloadArtifact(path: string, filename: string): Promise<void> {
  const url = URL.createObjectURL(await fetchArtifact(path));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Сценарий из JSON-файла/текста: формат v1; недостающие поля — по умолчанию. id сбрасывается — сохранится как новый. */
export function parseScenarioJson(text: string): UiScenario {
  const raw = JSON.parse(text) as Partial<UiScenario>;
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.steps)) throw new Error("В JSON нет массива steps.");
  const base = emptyScenario(String(raw.name || "Импорт"));
  return {
    ...base, ...raw, id: "", version: 1,
    steps: raw.steps.map(s => ({ ...emptyStep(s.action), ...s, target: s.target ? { ...emptyTarget(), ...s.target } : null })),
    checks: { ...base.checks, ...(raw.checks ?? {}) }, viewport: { ...base.viewport, ...(raw.viewport ?? {}) },
    source: { kind: "import", ref: "", title: "" },
  };
}
