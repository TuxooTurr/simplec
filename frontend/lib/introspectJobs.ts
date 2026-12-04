/**
 * Получение схемы БД («Тестовые данные» → подключения) фоновой задачей.
 *
 * Опрос живёт в модуле, а не в окне: окно можно закрыть или уйти из раздела — схема дособерётся,
 * итог придёт уведомлением, а при повторном открытии окна виден текущий прогресс.
 */

import { useSyncExternalStore } from "react";
import { cancelTestDataIntrospect, getTestDataIntrospect, startTestDataIntrospect, type IntrospectJob } from "./api";
import { notify, onPage } from "./notifications";

const POLL_MS = 1500;

let jobs: Record<string, IntrospectJob> = {};          // по id подключения
const listeners = new Set<() => void>();
const doneHandlers = new Set<(job: IntrospectJob) => void>();

function set(connId: string, job: IntrospectJob) {
  jobs = { ...jobs, [connId]: job };
  listeners.forEach((l) => l());
}

export function resultText(job: IntrospectJob): string {
  if (job.status === "cancelled") return "Получение схемы остановлено — сохранённая ранее схема не изменилась";
  if (job.status === "error") return job.error || "Ошибка получения схемы";
  return job.truncated
    ? `Схема получена не полностью: ${job.table_count} из ${job.total_tables} таблиц (${job.column_count} колонок) — сработал предохранитель`
    : `Схема получена: ${job.table_count} таблиц, ${job.column_count} колонок`;
}

export function progressText(job: IntrospectJob): string {
  if (job.phase === "connect") return "Подключаюсь к БД…";
  if (job.phase === "list" || !job.total) return "Получаю список таблиц…";
  return `Таблицы: ${job.done} из ${job.total}`;
}

async function poll(connId: string, jobId: string, name: string) {
  try {
    const job = await getTestDataIntrospect(jobId);
    set(connId, job);
    if (job.status === "running") { window.setTimeout(() => void poll(connId, jobId, name), POLL_MS); return; }
    doneHandlers.forEach((h) => h(job));
    notify({
      kind: job.status === "error" ? "error" : job.status === "done" && !job.truncated ? "success" : "info",
      title: `Схема БД «${name}»`, text: resultText(job), silent: onPage("/test-data"),
    });
  } catch (e) {
    // Связь с бэкендом пропала: последний известный прогресс не стираем, показываем ошибку
    const prev = jobs[connId];
    if (prev) set(connId, { ...prev, status: "error", error: e instanceof Error ? e.message : String(e) });
  }
}

export async function startIntrospect(connId: string, name: string): Promise<void> {
  const { job_id } = await startTestDataIntrospect(connId);
  set(connId, { id: job_id, connection_id: connId, status: "running", phase: "connect", done: 0, total: 0, error: "" });
  void poll(connId, job_id, name);
}

export async function cancelIntrospect(connId: string): Promise<void> {
  const job = jobs[connId];
  if (job?.status === "running") await cancelTestDataIntrospect(job.id).catch(() => undefined);
}

/** Подписка на завершение любой задачи — например, перечитать подключения с новой схемой. */
export function onIntrospectDone(h: (job: IntrospectJob) => void): () => void {
  doneHandlers.add(h);
  return () => { doneHandlers.delete(h); };
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const EMPTY: Record<string, IntrospectJob> = {};

export function useIntrospectJobs(): Record<string, IntrospectJob> {
  return useSyncExternalStore(subscribe, () => jobs, () => EMPTY);
}
