/**
 * HTTP API клиент для REST эндпоинтов.
 */

import { authHeaders } from "./authApi";

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "";

export class ApiRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const ah = authHeaders();
  const headers = new Headers(init?.headers);
  for (const [k, v] of Object.entries(ah)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  const res = await fetch(`${API_BASE}${path}`, { ...init, headers });
  if (!res.ok) {
    const text = await res.text();
    // FastAPI отдаёт ошибку как {"detail": "человекочитаемое объяснение"} — раньше
    // сюда шёл сырой JSON целиком ("500: {\"detail\":\"...\"}"), и часть мест в UI
    // вообще не показывала message из catch (только "Ошибка"), так что осмысленный
    // текст от бэкенда (например, про недоступность huggingface.co в закрытой сети)
    // терялся полностью.
    let detail = text;
    try {
      const parsed = JSON.parse(text) as { detail?: string | { message?: string } };
      if (typeof parsed.detail === "string") detail = parsed.detail;
      else if (parsed.detail && typeof parsed.detail === "object" && parsed.detail.message) detail = parsed.detail.message;
    } catch { /* не JSON — оставляем как есть */ }
    throw new ApiRequestError(detail, res.status);
  }
  return res.json() as Promise<T>;
}

// ─── System ────────────────────────────────────────────────────────────────

export interface ProviderStatus {
  id: string;
  name: string;
  status: "green" | "yellow" | "red";
  message: string;
}

export async function getProviders(): Promise<ProviderStatus[]> {
  return fetchJson("/api/system/providers");
}

export async function getStats(): Promise<Record<string, number>> {
  return fetchJson("/api/system/stats");
}

/** Мост GigaCode — единственный провайдер (only_bridge): адрес и модель из shark-corp.env, ключ не отдаётся. */
/** model_source: ui — выбрана в «Настройки → LLM», env — GIGACODE_BRIDGE_MODEL, default — модель по умолчанию. */
export type BridgeModelSource = "ui" | "env" | "default";
export interface BridgeInfo {
  id: string; name: string; base_url: string; model: string; configured: boolean;
  model_source?: BridgeModelSource; env_model?: string;
}
export interface BridgeModel { id: string; description: string }

/** Модели, которые отдаёт мост GigaCode (GET /v1/models), и текущая. */
export async function getBridgeModels(): Promise<{ models: BridgeModel[]; model: string; model_source: BridgeModelSource }> {
  return fetchJson("/api/system/bridge/models");
}

/** Выбрать модель моста для всех вызовов LLM; пустая строка — вернуть модель из shark-corp.env. */
export async function setBridgeModel(model: string): Promise<{ model: string; model_source: BridgeModelSource }> {
  return fetchJson("/api/system/bridge/model", {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model }),
  });
}

export async function getSystemConfig(): Promise<{ gigachat_only: boolean; only_bridge?: boolean; bridge?: BridgeInfo }> {
  return fetchJson("/api/system/config");
}

// ─── Generation ────────────────────────────────────────────────────────────

/** markdown — PDF собирается в Markdown (заголовки, списки, абзацы), а не в текст по страницам. */
export async function parseFile(file: File, opts?: { markdown?: boolean }): Promise<{ text: string; filename: string }> {
  const body = new FormData();
  body.append("file", file);
  return fetchJson(`/api/generation/parse-file${opts?.markdown ? "?markdown=true" : ""}`, { method: "POST", body });
}

// ─── Alerts ────────────────────────────────────────────────────────────────

export interface NotebookCell {
  id:     string;
  /** markdown — текст; init — однократный код; loop — цикличный код; code — legacy alias init */
  type:   "markdown" | "init" | "loop" | "code";
  source: string;
  /** Мультискрипт: id ветки, если блок принадлежит ветке; нет — общий блок (см. lib/alertBranches). */
  lane?:  string;
}

/** Ветка мультискрипта — «линия маршрута». */
export interface ScriptBranch { id: string; name: string }

export type ParamFieldType = "text" | "select" | "multiselect" | "dropdown" | "dropdown_multi" | "datetime" | "json";

export interface DynamicParam {
  id:          string;
  label:       string;
  code_key:    string;
  placeholder: string;
  field_type:  ParamFieldType;
  options:     string[];
  /** Необязательное: пустое поле не блокирует запуск, образец остаётся в коде как есть. */
  optional?:   boolean;
}

export interface AlertFolder {
  id:   string;
  name: string;
}

export interface AlertScript {
  id:                    string;
  name:                  string;
  topic:                 string;
  notebook:              NotebookCell[];
  dynamic_params:        DynamicParam[];
  /** Мультискрипт: ветки-линии и поля запуска каждой ветки (id ветки → параметры). Пусто — веток нет. */
  branches?:             ScriptBranch[];
  branch_params?:        Record<string, DynamicParam[]>;
  visible_to_monitoring: boolean;
  folder_id?:            string | null;
  created_at?:           string;
}

/** ИИ-помощник: черновик нового скрипта по требованиям (не сохраняется). notes — что ИИ поправил при проверке. */
export interface AlertScriptDraft extends Pick<AlertScript, "id" | "name" | "topic" | "notebook" | "dynamic_params"> {
  version: string;
  server: string;
  tool: string;
  business: string;
  notes: string[];
}

export function aiGenerateScript(body: { provider: string; confluence_ref: string; requirement_ids: string[]; requirements_text?: string; example_id: string; notes: string;
  branch_name?: string; common_code?: string }) {
  return fetchJson<AlertScriptDraft & { drafts?: AlertScriptDraft[] }>(
    "/api/alerts/ai-generate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

export function saveAlertScriptBatch(scripts: Partial<AlertScript>[]) {
  return fetchJson<{ scripts: AlertScript[] }>("/api/alerts/scripts/batch", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scripts }),
  });
}

