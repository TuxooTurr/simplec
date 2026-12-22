/**
 * API-хелперы для Генератора метрик.
 * Вынесены отдельно от api.ts чтобы не раздувать общий файл.
 */

import { authHeaders } from "./authApi";

const BASE = "/api/metrics";

function af(url: string, init?: RequestInit): Promise<Response> {
  const ah = authHeaders();
  const h = new Headers(init?.headers);
  for (const [k, v] of Object.entries(ah)) if (!h.has(k)) h.set(k, v);
  return fetch(url, { ...init, headers: h });
}

// ── Types ─────────────────────────────────────────────────────────────────────

export interface System {
  id:            number;
  itServiceCi:   string;
  name:          string;
  monSystemCi:   string;
  isActive:      boolean;
  startedBy:     string | null;
  startedAt:     string | null;
  metricsTotal:  number;
  metricsActive: number;
  lastSentAt:    string | null;
  createdAt:     string;
}

export interface SystemsResponse {
  systems:       System[];
  totalSystems:  number;
  activeSystems: number;
  totalMetrics:  number;
  activeMetrics: number;
}

/** Последняя отправка метрики. */
export interface LastSend { at: string | null; ok: boolean; error: string | null; value: number | null; baseline: number | null; health: number | null }

export interface MetricConfig { values: ValuesConfig; baseline: BaselineConfig; thresholds: ThresholdsConfig; health: HealthConfig }

export interface Metric {
  id:                 number;
  testSystemId:       number;
  metricHash:         string;
  metricId:           string;
  metricName:         string;
  metricDescription:  string;
  metricType:         string;
  metricGroup:        string;
  metricUnit:         string;
  metricPeriodSec:    number;
  objectCi:           string | null;
  objectId:           string;
  objectName:         string;
  objectType:         string;
  /** Отправляется на самом деле: включена и метрика, и её услуга. */
  isActive:           boolean;
  lastSentAt:         string | null;
  createdAt:          string;
  last:               LastSend | null;
  config:             MetricConfig;
}

/** Форма метрики целиком: описание и все настройки уходят одним запросом. */
export interface MetricBody extends MetricConfig {
  metricName:        string;
  metricDescription: string;
  metricType:        string;
  metricGroup:       string;
  metricUnit:        string;
  metricPeriodSec:   number;
  objectName:        string;
  objectCi:          string;
  objectType:        string;
}

export interface KafkaSetting {
  value:       string;
  description: string;
  updatedAt:   string | null;
}

export type SettingsMap = Record<string, KafkaSetting>;

// ── Systems ───────────────────────────────────────────────────────────────────

