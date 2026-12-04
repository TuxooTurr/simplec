/**
 * Переписка режима «Агент» в «Просмотре Kafka».
 *
 * Хранилище — модуль, а не состояние компонента: трассировка идёт фоновой задачей на бэкенде, опрос
 * её статуса продолжается и после ухода из раздела, а переписка видна при возврате. Копия — в
 * sessionStorage (переживает перезагрузку страницы, сбрасывается с закрытием вкладки), как и выбор
 * топиков раздела. Незавершённые задачи после перезагрузки дочитываются с бэкенда.
 */

import { useSyncExternalStore } from "react";
import { cancelKafkaTrace, getKafkaTrace, moreKafkaTrace, startKafkaTrace, type KafkaTraceParams, type KafkaTraceView } from "./kafkaApi";
import { notify, onPage } from "./notifications";

const KEY = "st_kafka_trace_chat";
const MAX_EXCHANGES = 15;
const POLL_MS = 900;

export interface TraceExchange {
  id: string;
  at: number;
  query: string;
  /** Порядок топиков = порядок цветов в облачках. */
  topics: string[];
  templateName: string;
  jobId: string;
  view: KafkaTraceView | null;
  error: string;
}

let state: TraceExchange[] | null = null;
const listeners = new Set<() => void>();
const polling = new Set<string>();

function load(): TraceExchange[] {
  if (state) return state;
  try {
    const raw = JSON.parse(sessionStorage.getItem(KEY) ?? "[]") as unknown;
    state = Array.isArray(raw) ? (raw as TraceExchange[]) : [];
  } catch { state = []; }
  // Перезагрузка посреди поиска: дочитываем задачу с бэкенда
  for (const ex of state) if (ex.jobId && (!ex.view || ex.view.status === "running")) poll(ex.id);
  return state;
}

function commit(next: TraceExchange[]) {
  state = next;
  try { sessionStorage.setItem(KEY, JSON.stringify(next)); }
  catch {
    // Квота: найденные сообщения бывают большими — храним хотя бы последние обмены
    try { sessionStorage.setItem(KEY, JSON.stringify(next.slice(-3))); } catch { /* только в памяти */ }
  }
  listeners.forEach((l) => l());
}

function patch(id: string, upd: Partial<TraceExchange>) {
  commit(load().map((ex) => (ex.id === id ? { ...ex, ...upd } : ex)));
}

function find(id: string) { return load().find((ex) => ex.id === id); }

function poll(id: string) {
  if (polling.has(id)) return;
  polling.add(id);
  const tick = async () => {
    const ex = find(id);
    if (!ex?.jobId) { polling.delete(id); return; }
    try {
      const view = await getKafkaTrace(ex.jobId);
      patch(id, { view, error: "" });
      if (view.status === "running") { window.setTimeout(tick, POLL_MS); return; }
      polling.delete(id);
      const n = view.items.length;
      notify({
        kind: view.status === "error" ? "error" : "success",
        title: view.status === "error" ? "Трассировка Kafka не выполнена" : `Трассировка Kafka: найдено ${n}`,
        text: `«${view.query}»${view.status === "cancelled" ? " — остановлена" : ""}`,
        links: [{ label: "Открыть Просмотр Kafka", href: "/kafka" }],
        silent: onPage("/kafka"),
      });
    } catch (e) {
      polling.delete(id);
      // Последний известный результат не затираем — показываем ошибку рядом
      patch(id, { error: e instanceof Error ? e.message : String(e) });
    }
  };
  void tick();
}

export async function startTrace(params: KafkaTraceParams, templateName: string): Promise<void> {
  const ex: TraceExchange = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, at: Date.now(),
    query: params.query.trim(), topics: params.topics, templateName, jobId: "", view: null, error: "",
  };
  commit([...load(), ex].slice(-MAX_EXCHANGES));
  try {
    const { job_id } = await startKafkaTrace(params);
    patch(ex.id, { jobId: job_id });
    poll(ex.id);
  } catch (e) {
    patch(ex.id, { error: e instanceof Error ? e.message : String(e) });
  }
}

/** «Дочитать»: та же задача дочитывает топики; прежний результат виден, пока не придёт новый. */
export async function moreTrace(id: string): Promise<void> {
  const ex = find(id);
  if (!ex?.jobId) return;
  try {
    await moreKafkaTrace(ex.jobId);
    if (ex.view) patch(id, { view: { ...ex.view, status: "running" }, error: "" });
    poll(id);
  } catch (e) {
    patch(id, { error: e instanceof Error ? e.message : String(e) });
  }
}

export async function cancelTrace(id: string): Promise<void> {
  const ex = find(id);
  if (ex?.jobId) await cancelKafkaTrace(ex.jobId).catch(() => undefined);
}

export function clearTraceChat(): void {
  commit(load().filter((ex) => ex.view?.status === "running" || (!ex.view && !ex.error)));
}

const EMPTY: TraceExchange[] = [];
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

export function useTraceChat(): TraceExchange[] {
  return useSyncExternalStore(subscribe, load, () => EMPTY);
}