export async function getAlertFolders(): Promise<AlertFolder[]> {
  return fetchJson("/api/alerts/folders");
}

export async function saveAlertFolder(folder: Partial<AlertFolder>): Promise<AlertFolder> {
  return fetchJson("/api/alerts/folders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(folder),
  });
}

export async function deleteAlertFolder(id: string): Promise<{ status: string }> {
  return fetchJson(`/api/alerts/folders/${id}`, { method: "DELETE" });
}

export async function getAlertScripts(): Promise<AlertScript[]> {
  return fetchJson("/api/alerts/scripts");
}

/** Ручной порядок скриптов (общий на всех): id одной папки в новом порядке. */
export async function reorderAlertScripts(ids: string[]): Promise<{ status: string }> {
  return fetchJson("/api/alerts/scripts/reorder", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({ ids }),
  });
}

export async function saveAlertScript(script: Partial<AlertScript>): Promise<AlertScript> {
  return fetchJson("/api/alerts/scripts", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(script),
  });
}

export async function deleteAlertScript(id: string): Promise<{ status: string }> {
  return fetchJson(`/api/alerts/scripts/${id}`, { method: "DELETE" });
}

export async function parseNotebook(file: File): Promise<{ cells: NotebookCell[] }> {
  const body = new FormData();
  body.append("file", file);
  return fetchJson("/api/alerts/parse-notebook", { method: "POST", body });
}

// ─── Kernel ────────────────────────────────────────────────────────────────

export async function kernelStart(scriptId: string, scriptName?: string): Promise<{ status: string; kernel_id: string }> {
  const qs = scriptName ? `?script_name=${encodeURIComponent(scriptName)}` : "";
  return fetchJson(`/api/kernel/start/${scriptId}${qs}`, { method: "POST" });
}

export async function kernelStop(scriptId: string): Promise<{ status: string }> {
  return fetchJson(`/api/kernel/stop/${scriptId}`, { method: "DELETE" });
}

export async function kernelStatus(scriptId: string): Promise<{ alive: boolean; kernel_id?: string }> {
  return fetchJson(`/api/kernel/status/${scriptId}`);
}

export async function kernelExecute(scriptId: string, code: string, timeout = 60): Promise<{ output: string; error: string | null }> {
  return fetchJson(`/api/kernel/execute/${scriptId}`, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({ code, timeout }),
  });
}

export interface KernelInfo {
  script_id:   string;
  script_name: string;
  alive:       boolean;
  kernel_id:   string;
  started_by:  string;
  started_at:  string;
}

export async function kernelAllStatus(): Promise<KernelInfo[]> {
  return fetchJson("/api/kernel/all-status");
}

export interface KernelAuditEntry {
  action:      string;
  script_id:   string;
  script_name: string;
  user:        string;
  ts:          string;
}

export async function kernelAudit(limit = 30): Promise<KernelAuditEntry[]> {
  return fetchJson(`/api/kernel/audit?limit=${limit}`);
}

// ─── Bugs ──────────────────────────────────────────────────────────────────

interface FormatIssueParams {
  feature: string;
  description: string;
  provider: string;
  files?: File[];
  requirementIds?: string[];
  requirementFile?: File;
  jiraContext?: {
    summary: string;
    epic: string;
    epic_summary: string;
    components: string[];
    selected_components: string[];
    attachment_names: string[];
    confluence_ref: string;
    allow_without_requirements: boolean;
  };
}

interface FormattedIssue {
  report: string;
  title: string;
  description: string;
  priority: string;
  screenshots: string[];
  component: string;
  needs_requirements: boolean;
}

function formatIssue(path: string, params: FormatIssueParams & { platform?: string }): Promise<FormattedIssue> {
  const body = new FormData();
  if (params.platform !== undefined) body.append("platform", params.platform);
  body.append("feature", params.feature);
  body.append("description", params.description || " ");
  body.append("provider", params.provider);
  for (const f of params.files ?? []) body.append("attachments", f);
  for (const id of params.requirementIds ?? []) body.append("requirement_ids", id);
  if (params.jiraContext) body.append("jira_context", JSON.stringify(params.jiraContext));
  if (params.requirementFile) body.append("requirement_file", params.requirementFile);
  return fetchJson(path, { method: "POST", body });
}

export function formatBug(params: FormatIssueParams & { platform?: string }): Promise<FormattedIssue> {
  return formatIssue("/api/bugs/format", params);
}

export function formatTask(params: FormatIssueParams): Promise<FormattedIssue> {
  return formatIssue("/api/tasks/format", params);
}

// ─── Autotest generation ────────────────────────────────────────────────────

export async function generateAutotest(params: {
  cases: string;
  feature?: string;
  provider: string;
  test_type?: string;
  project_context?: string;
}): Promise<{ code: string }> {
  const body = new FormData();
  body.append("cases", params.cases);
  if (params.feature)          body.append("feature",          params.feature);
  body.append("provider", params.provider);
  if (params.test_type)        body.append("test_type",        params.test_type);
  if (params.project_context)  body.append("project_context",  params.project_context);
  return fetchJson("/api/autotests/generate", { method: "POST", body });
}

export interface ProjectAnalysis {
  build_tool:     "maven" | "gradle" | "unknown";
  dependencies:   string[];
  base_packages:  string[];
  test_dirs:      string[];
  sample_imports: string[];
}

