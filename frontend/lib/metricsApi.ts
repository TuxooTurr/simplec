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

export interface Metric {
  id:                 number;
  testSystemId:       number;
  metricHash:         string;
  metricName:         string;
  metricDescription:  string;
  metricType:         string;
  metricGroup:        string;
  metricUnit:         string;
  metricPeriodSec:    number;
  objectCi:           string | null;
  objectId:           string;
  objectName:         string;
  objectType:         string | null;
  monSystemMetricId:  string;
  purposeTypeHint:    number | null;
  specVersion:        string;
  isActive:           boolean;
  lastSentAt:         string | null;
  lastSentValue:      number | null;
  lastSentHealth:     number | null;
  thresholdLines:     number[];  // отсортированные health-типы 1–5, позиция равномерная
  createdAt:          string;
  valuePattern:       string;
  valueMin:           number;
  valueMax:           number;
}

export interface MetricCreate {
  metricName:      string;
  metricType:      string;
  metricUnit?:     string;
  metricPeriodSec: number;
  ke?:             string;   // КЭ: CI-код или название (опционально)
  valueMin?:       number;
  valueMax?:       number;
  valuePattern?:   string;
}

export interface MetricUpdate {
  metricName?:      string;
  metricType?:      string;
  metricUnit?:      string;
  metricPeriodSec?: number;
  ke?:              string;
  valueMin?:        number;
  valueMax?:        number;
  valuePattern?:    string;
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

export async function toggleAll(action: "start" | "stop"): Promise<void> {
  const r = await af(`${BASE}/toggle-all?action=${action}`, { method: "POST" });
  if (!r.ok) throw new Error(await r.text());
}

// ── Metrics ───────────────────────────────────────────────────────────────────

export async function getSystemMetrics(systemId: number): Promise<Metric[]> {
  const r = await af(`${BASE}/systems/${systemId}/metrics`);
  if (!r.ok) throw new Error(await r.text());
  const d = await r.json();
  return d.metrics;
}

export async function createMetric(systemId: number, body: MetricCreate): Promise<Metric> {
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

export async function updateMetric(id: number, body: MetricUpdate): Promise<Metric> {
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

export async function toggleMetric(id: number): Promise<{ id: number; isActive: boolean }> {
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
  id?:         number;
  health_type: number;
  min_value:   number | null;
  max_value:   number | null;
  is_percent:  boolean;
}

export interface ThresholdsConfig {
  enabled:              boolean;
  combination_selector: "best" | "worst";
  threshold_type:       "threshold" | "baseline";
  exceed_enabled:       boolean;
  exceed_level:         number | null;
  exceed_mode:          string | null;
  exceed_interval_min:  number | null;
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

export interface BuilderConfig {
  metricId:          number;
  metricName:        string;
  metricPeriodSec:   number;
  isActive:          boolean;
  valuesConfig:      ValuesConfig;
  baselineConfig:    BaselineConfig;
  thresholdsConfig:  ThresholdsConfig;
  healthConfig:      HealthConfig;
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
  ok:                   boolean;
  value?:               number;
  baseline?:            number | null;
  health?:              number | null;
  accumulated_points?:  number;
  // DATA
  data_offset?:         number | null;
  data_partition?:      number | null;
  data_topic?:          string;
  // METADATA
  metadata_offset?:     number | null;
  metadata_partition?:  number | null;
  metadata_topic?:      string;
  // THRESHOLDS (null если не включены)
  thresholds_offset?:     number | null;
  thresholds_partition?:  number | null;
  thresholds_topic?:      string | null;
  error?:               string;
}

export interface PreviewResult {
  value:                    number;
  baseline:                 number | null;
  health:                   number | null;
  accumulated_points:       number;
  data_message_json:        string;
  metadata_message_json:    string;
  thresholds_message_json:  string | null;
}

// ── Builder API functions ─────────────────────────────────────────────────────

export async function getMetricBuilder(id: number): Promise<BuilderConfig> {
  const r = await af(`${BASE}/metrics/${id}/builder`);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export async function saveValuesConfig(id: number, data: ValuesConfig): Promise<ValuesConfig> {
  const r = await af(`${BASE}/metrics/${id}/values-config`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error((d as {detail?: string}).detail ?? "Ошибка"); }
  return r.json();
}

export async function saveBaselineConfig(id: number, data: BaselineConfig): Promise<BaselineConfig> {
  const r = await af(`${BASE}/metrics/${id}/baseline-config`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error((d as {detail?: string}).detail ?? "Ошибка"); }
  return r.json();
}

export async function saveThresholdsConfig(id: number, data: ThresholdsConfig): Promise<ThresholdsConfig> {
  const r = await af(`${BASE}/metrics/${id}/thresholds-config`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error((d as {detail?: string}).detail ?? "Ошибка"); }
  return r.json();
}

export async function saveHealthConfig(id: number, data: HealthConfig): Promise<HealthConfig> {
  const r = await af(`${BASE}/metrics/${id}/health-config`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error((d as {detail?: string}).detail ?? "Ошибка"); }
  return r.json();
}

export async function sendNow(id: number): Promise<SendNowResult> {
  const r = await af(`${BASE}/metrics/${id}/send-now`, {
    method: "POST",
  });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

export async function previewMessage(id: number): Promise<PreviewResult> {
  const r = await af(`${BASE}/metrics/${id}/preview`);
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
