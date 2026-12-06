import { call } from "./incidentGenApi";

/**
 * Генератор МПР (backend/api/mpr_gen.py): цепочка сообщений ПКАП в Kafka — КЭ серверов → связи сервер–ИР → МПР → связи МПР–КЭ.
 * Примеры МПР — встроенные (SOWA, RHEL) и загруженные; корзины — сохранённые параметры, клик отправляет всю цепочку.
 */

/** Сообщение ПКАП: {table_name, table_schema, data:[…]}. */
export interface PkapMessage { table_name: string; table_schema: string; data: Record<string, unknown>[] }

/** Сценарий МПР Change или Run. В сообщении ПКАП переключателя нет — сценарий задаёт сам пример МПР. */
export type MprScenario = "change" | "run";
export const MPR_SCENARIOS: { value: MprScenario; label: string }[] = [
  { value: "change", label: "Change" },
  { value: "run", label: "Run" },
];
export const scenarioLabel = (s?: string) => MPR_SCENARIOS.find(x => x.value === s)?.label ?? "";

export interface MprExample {
  id: string; builtin: boolean; icon: string; scenario: MprScenario; name: string; risk_number: string; category: string; rows: number; message: PkapMessage;
}

/** Параметры цепочки — у формы и у каждой корзины свои. */
export interface MprParams { example_id: string; service_ci: string; ir_ci: string; related_cis: string[]; server_prefix: string }

export interface MprSettings {
  kafka_connection_id: string;
  cmdb_topic: string;
  mpr_topic: string;
  partition: number | null;
  number_prefix: string;
  service_ci: string;
  ir_ci: string;
  server_prefix: string;
  related_cis: string[];
  server_template: Record<string, unknown>;
}

export interface MprBasket { id: string; name: string; icon: string; params: MprParams; updated_at?: string }
export type MprBasketBody = Pick<MprBasket, "name" | "icon" | "params">;

export interface MprState {
  settings: MprSettings;
  examples: MprExample[];
  baskets: MprBasket[];
  serverTemplate: Record<string, unknown>;
  serverPrefixes: { value: string; label: string }[];
}

export type MprStep = 1 | 2 | 3 | 4;

export interface MprPreviewItem { step: MprStep; title: string; topic: string; table: string; schema: string; value: PkapMessage; numbers?: string[] }

export interface MprResult {
  step: MprStep; title: string; topic: string; table: string; rows: number; numbers: string[];
  key?: string; offset?: number; partition?: number; error?: string;
}

export interface MprRun {
  id: string; at: string; name: string; example: string; scenario?: MprScenario; service_ci: string; ir_ci: string; cis: number; numbers: string[]; results: MprResult[];
}

export const getMprState = () => call<MprState>("/api/mpr-gen/state");
export const saveMprSettings = (s: MprSettings) => call<{ settings: MprSettings }>("/api/mpr-gen/settings", "PUT", s);
export const addMprExamples = (examples: unknown, scenario: MprScenario) =>
  call<{ added: number; skipped: number; examples: MprExample[] }>("/api/mpr-gen/examples", "POST", { examples, scenario });
export const setMprExampleScenario = (id: string, scenario: MprScenario) =>
  call<{ examples: MprExample[] }>(`/api/mpr-gen/examples/${encodeURIComponent(id)}`, "PATCH", { scenario });
export const deleteMprExample = (id: string) => call<{ examples: MprExample[] }>(`/api/mpr-gen/examples/${encodeURIComponent(id)}`, "DELETE");
export const previewMpr = (params: MprParams) => call<{ items: MprPreviewItem[] }>("/api/mpr-gen/preview", "POST", params);
export const sendMpr = (params: MprParams, name: string) => call<MprRun>("/api/mpr-gen/send", "POST", { params, name });
export const getMprHistory = () => call<{ history: MprRun[] }>("/api/mpr-gen/history");
export const clearMprHistory = () => call<{ history: MprRun[] }>("/api/mpr-gen/history", "DELETE");
export const addMprBasket = (b: MprBasketBody) => call<{ baskets: MprBasket[]; id: string }>("/api/mpr-gen/baskets", "POST", b);
export const editMprBasket = (id: string, b: MprBasketBody) =>
  call<{ baskets: MprBasket[]; id: string }>(`/api/mpr-gen/baskets/${encodeURIComponent(id)}`, "PUT", b);
export const deleteMprBasket = (id: string) => call<{ baskets: MprBasket[] }>(`/api/mpr-gen/baskets/${encodeURIComponent(id)}`, "DELETE");
export const sendMprBasket = (id: string) => call<MprRun>(`/api/mpr-gen/baskets/${encodeURIComponent(id)}/send`, "POST");

/** Текст поля «Связанные CI» → список: по строкам, запятым, пробелам и «;». */
export const parseCis = (text: string) => [...new Set(text.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean))];