export async function analyzeProject(path: string): Promise<ProjectAnalysis> {
  return fetchJson("/api/autotests/analyze-project", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({ path }),
  });
}

// ─── Generation Sessions ──────────────────────────────────────────────────

export interface GenSessionSummary {
  id:             string;
  /** Тестовая модель по этапам (lib/tmApi.ts) — свои статусы: studying, planning, plan_ready, db_study, writing, reviewing,
   *  review_ready, fixing. */
  status:         "generating" | "done" | "error" | "cancelled" | "studying" | "planning" | "plan_ready" | "db_study" | "writing"
    | "reviewing" | "review_ready" | "fixing";
  kind?:          "tm";
  created_at:     string;
  updated_at:     string;
  requirement:    string;
  feature:        string;
  depth:          string;
  provider:       string;
  platform:       string;
  elapsed:        number;
  current_layer:  number;
  layer3_progress: { current: number; total: number; name: string } | null;
  error:          string | null;
  error_is_llm:   boolean;
  case_count:     number;
  has_qa_doc:     boolean;
  has_export:     boolean;
}

export interface GenSession extends GenSessionSummary {
  qa_doc:         string;
  qa_doc_truncated: boolean;
  case_list:      Array<{ name: string; priority: string; type: string }>;
  cases:          Array<{ name: string; priority: string; case_type: string; steps: unknown[]; estimated_minutes?: number }>;
  export_result:  { xml: string; csv: string; md: string } | null;
  is_running:     boolean;
}

export async function listGenSessions(params?: {
  limit?: number;
  status?: string;
}): Promise<GenSessionSummary[]> {
  const qs = new URLSearchParams();
  if (params?.limit)  qs.set("limit",  String(params.limit));
  if (params?.status) qs.set("status", params.status);
  return fetchJson(`/api/generation/sessions?${qs.toString()}`);
}

export async function getGenSession(id: string): Promise<GenSession> {
  return fetchJson(`/api/generation/sessions/${id}`);
}

export async function deleteGenSession(id: string): Promise<{ status: string }> {
  return fetchJson(`/api/generation/sessions/${id}`, { method: "DELETE" });
}

export async function resumeGenSession(id: string): Promise<{ status: string; session_id: string }> {
  return fetchJson(`/api/generation/sessions/${id}/resume`, { method: "POST" });
}

export async function exportGenSession(id: string, params: {
  project?: string;
  system?: string;
  team?: string;
  domain?: string;
  folder?: string;
  use_llm?: boolean;
  provider?: string;
  crit_regress?: boolean;
  project_id?: string;
  jira_version?: string;
  author_name?: string;
  author_tab_num?: string;
}): Promise<{ xml: string; csv: string; md: string }> {
  return fetchJson(`/api/generation/sessions/${id}/export`, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(params),
  });
}

// ─── Test Data ───────────────────────────────────────────────────────────────

export interface TestDataConnection {
  id:                string;
  display_name:      string;
  driver_id:         string;
  driver_name:       string;
  sql_dialect:       "postgresql" | "mysql" | "oracle" | "generic";
  host:              string;
  port:              number;
  db_name:           string;
  login:             string;
  password:          string;
  schema_name:       string;
  created_at:        string;
  updated_at:        string;
  cached_schema:     Record<string, SchemaColumn[]> | null;
  schema_updated_at: string | null;
}

/** Колонка из интроспекции БД.
 *  Первые четыре поля были всегда; остальные добавлены для генератора данных
 *  и приходят из JDBC-метаданных — у старых кэшей схемы их может не быть. */
export interface SchemaColumn {
  name:           string;
  type:           string;
  nullable:       boolean;
  default:        string | null;
  pk?:            boolean;
  autoincrement?: boolean;
  unique?:        boolean;
  /** Внешний ключ: на какую таблицу и колонку ссылается. */
  fk?:            { table: string; column: string } | null;
}

export interface TestDataConnectionCreate {
  display_name: string;
  driver_id:    string;
  host:         string;
  port:         number;
  db_name:      string;
  login:        string;
  password:     string;
  schema_name?: string;
}

// ─── JDBC-драйверы («Настройка драйверов», как в DBeaver) ────────────────────

export interface JdbcDriver {
  id:                string;
  name:              string;
  driver_class:      string;
  url_template:      string;
  default_port:      number | null;
  default_db_name:   string;
  default_login:     string;
  sql_dialect:       "postgresql" | "mysql" | "oracle" | "generic";
  jar_filename:      string | null;
  jar_path:          string | null;
  original_filename: string | null;
  built_in:          boolean;
  created_at:        string;
}

export interface JdbcDriverSettings {
  name: string;
  driver_class: string;
  url_template: string;
  default_port?: number | null;
  default_db_name?: string;
  default_login?: string;
}

export async function listJdbcDrivers(): Promise<JdbcDriver[]> {
  return fetchJson("/api/testdata/drivers");
}

export async function createJdbcDriver(data: JdbcDriverSettings): Promise<{ driver: JdbcDriver }> {
  return fetchJson("/api/testdata/drivers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
}

export async function updateJdbcDriver(id: string, data: JdbcDriverSettings): Promise<{ driver: JdbcDriver }> {
  return fetchJson(`/api/testdata/drivers/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
}

export async function deleteJdbcDriver(id: string): Promise<{ status: string }> {
  return fetchJson(`/api/testdata/drivers/${id}`, { method: "DELETE" });
}

export async function uploadJdbcDriverLibrary(id: string, file: File): Promise<{ driver: JdbcDriver }> {
  const form = new FormData();
  form.append("file", file);
  const ah = authHeaders();
  const headers = new Headers();
  for (const [k, v] of Object.entries(ah)) headers.set(k, v);
  const res = await fetch(`${API_BASE}/api/testdata/drivers/${id}/library`, { method: "POST", headers, body: form });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${res.status}: ${text}`);
  }
  return res.json();
}

