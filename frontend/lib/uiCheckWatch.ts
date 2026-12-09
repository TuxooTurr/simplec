/**
 * Слежение за прогоном «Проверки UI», не привязанное к разделу (как lib/jenkinsWatch.ts): ушли в другой раздел —
 * прогон идёт на сервере, здесь опрашивается его состояние, итог приходит уведомлением notify().
 * Раздел подписывается через useUiRuns() и показывает прогресс, пока открыт. Живёт, пока открыта вкладка браузера.
 */

import { useSyncExternalStore } from "react";
import { getRun, type UiDraft, type UiRun } from "./uiCheckApi";
import { notify, onPage } from "./notifications";

export const UI_CHECK_PATH = "/ui-check";
const POLL_MS = 1500;
const MAX_FAILS = 20;

let runs: Record<string, UiRun> = {};
const watching = new Set<string>();
const listeners = new Set<() => void>();
const put = (r: UiRun) => { runs = { ...runs, [r.run_id]: r }; listeners.forEach(l => l()); };

const VERDICT_TEXT: Record<string, string> = { PASS: "PASS — замечаний нет", FAIL: "FAIL — есть находки", BLOCKED: "BLOCKED — проверка не выполнена" };

export function watchUiRun(runId: string, name: string): void {
  if (watching.has(runId)) return;
  watching.add(runId);
  void (async () => {
    let fails = 0;
    while (fails < MAX_FAILS) {
      await new Promise(r => window.setTimeout(r, POLL_MS));
      let r: UiRun;
      try { r = await getRun(runId); fails = 0; } catch { fails++; continue; }
      put(r);
      if (r.status === "running" || r.status === "queued") continue;
      const verdict = r.report?.status ?? r.verdict;
      notify({
        kind: r.status === "cancelled" ? "info" : verdict === "PASS" ? "success" : "error",
        title: `Проверка UI «${name}»: ${r.status === "cancelled" ? "отменена" : VERDICT_TEXT[verdict] ?? r.status}`,
        text: r.report?.blocked_reason || (r.report ? `Находок: ${r.report.problems.length}` : r.detail),
        links: [{ label: "Открыть отчёт", href: `${UI_CHECK_PATH}?run=${runId}` }],
        silent: onPage(UI_CHECK_PATH),
      });
      break;
    }
    watching.delete(runId);
  })();
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const EMPTY: Record<string, UiRun> = {};
/** Последнее известное состояние прогонов, за которыми следим. */
export const useUiRuns = () => useSyncExternalStore(subscribe, () => runs, () => EMPTY);

// ── Готовые черновики ────────────────────────────────────────────────────────
// Форма «Новый сценарий» живёт в FormHost (переживает уход из раздела). Готовый черновик кладётся сюда:
// открытый раздел сразу забирает его в редактор, закрытый — заберёт при следующем открытии.

let inbox: UiDraft[] = [];
const inboxListeners = new Set<() => void>();

export function pushDraft(d: UiDraft): void {
  inbox = [...inbox, d];
  inboxListeners.forEach(l => l());
}
/** Забрать черновики (раздел вызывает при монтировании и при каждом новом). */
export function takeDrafts(): UiDraft[] {
  const out = inbox;
  inbox = [];
  return out;
}
const subscribeInbox = (l: () => void) => { inboxListeners.add(l); return () => { inboxListeners.delete(l); }; };
const NO_DRAFTS: UiDraft[] = [];
export const useDraftInbox = () => useSyncExternalStore(subscribeInbox, () => inbox, () => NO_DRAFTS);

// ── Список сценариев изменился вне раздела ──────────────────────────────────
// Форма «Из OpenAPI» может сохранить сразу несколько сценариев (по тегам): открытый раздел перечитывает список.

let scenariosVersion = 0;
const scenarioListeners = new Set<() => void>();
export function scenariosChanged(): void {
  scenariosVersion += 1;
  scenarioListeners.forEach(l => l());
}
const subscribeScenarios = (l: () => void) => { scenarioListeners.add(l); return () => { scenarioListeners.delete(l); }; };
export const useScenariosVersion = () => useSyncExternalStore(subscribeScenarios, () => scenariosVersion, () => 0);