export async function getSystems(): Promise<SystemsResponse> {
  const r = await af(`${BASE}/systems`);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export async function createSystem(body: { itServiceCi: string; name: string; monSystemCi: string }): Promise<System> {
  const r = await af(`${BASE}/systems`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    throw new Error(d.detail ?? "Ошибка создания услуги");
  }
  return r.json();
}

export async function updateSystem(id: number, body: { name?: string; monSystemCi?: string }): Promise<System> {
  const r = await af(`${BASE}/systems/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    throw new Error(d.detail ?? "Ошибка обновления");
  }
  return r.json();
}

export async function deleteSystem(id: number): Promise<void> {
  const r = await af(`${BASE}/systems/${id}`, { method: "DELETE" });
  if (!r.ok) throw new Error(await r.text());
}

export async function toggleSystem(id: number): Promise<{ id: number; isActive: boolean; startedBy: string | null; startedAt: string | null }> {
  const r = await af(`${BASE}/systems/${id}/toggle`, { method: "POST" });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

// ── Metrics ───────────────────────────────────────────────────────────────────

export async function getSystemMetrics(systemId: number): Promise<Metric[]> {
  const r = await af(`${BASE}/systems/${systemId}/metrics`);
  if (!r.ok) throw new Error(await r.text());
  const d = await r.json();
  return d.metrics;
}

export async function createMetric(systemId: number, body: MetricBody & { start: boolean }): Promise<Metric> {
  const r = await af(`${BASE}/systems/${systemId}/metrics`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    throw new Error(d.detail ?? "Ошибка создания метрики");
  }
  return r.json();
}

export async function updateMetric(id: number, body: MetricBody): Promise<Metric> {
  const r = await af(`${BASE}/metrics/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    throw new Error((d as { detail?: string }).detail ?? "Ошибка обновления метрики");
  }
  return r.json();
}

export async function deleteMetric(id: number): Promise<void> {
  const r = await af(`${BASE}/metrics/${id}`, { method: "DELETE" });
  if (!r.ok) throw new Error(await r.text());
}

export async function toggleMetric(id: number): Promise<{ id: number; isActive: boolean; systemActive: boolean }> {
  const r = await af(`${BASE}/metrics/${id}/toggle`, { method: "POST" });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

// ── Settings ──────────────────────────────────────────────────────────────────

export async function getMetricsSettings(): Promise<SettingsMap> {
  const r = await af(`${BASE}/settings`);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export async function saveMetricsSettings(settings: Record<string, string>): Promise<void> {
  const r = await af(`${BASE}/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ settings }),
  });
  if (!r.ok) throw new Error(await r.text());
}

// ── Builder types ─────────────────────────────────────────────────────────────

export interface ValuesConfig {
  pattern:            "constant" | "random" | "sine" | "spike";
  value_min:          number;
  value_max:          number;
  sine_period_min:    number | null;
  spike_interval_min: number | null;
}

export interface BaselineConfig {
  enabled:      boolean;
  calc_method:  "fixed" | "offset";
  fixed_value:  number | null;
  offset_value: number | null;
}

export interface ThresholdRow {
  health_type: number;
  min_value:   number | null;
  max_value:   number | null;
}

export interface ThresholdsConfig {
  enabled:              boolean;
  combination_selector: "best" | "worst";
  rows:                 ThresholdRow[];
}

export interface HealthConfig {
  enabled:           boolean;
  calc_method:       "auto" | "fixed" | "pattern";
  fixed_status:      number | null;
  health_pattern:    "stable_ok" | "degrading" | "flapping" | null;
  flap_interval_min: number | null;
  degrade_hours:     number | null;
}

export interface LogEntry {
  id:             number;
  sentAt:         string | null;
  valueSent:      number | null;
  baselineSent:   number | null;
  healthSent:     number | null;
  thresholdsSent: boolean;
  kafkaOffset:    number | null;
  status:         "success" | "error";
  errorMessage:   string | null;
  messageJson:    string | null;
}

export interface SendNowResult {
  ok:        boolean;
  value?:    number;
  baseline?: number | null;
  health?:   number | null;
  sent?:     { kind: "METADATA" | "THRESHOLDS" | "DATA"; topic: string; offset: number; partition: number }[];
  error?:    string;
}

export interface PreviewPoint { ts: number; value: number; baseline: number | null; health: number | null }
export interface DraftPreview {
  points:     PreviewPoint[];
  data:       object;
  metadata:   object;
  thresholds: object | null;
}

// ── Отправка, предпросмотр, лог ───────────────────────────────────────────────

/** Как поведёт себя метрика из формы и какие сообщения уйдут; ничего не сохраняет. metricId — правится сохранённая. */
export async function previewDraft(systemId: number, body: MetricBody, metricId?: number, signal?: AbortSignal): Promise<DraftPreview> {
  const r = await af(`${BASE}/systems/${systemId}/preview${metricId ? `?metric_id=${metricId}` : ""}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(typeof d?.detail === "string" ? d.detail : `Ошибка ${r.status}`);
  return d as DraftPreview;
}

export async function sendNow(id: number): Promise<SendNowResult> {
  const r = await af(`${BASE}/metrics/${id}/send-now`, {
    method: "POST",
  });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export async function getMetricLogs(id: number, limit = 20): Promise<LogEntry[]> {
  const r = await af(`${BASE}/metrics/${id}/logs?limit=${limit}`);
  if (!r.ok) throw new Error(await r.text());
  const d = await r.json();
  return (d as { logs: LogEntry[] }).logs;
}

// ── Подключение к Kafka: пошаговая проверка и сертификаты ─────────────────────

export interface KafkaStep { name: string; ok: boolean; detail: string; hint: string }
export interface KafkaCertInfo {
  ok: boolean; subject: string; issuer: string; not_after: string; expired: boolean; days_left: number | null;
  key_matches: boolean | null; key_encrypted: boolean | null; aia: string[]; error: string;
}

async function postJson<T>(path: string, settings?: Record<string, string>): Promise<T> {
  const r = await af(`${BASE}${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ settings: settings ?? null }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(typeof data?.detail === "string" ? data.detail : `Ошибка ${r.status}`);
  return data as T;
}

/** Проверка по шагам: сертификат → DNS/TCP/TLS по брокерам → топики. settings — несохранённые значения формы. */
export const checkKafka = (settings?: Record<string, string>) =>
  postJson<{ ok: boolean; steps: KafkaStep[] }>("/kafka/check", settings);
export const kafkaCertInfo = (settings?: Record<string, string>) => postJson<KafkaCertInfo>("/kafka/cert-info", settings);
/** Скачать цепочку CA по адресам из клиентского сертификата (AIA) и сохранить как CA-файл. */
export const kafkaCaFromCert = (settings?: Record<string, string>) =>
  postJson<{ path: string; chain: string[] }>("/kafka/ca-from-cert", settings);