export async function setJdbcDriverLibraryPath(id: string, path: string): Promise<{ driver: JdbcDriver }> {
  return fetchJson(`/api/testdata/drivers/${id}/library-path`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
}

export async function removeJdbcDriverLibrary(id: string): Promise<{ driver: JdbcDriver }> {
  return fetchJson(`/api/testdata/drivers/${id}/library`, { method: "DELETE" });
}

// ─── GigaChat — «дозвониться»: список моделей подключения (GET /models) ───────
/** Живые поля формы подключения GigaChat. provider — gigachat_pers (Личный), gigachat_corp (Corp),
 *  gigachat (IFT). Пустые поля и маска ключа — бэкенд берёт из сохранённых настроек. */
export interface GigachatConnParams {
  provider?: string;
  /** Личный / Corp: ключ авторизации. */
  credentials?: string;
  /** Corp: GIGACHAT_API_CORP или GIGACHAT_API_B2B. */
  scope?: string;
  /** IFT: адрес стенда и сертификаты. */
  base_url?: string;
  client_cert_path?: string;
  client_key_path?: string;
  ca_cert_path?: string;
  no_verify?: boolean;
}

export async function getGigachatModels(params: GigachatConnParams): Promise<{ models: string[] }> {
  return fetchJson("/api/settings/gigachat/models", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

// ─── GigaChat — пробный чат (POST {base_url}/chat/completions) ────────────────
export async function testGigachatChat(params: GigachatConnParams & { model: string }): Promise<{ status: "green" | "yellow" | "red"; message: string }> {
  return fetchJson("/api/settings/gigachat/test-chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

// ─── GigaChat — загрузка файла сертификата (cert|key|ca) ─────────────────────
export async function uploadGigachatCert(kind: "cert" | "key" | "ca", file: File): Promise<{ path: string }> {
  const fd = new FormData();
  fd.append("file", file);
  return fetchJson(`/api/settings/gigachat/cert-upload?kind=${kind}`, {
    method: "POST",
    body: fd,
  });
}

export async function testJdbcDriver(id: string): Promise<{ status: string; message: string }> {
  return fetchJson(`/api/testdata/drivers/${id}/test`, { method: "POST" });
}

export interface TestDataQueryResult {
  columns:   string[];
  rows:      (string | number | boolean | null)[][];
  row_count: number;
  db_name?:  string;
  error?:    string;
  /** Поиск агентом: итоговый SQL этой БД, все попытки (исправления по ошибке, ослабление условий) и пометка. */
  sql?:      string;
  attempts?: { sql: string; error: string; row_count: number }[];
  note?:     string;
}

export async function listTestDataConnections(): Promise<TestDataConnection[]> {
  return fetchJson("/api/testdata/connections");
}

export async function createTestDataConnection(
  data: TestDataConnectionCreate,
): Promise<{ connection: TestDataConnection }> {
  return fetchJson("/api/testdata/connections", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(data),
  });
}

export async function updateTestDataConnection(
  id: string,
  data: TestDataConnectionCreate,
): Promise<{ connection: TestDataConnection }> {
  return fetchJson(`/api/testdata/connections/${id}`, {
    method:  "PUT",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(data),
  });
}

export async function deleteTestDataConnection(id: string): Promise<{ status: string }> {
  return fetchJson(`/api/testdata/connections/${id}`, { method: "DELETE" });
}

export async function testTestDataConnection(id: string): Promise<{ status: string; message: string }> {
  return fetchJson(`/api/testdata/connections/${id}/test`, { method: "POST" });
}

/** Получение схемы — фоновая задача: на большой базе это минуты, синхронный запрос рвался прокси через 5 минут. */
export async function startTestDataIntrospect(id: string): Promise<{ job_id: string }> {
  return fetchJson(`/api/testdata/connections/${id}/introspect`, { method: "POST" });
}

export interface IntrospectJob {
  id: string;
  connection_id: string;
  status: "running" | "done" | "cancelled" | "error";
  /** connect — подключение, list — список таблиц, tables — колонки и ключи по таблицам */
  phase: "connect" | "list" | "tables";
  done: number;
  total: number;
  error: string;
  table_count?: number;
  column_count?: number;
  total_tables?: number;
  truncated?: boolean;
}

export async function getTestDataIntrospect(jobId: string): Promise<IntrospectJob> {
  return fetchJson(`/api/testdata/introspect-jobs/${encodeURIComponent(jobId)}`);
}

export async function cancelTestDataIntrospect(jobId: string): Promise<{ status: string }> {
  return fetchJson(`/api/testdata/introspect-jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST" });
}

export async function executeTestDataQuery(params: {
  connection_ids: string[];
  sql:            string;
}, signal?: AbortSignal): Promise<{ results: Record<string, TestDataQueryResult> }> {
  return fetchJson("/api/testdata/query", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(params),
    signal,
  });
}

export async function generateTestDataQuery(params: {
  connection_ids: string[];
  requirement:    string;
  provider:       string;
}, signal?: AbortSignal): Promise<{ sql: string; db_type: string }> {
  return fetchJson("/api/testdata/generate-query", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(params),
    signal,
  });
}

/** Поиск агентом: SQL под каждую БД (диалект и таблицы этой БД), исправление по ошибке, ослабление при 0 строк. */
export async function searchTestData(params: {
  connection_ids: string[];
  requirement:    string;
  provider:       string;
}, signal?: AbortSignal): Promise<{ results: Record<string, TestDataQueryResult> }> {
  return fetchJson("/api/testdata/search", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(params),
    signal,
  });
}

export async function suggestTestDataScript(params: {
  connection_ids: string[];
  requirement:    string;
  provider:       string;
}): Promise<{ script: string; db_type: string; warning: string }> {
  return fetchJson("/api/testdata/suggest-script", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(params),
  });
}

export async function getTestDataSchemasText(
  connection_ids: string[],
): Promise<{ text: string; connection_count: number }> {
  return fetchJson("/api/testdata/schemas-text", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(connection_ids),
  });
}

// ── Jobs ──────────────────────────────────────────────────────────────────────

export interface JobDef {
  id:                    string;
  name:                  string;
  connection_id:         string;
  update_sql:            string;
  folder_id:             string | null;
  /** Папка алертов, где джоб показан как SQL Job; null/нет — «Без папки». */
  alert_folder_id?:      string | null;
  visible_to_monitoring: boolean;
  created_at:            string;
  updated_at?:           string;
}

export interface JobFolder {
  id:   string;
  name: string;
}

export interface JobExecuteResult {
  ok:            boolean;
  job_id:        string;
  nextfiretime?: number;
  rows_affected?: number;
  sql?:          string;
  error?:        string;
}

export interface JobBatchResult {
  total:   number;
  ok:      number;
  failed:  number;
  results: JobExecuteResult[];
}

export interface JobHistoryEntry {
  job_id:        string;
  job_name:      string;
  connection_id: string;
  sql:           string;
  nextfiretime:  number;
  rows_affected?: number;
  status:        "ok" | "error";
  error?:        string;
  ts:            string;
}

export async function getJobs(): Promise<JobDef[]> {
  return fetchJson("/api/jobs");
}

export async function saveJob(
  job: Partial<JobDef> & { name: string; connection_id: string; update_sql: string },
): Promise<JobDef> {
  return fetchJson("/api/jobs", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(job),
  });
}

export async function deleteJob(id: string): Promise<{ status: string }> {
  return fetchJson(`/api/jobs/${id}`, { method: "DELETE" });
}

export async function executeJob(
  id: string,
  offsetMs: number = 30000,
): Promise<JobExecuteResult> {
  return fetchJson(`/api/jobs/${id}/execute`, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({ offset_ms: offsetMs }),
  });
}

export async function executeJobBatch(
  jobIds: string[],
  offsetMs: number = 30000,
): Promise<JobBatchResult> {
  return fetchJson("/api/jobs/execute-batch", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify({ job_ids: jobIds, offset_ms: offsetMs }),
  });
}

export async function getJobHistory(limit: number = 30): Promise<JobHistoryEntry[]> {
  return fetchJson(`/api/jobs/history?limit=${limit}`);
}

export async function getJobFolders(): Promise<JobFolder[]> {
  return fetchJson("/api/jobs/folders");
}

export async function saveJobFolder(
  folder: Partial<JobFolder> & { name: string },
): Promise<JobFolder> {
  return fetchJson("/api/jobs/folders", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(folder),
  });
}

export async function deleteJobFolder(id: string): Promise<{ status: string }> {
  return fetchJson(`/api/jobs/folders/${id}`, { method: "DELETE" });
}

// ─── Logs ─────────────────────────────────────────────────────────────────────

export interface LogEntry {
  id:          string;
  timestamp:   string;
  service:     string;
  level:       string;
  message:     string;
  stacktrace:  string;
  metadata:    Record<string, string | number>;
  fingerprint: string;
}

export interface LogGroup extends LogEntry {
  count:         number;
  group_entries: LogEntry[];
}

export interface LogAnalysis {
  error_index:  number;
  log_id:       string;
  service:      string;
  summary:      string;
  root_cause:   string;
  impact:       string;
  category:     string;
  severity:     string;
  suggestion:   string;
  defect_draft: string;
}

export interface LogSearchResult {
  entries:        LogEntry[];
  grouped:        LogGroup[];
  total:          number;
  unique_count:   number;
  services_found: string[];
}

export interface LogAnalyzeResult {
  analyses: LogAnalysis[];
}

export async function searchLogs(params: {
  vps_id:    string;
  services:  string[];
  level:     string;
  time_from: string;
  time_to:   string;
  query?:    string;
  limit?:    number;
}): Promise<LogSearchResult> {
  return fetchJson("/api/logs/search", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(params),
  });
}

export async function analyzeLogs(params: {
  vps_id:   string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  entries:  any[];
  provider: string;
}): Promise<LogAnalyzeResult> {
  return fetchJson("/api/logs/analyze", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(params),
  });
}

export async function getLogServices(vpsId: string): Promise<{ services: string[] }> {
  return fetchJson(`/api/logs/services?vps_id=${encodeURIComponent(vpsId)}`);
}

// ─── Logs: анализ загруженного файла (без VPS) ───────────────────────────────

export interface LogFileAnalysis {
  analysis: string;   // markdown-анализ от ИИ
  excerpt:  string;   // выжимка лога — контекст для чата-уточнений
  filename: string;
  meta: { total_lines: number; truncated: boolean; error_lines: number };
}

export async function uploadLogFile(file: File, provider: string): Promise<LogFileAnalysis> {
  const body = new FormData();
  body.append("file", file);
  body.append("provider", provider);
  return fetchJson("/api/logs/upload-analyze", { method: "POST", body });
}

export interface LogChatMsg { role: "user" | "assistant"; content: string }

export async function chatLogs(params: {
  excerpt:  string;
  analysis: string;
  messages: LogChatMsg[];
  provider: string;
}): Promise<{ reply: string }> {
  return fetchJson("/api/logs/chat", {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(params),
  });
}

// ─── Сравнение LLM-моделей (саммаризация транскрибаций) ───────────────────────

export interface ModelBenchRun {
  run: number;
  output_text: string;
  latency_sec: number;
  tokens_in: number;
  tokens_out: number;
  tokens_per_sec: number;
  finish_reason: string;
  error: string | null;
}

export interface ModelBenchTarget {
  provider: string;
  model: string;
  results: ModelBenchRun[];
}

export interface ModelBenchSession {
  id: string;
  created_at: string;
  updated_at: string;
  prompt: string;
  transcript: string;
  judge_instructions: string;
  targets: ModelBenchTarget[];
  report: string;
  report_provider: string;
  best_provider: string;
  best_model: string;
}

export interface ModelBenchSessionSummary {
  id: string;
  created_at: string;
  updated_at: string;
  prompt: string;
  targets_count: number;
  has_report: boolean;
}

export async function createModelBenchSession(
  prompt: string, transcript: string, judgeInstructions?: string,
): Promise<ModelBenchSession> {
  return fetchJson("/api/model-bench/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, transcript, judge_instructions: judgeInstructions ?? "" }),
  });
}

export async function listModelBenchSessions(): Promise<ModelBenchSessionSummary[]> {
  return fetchJson("/api/model-bench/sessions");
}

export async function getModelBenchSession(id: string): Promise<ModelBenchSession> {
  return fetchJson(`/api/model-bench/sessions/${id}`);
}

export async function deleteModelBenchSession(id: string): Promise<{ status: string }> {
  return fetchJson(`/api/model-bench/sessions/${id}`, { method: "DELETE" });
}

export async function runModelBenchTarget(
  sessionId: string,
  params: { provider: string; model: string; runs: number },
): Promise<ModelBenchSession> {
  return fetchJson(`/api/model-bench/sessions/${sessionId}/run`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

export async function analyzeModelBenchSession(
  sessionId: string,
  params: { provider: string },
): Promise<ModelBenchSession> {
  return fetchJson(`/api/model-bench/sessions/${sessionId}/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

export interface ModelBenchStats {
  provider: string;
  model: string;
  runs_total: number;
  runs_ok: number;
  success_rate: number;
  avg_latency_sec: number;
  min_latency_sec: number;
  max_latency_sec: number;
  median_latency_sec: number;
  avg_tokens_in: number;
  avg_tokens_out: number;
  avg_tokens_per_sec: number;
  errors: string[];
}

export async function getModelBenchStats(sessionId: string): Promise<ModelBenchStats[]> {
  return fetchJson(`/api/model-bench/sessions/${sessionId}/stats`);
}

// Бинарный файл, не JSON — не через fetchJson. Триггерит скачивание в браузере,
// как downloadBlob в ExportPanel.tsx, но содержимое приходит готовым с бэкенда.
export async function downloadModelBenchDocx(sessionId: string): Promise<void> {
  const res = await fetch(`${API_BASE}/api/model-bench/sessions/${sessionId}/report.docx`, {
    headers: authHeaders(),
  });
  if (!res.ok) {
    const text = await res.text();
    let detail = text;
    try {
      const parsed = JSON.parse(text) as { detail?: string };
      if (typeof parsed.detail === "string") detail = parsed.detail;
    } catch { /* не JSON */ }
    throw new Error(detail);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `model-bench-${sessionId}.docx`;
  a.click();
  URL.revokeObjectURL(url);
}

// ─── Сценарии сравнения LLM (дефолты промпта/транскрибации) ───────────────────

export interface ModelBenchScenario {
  id: string;
  name: string;
  prompt: string;
  transcript: string;
  judge_instructions: string;
  created_at: string;
}

export async function listModelBenchScenarios(): Promise<ModelBenchScenario[]> {
  return fetchJson("/api/model-bench/scenarios");
}

export async function createModelBenchScenario(data: {
  name: string; prompt: string; transcript: string; judge_instructions?: string;
}): Promise<ModelBenchScenario> {
  return fetchJson("/api/model-bench/scenarios", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
}

export async function deleteModelBenchScenario(id: string): Promise<{ status: string }> {
  return fetchJson(`/api/model-bench/scenarios/${id}`, { method: "DELETE" });
}

// ─── Требования — локальная библиотека (без эмбеддингов) ──────────────────────

export interface Requirement {
  id: string;
  name: string;
  feature: string;
  text: string;
  qa_doc: string;
  qa_doc_truncated: boolean;
  /** Папка в дереве «Данных»; "" или нет поля — в корне. */
  folder_id?: string;
  /** Что именно нужно из исходника (если в нём несколько СТ) — подсказка генератору документа QA. */
  focus?: string;
  /** Страницы Confluence, из которых собран исходник. */
  sources?: ReqSource[];
  /** Номер текущей версии, когда создана и что в ней доработали; прошлые версии — в versions. */
  version?: number;
  version_at?: string;
  version_note?: string;
  versions?: ReqVersion[];
  /** Связанные страницы, по которым собран документ QA, и ссылки, которые прочитать не вышло. */
  qa_links?: { title: string; url: string }[];
  qa_link_errors?: string[];
  qa_confluence_refs?: string[];
  design_links?: string[];
  release_pages?: { id: string; markdown: string; requirement?: string }[];
  created_at: string;
  updated_at: string;
}

export interface ReqSource { id: string; title: string; url: string; version: number }

export interface ReqVersion {
  n: number;
  at: string;
  note: string;
  text: string;
  qa_doc: string;
  qa_doc_truncated: boolean;
  sources?: ReqSource[];
}

export interface ConfluencePage extends ReqSource { space: string; markdown: string; parent: string; depth: number }

export interface ReqDiffItem {
  kind: "added" | "changed" | "removed";
  /** Раздел документа (заголовок), где изменение; у убранного — раздел, где оно было бы в новой версии. */
  section: string;
  text: string;
  old?: string;
  was?: string;
  heading: boolean;
}

export interface ReqDiff { field: "qa_doc" | "text"; added: number; changed: number; removed: number; items: ReqDiffItem[] }

export interface ReqFolder {
  id: string;
  name: string;
  /** "" — в корне. */
  parent_id: string;
  created_at: string;
}

export async function listRequirements(feature?: string): Promise<Requirement[]> {
  const q = feature ? `?feature=${encodeURIComponent(feature)}` : "";
  return fetchJson(`/api/requirements${q}`);
}

export async function addRequirement(data: {
  name: string; feature?: string; text: string; qa_doc?: string; qa_doc_truncated?: boolean; folder_id?: string;
}): Promise<Requirement> {
  return fetchJson("/api/requirements", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
}

export async function deleteRequirement(id: string): Promise<{ status: string }> {
  return fetchJson(`/api/requirements/${id}`, { method: "DELETE" });
}

/** Заголовок, фича, исходник, папка документа. QA-документ не трогается — его пересобирают отдельно. */
export async function updateRequirement(id: string, patch: { name?: string; feature?: string; focus?: string; text?: string; folder_id?: string; design_links?: string[] }): Promise<Requirement> {
  return fetchJson(`/api/requirements/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

export function renderRequirementDiagrams(id: string, signal: AbortSignal): Promise<Requirement> {
  return fetchJson(`/api/requirements/${encodeURIComponent(id)}/render-diagrams`, { method: "POST", signal });
}

const postJson = <T,>(path: string, body: unknown): Promise<T> =>
  fetchJson(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

/** Страница Confluence (ссылка, id, /display/ПРОСТРАНСТВО/Заголовок) и, если children, дочерние — без сохранения. */
export const previewConfluence = (refs: string[], children: boolean) =>
  postJson<{ pages: ConfluencePage[] }>("/api/requirements/confluence/preview", { refs, children });

/** Страница (и дочерние — деревом папок) → документы в папке. */
export const importConfluence = (refs: string[], children: boolean, folder_id: string, focus: string, name = "") =>
  postJson<{ created: Requirement[]; folders: number }>("/api/requirements/confluence/import", { refs, children, folder_id, focus, name });

/** Ещё одна СТ в документ — разделом; as_version — новой версией документа. */
export const addReqSource = (id: string, ref: string, as_version: boolean, note = "") =>
  postJson<Requirement>(`/api/requirements/${id}/sources`, { ref, as_version, note });

/** Перечитать страницы документа: изменились — новая версия, иначе changed: false. */
export const syncReqSources = (id: string) => postJson<{ changed: boolean; item: Requirement }>(`/api/requirements/${id}/sync`, {});

/** Новая версия вручную (доработка фичи): прежний исходник и QA-документ уходят в историю. */
export const newReqVersion = (id: string, text: string, note: string) => postJson<Requirement>(`/api/requirements/${id}/versions`, { text, note });

/** Что изменилось с версии a до b (QA-документ, если он есть у обеих, иначе исходник). */
export const reqDiff = (id: string, a: number, b: number) => fetchJson<ReqDiff>(`/api/requirements/${id}/diff?a=${a}&b=${b}&field=auto`);

export interface CorpAuthStatus { jira: { base_url: string; hasToken: boolean }; confluence: { base_url: string; hasToken: boolean } }

export const getCorpAuthStatus = () => fetchJson<CorpAuthStatus>("/api/corp-auth/status");

/** Один логин и пароль Сигмы → маркеры Jira и Confluence. Пароль не хранится. */
export const corpLogin = (login: string, password: string) =>
  postJson<CorpAuthStatus & { results: Record<"jira" | "confluence", { ok: boolean; text: string }> }>("/api/corp-auth/login", { login, password });

/** Картинка из редактора → адрес для Markdown (хранится в Shark). */
export async function uploadReqAsset(file: File): Promise<{ url: string }> {
  const body = new FormData();
  body.append("file", file);
  return fetchJson("/api/requirements/assets", { method: "POST", body });
}

/** Страницы для сборки документа QA: источники документа и ссылки на страницы Confluence внутри текста. */
export const getReqLinks = (id: string) =>
  fetchJson<{ sources: { id: string; title: string; url: string }[]; found: { title: string; url: string }[] }>(`/api/requirements/${id}/links`);

export async function listReqFolders(): Promise<ReqFolder[]> {
  return fetchJson("/api/requirements/folders");
}

export async function addReqFolder(name: string, parent_id = ""): Promise<ReqFolder> {
  return fetchJson("/api/requirements/folders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, parent_id }),
  });
}

export async function updateReqFolder(id: string, patch: { name?: string; parent_id?: string }): Promise<ReqFolder> {
  return fetchJson(`/api/requirements/folders/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
}

/** Папка удаляется со вложенными; документы из них переходят в папку уровнем выше (moved — сколько). */
export async function deleteReqFolder(id: string): Promise<{ status: string; moved: number }> {
  return fetchJson(`/api/requirements/folders/${id}`, { method: "DELETE" });
}

/** Документ QA. links — страницы Confluence, которые ИИ прочитает вместе с исходником; focus — «Что нужно». */
/** Вопрос к документу «Данных»: LLM отвечает только по его тексту (документ QA и исходник). */
export const askRequirement = (id: string, provider: string, question: string) =>
  postJson<{ answer: string }>(`/api/requirements/${id}/ask`, { provider, question });

export interface RequirementDocJob {
  status: "running" | "done" | "error" | "cancelled";
  progress: string;
  error: string;
  item?: Requirement;
}

const docJobPath = (id: string) => "/api/requirements/" + encodeURIComponent(id) + "/generate-doc/job";
export const getRequirementDocJob = (id: string) => fetchJson<RequirementDocJob>(docJobPath(id));
export const cancelRequirementDoc = (id: string) => fetchJson<RequirementDocJob>(docJobPath(id), { method: "DELETE" });

export async function waitForRequirementDoc(id: string, onProgress?: (stage: string) => void): Promise<Requirement> {
  for (;;) {
    const job = await getRequirementDocJob(id);
    onProgress?.(job.progress);
    if (job.status === "done" && job.item) return job.item;
    if (job.status !== "running") throw new Error(job.error || (job.status === "cancelled" ? "Обработка отменена." : "Документ уже удалён."));
    await new Promise(resolve => setTimeout(resolve, 1400));
  }
}

export async function generateRequirementDoc(id: string, provider: string, links: string[] = [], focus?: string,
  onProgress?: (stage: string) => void): Promise<Requirement> {
  await postJson<RequirementDocJob>(docJobPath(id), { provider, links, focus });
  return waitForRequirementDoc(id, onProgress);
}

// ─── Генератор данных: сценарий ТКС ────────────────────────────────────────

export interface TcsParent {
  id:    number;
  label: string;
}

export interface TcsSyncPlan {
  current:     number;
  target:      number;
  to_insert:   number;
  to_delete:   number;
  count_after: number;
  summary:     string;
}

export interface TcsSyncResult {
  inserted:      number;
  deleted:       number;
  count_updated: boolean;
  sample:        Record<string, unknown>[];
}

export async function getTcsParents(connectionId: string): Promise<{ items: TcsParent[]; db_name: string }> {
  return fetchJson(`/api/datagen/tcs/parents?connection_id=${encodeURIComponent(connectionId)}`);
}

export async function planTcsSync(body: { connection_id: string; parent_id: number; target: number }): Promise<TcsSyncPlan> {
  return fetchJson("/api/datagen/tcs/plan", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function runTcsSync(body: { connection_id: string; parent_id: number; target: number }): Promise<TcsSyncResult> {
  return fetchJson("/api/datagen/tcs/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export interface TcsConfig {
  connection_id:       string;
  parent_table:        string;
  parent_id_column:    string;
  parent_label_column: string;
  parent_count_column: string;
  child_table:         string;
  child_id_column:     string;
  child_fk_column:     string;
  child_marker_column: string;
  marker:              string;
}

export interface DbSchemaColumn {
  name: string;
  type: string;
  pk:   boolean;
  fk:   { table: string; column: string } | null;
}

export interface DbSchemaTable {
  full_name: string;
  schema:    string;
  table:     string;
  columns:   DbSchemaColumn[];
}

export async function getTcsConfig(): Promise<TcsConfig> {
  return fetchJson("/api/datagen/tcs/config");
}

export async function saveTcsConfig(body: Partial<TcsConfig>): Promise<TcsConfig> {
  return fetchJson("/api/datagen/tcs/config", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function resetTcsConfig(): Promise<TcsConfig> {
  return fetchJson("/api/datagen/tcs/config/reset", { method: "POST" });
}

export async function getDatagenSchema(
  connectionId: string, refresh = false,
): Promise<{ schemas: string[]; tables: DbSchemaTable[]; from_cache: boolean }> {
  return fetchJson(
    `/api/datagen/schema?connection_id=${encodeURIComponent(connectionId)}&refresh=${refresh}`,
  );
}

/** Загрузка файла настройки (сертификат, ключ, CA) — путь возвращается наружу.
 *  purpose задаёт имя файла на сервере, чтобы разные настройки не перетирали друг друга. */
export async function uploadSettingsFile(purpose: string, file: File): Promise<{ path: string }> {
  const fd = new FormData();
  fd.append("file", file);
  return fetchJson(`/api/settings/file-upload?purpose=${encodeURIComponent(purpose)}`, {
    method: "POST",
    body: fd,
  });
}

// ─── Плитки «Генераторов событий» ─────────────────────────────────────────

/** Оформление плитки; пустое поле — стандартное значение из кода. */
export interface HubTileStyle {
  title?: string;
  subtitle?: string;
  /** «lucide:<Имя>» или «emoji:<символ>» */
  icon?: string;
  color?: string;
}

export function getHubTiles(): Promise<Record<string, HubTileStyle>> {
  return fetchJson("/api/hub/tiles");
}

export function saveHubTile(key: string, style: HubTileStyle): Promise<HubTileStyle> {
  return fetchJson(`/api/hub/tiles/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(style),
  });
}

export function resetHubTile(key: string): Promise<{ status: string }> {
  return fetchJson(`/api/hub/tiles/${encodeURIComponent(key)}`, { method: "DELETE" });
}
