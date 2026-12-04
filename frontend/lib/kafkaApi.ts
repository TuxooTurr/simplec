import { authHeaders } from "./authApi";

const BASE = process.env.NEXT_PUBLIC_API_URL ?? "";

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  for (const [k, v] of Object.entries(authHeaders())) {
    if (!headers.has(k)) headers.set(k, v);
  }
  const res = await fetch(`${BASE}${path}`, { ...init, headers });
  if (!res.ok) {
    const text = await res.text();
    let message = text;
    try {
      const p = JSON.parse(text) as { detail?: string };
      message = p.detail ?? text;
    } catch { /* keep text */ }
    throw new Error(`${res.status}: ${message}`);
  }
  return res.json() as Promise<T>;
}

export interface KafkaConnection {
  id: string;
  name: string;
  bootstrap_servers: string;
  security_protocol: "PLAINTEXT" | "SSL" | "SASL_PLAINTEXT" | "SASL_SSL";
  sasl_mechanism?: string;
  sasl_username?: string;
  sasl_password?: string;
  ssl_cafile?: string;
  ssl_certfile?: string;
  ssl_keyfile?: string;
  ssl_verify?: boolean;
  default_limit?: number;
  created_at?: string;
  updated_at?: string;
}

export interface KafkaMessage {
  offset: number;
  partition: number;
  timestamp: number;      // ms epoch
  key: string | null;
  value: string;
  headers: [string, string | null][];
}

export interface KafkaMessagesResult {
  topic: string;
  limit: number;
  scanned: number;
  matched: number;
  messages: KafkaMessage[];
}

export function listKafkaConnections(): Promise<KafkaConnection[]> {
  return fetchJson("/api/kafka/connections");
}

export function createKafkaConnection(body: Partial<KafkaConnection>): Promise<KafkaConnection> {
  return fetchJson("/api/kafka/connections", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function updateKafkaConnection(id: string, body: Partial<KafkaConnection>): Promise<KafkaConnection> {
  return fetchJson(`/api/kafka/connections/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function deleteKafkaConnection(id: string): Promise<{ status: string }> {
  return fetchJson(`/api/kafka/connections/${id}`, { method: "DELETE" });
}

export function testKafkaConnection(id: string): Promise<{ status: string; topics_count: number }> {
  return fetchJson(`/api/kafka/connections/${id}/test`, { method: "POST" });
}

export function getKafkaTopics(connectionId: string): Promise<{ topics: string[] }> {
  return fetchJson(`/api/kafka/topics?connection_id=${encodeURIComponent(connectionId)}`);
}

export function fetchKafkaMessages(params: {
  connection_id: string;
  topic: string;
  limit?: number;
  filter?: string;
}): Promise<KafkaMessagesResult> {
  return fetchJson("/api/kafka/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      connection_id: params.connection_id,
      topic: params.topic,
      limit: params.limit ?? 50,
      filter: params.filter ?? "",
    }),
  });
}

/* ── Режим «Агент»: шаблоны набора топиков для трассировки параметра ── */

/** Глубина поиска — сколько последних сообщений читаем в каждом топике. */
export const TRACE_DEPTH_MIN = 10;
export const TRACE_DEPTH_MAX = 5000;

export const TRACE_HOPS_MAX = 8;
/** Поля, по которым агент связывает сообщения без настройки (бэкенд: agents/kafka_trace.py). */
export const DEFAULT_LINK_KEYS = ["contextId", "correlationId", "requestId", "traceId", "sessionId", "conversationId", "processId"];

export interface KafkaTraceTemplate {
  id: string;
  name: string;
  connection_id: string;
  topics: string[];
  depth: number;
  /** Дополнительные поля связи сверх DEFAULT_LINK_KEYS. */
  link_keys: string[];
  max_hops: number;
  use_llm: boolean;
  /** Навык: правила цепочки своими словами — подсказка ИИ-слою. */
  skill: string;
  created_by?: string;
  created_at?: string;
  updated_at?: string;
}

export type KafkaTraceTemplateBody = Partial<Pick<KafkaTraceTemplate,
  "name" | "connection_id" | "topics" | "depth" | "link_keys" | "max_hops" | "use_llm" | "skill">>;

export function listKafkaTraceTemplates(): Promise<KafkaTraceTemplate[]> {
  return fetchJson("/api/kafka/trace-templates");
}

export function createKafkaTraceTemplate(body: KafkaTraceTemplateBody): Promise<KafkaTraceTemplate> {
  return fetchJson("/api/kafka/trace-templates", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function updateKafkaTraceTemplate(id: string, body: KafkaTraceTemplateBody): Promise<KafkaTraceTemplate> {
  return fetchJson(`/api/kafka/trace-templates/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function deleteKafkaTraceTemplate(id: string): Promise<{ status: string }> {
  return fetchJson(`/api/kafka/trace-templates/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/* ── Трассировка: фоновая задача на бэкенде ── */

export interface KafkaTraceParams {
  connection_id: string;
  topics: string[];
  query: string;
  depth: number;
  link_keys: string[];
  max_hops: number;
  use_llm: boolean;
  skill: string;
  provider?: string;
}

export type TraceStepKind = "info" | "found" | "empty" | "link" | "agent" | "warn";
export interface KafkaTraceStep { kind: TraceStepKind; text: string; term?: string; field?: string; topic?: string; source?: string }

export interface KafkaTraceItem extends KafkaMessage {
  id: string;
  topic: string;
  /** 0 — найдено по исходному параметру, 1+ — по ключу связи. */
  hop: number;
  via: string;
  via_field: string;
  /** Связь с предыдущим сообщением того же процесса: id «родителя» ("" — начало пути) и общее значение. */
  parent?: string;
  link_field?: string;
  link_value?: string;
}

export interface KafkaTraceTopicRow {
  topic: string;
  status: "pending" | "reading" | "done" | "error" | "cancelled";
  scanned: number;
  matched: number;
  error: string;
}

export interface KafkaTraceView {
  id: string;
  status: "running" | "done" | "cancelled" | "error";
  query: string;
  error: string;
  started_at: number;
  finished_at: number | null;
  topics: KafkaTraceTopicRow[];
  steps: KafkaTraceStep[];
  items: KafkaTraceItem[];
  truncated: boolean;
  /** Сколько сообщений прочитано по всем топикам; растёт после «Дочитать». */
  scanned?: number;
  more_rounds?: number;
  summary: string;
  ai_summary: string;
}

export function startKafkaTrace(params: KafkaTraceParams): Promise<{ job_id: string }> {
  return fetchJson("/api/kafka/trace", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

export function getKafkaTrace(jobId: string): Promise<KafkaTraceView> {
  return fetchJson(`/api/kafka/trace/${encodeURIComponent(jobId)}`);
}

/** Дочитать топики (новые после прочитанного и порцию более старых) и пройти цепочку заново. */
export function moreKafkaTrace(jobId: string): Promise<{ status: string }> {
  return fetchJson(`/api/kafka/trace/${encodeURIComponent(jobId)}/more`, { method: "POST" });
}

export function cancelKafkaTrace(jobId: string): Promise<{ status: string }> {
  return fetchJson(`/api/kafka/trace/${encodeURIComponent(jobId)}/cancel`, { method: "POST" });
}
