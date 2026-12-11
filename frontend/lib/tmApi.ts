/**
 * Тестовая модель по этапам (методика Sber911-QA): изучение требований → планирование (с автоответами) → утверждение →
 * [изучение БД] → генерация → проверка → правки.
 * Бэкенд — backend/api/tm_gen.py, промты — agents/tm_pipeline.py.
 */

import { fetchJson } from "./api";

export type TmStatus = "studying" | "planning" | "plan_ready" | "db_study" | "writing" | "reviewing" | "review_ready" | "fixing"
  | "done" | "error" | "cancelled";
export const TM_RUNNING: TmStatus[] = ["studying", "planning", "db_study", "writing", "reviewing", "fixing"];

/** Ответ на вопрос плана, найденный моделью в требованиях, и цитата-источник. */
export interface TmAutoAnswer { answer: string; quote: string }

export const SCENARIO_TYPES = ["Позитивные сценарии", "Негативные сценарии", "Граничные сценарии", "E2E"] as const;

export interface TmRow {
  id: string;
  scenario: string;
  version?: string;
  tool?: string;
  server?: string;
  business?: string;
  type: string;
  name: string;
  platform: "W" | "M";
  checks: string;
  steps: number;
  critical: boolean;
}

export interface TmPlan {
  place: string[];
  place_note: string;
  /** Папки сценариев набора по порядку и замечания к их названиям (не с глагола). */
  folders?: string[];
  folder_warnings?: string[];
  scenarios: TmRow[];
  coverage: { item: string; cases: string[] }[];
  questions: { id: string; unknown: string; where: string; question: string }[];
  contradictions: { requirement: string; design: string; resolution: string }[];
}

export interface TmRemark { id: string; what: string; where: string; fix: string; case: string; status: "open" | "picked" | "fixed" }

export interface TmReview {
  verdict: "ready" | "fixes";
  remarks: TmRemark[];
  questions: { question: string; priority: string }[];
}

export interface TmAttachment { id: string; question_id: string; name: string; size: number; chars: number; truncated?: boolean }

/** Форматы, которые разбирает бэкенд (agents/file_parser.py). */
export const TM_ATTACH_ACCEPT = ".yaml,.yml,.json,.md,.markdown,.txt,.log,.pdf,.docx,.doc,.xlsx,.xls,.xml,.png,.jpg,.jpeg";

export interface TmTask { key: string; summary: string; project: string; reqNames: string[]; dataPath: string[] }

export interface TmCase {
  name: string;
  priority: string;
  case_type: string;
  steps: { action: string; test_data: string; ui: string; api: string; db: string }[];
  estimated_minutes?: number;
  plan_id?: string;
  scenario?: string;
  scenario_type?: string;
  folder?: string;
  platform?: string;
  critical?: boolean;
  system?: string;
  labels?: string[];
}

export interface TmSession {
  id: string;
  kind: "tm";
  status: TmStatus;
  feature: string;
  requirement: string;
  provider: string;
  platforms: string;
  source: "free" | "data" | "task";
  place: string[];
  task: TmTask | null;
  batch: string;
  plan: TmPlan | null;
  answers: Record<string, string>;
  /** Вопросы плана, закрытые текстом требований (предзаполняют поля ответов). */
  auto_answers?: Record<string, TmAutoAnswer>;
  /** «Целевое число кейсов», заданное при создании, например «15–20». */
  target_range?: string;
  /** КЭ фичи, выбранная в форме, например «Инцидент ИТ [CI04663751]»; пусто — модель подбирает по таблице. */
  ke?: string;
  /** Подключение «Тестовых данных», схему которого модель изучает перед генерацией; пусто — этап выключен. */
  db_connection_id?: string;
  /** Все выбранные подключения (несколько БД); у старых сессий — только db_connection_id. */
  db_connection_ids?: string[];
  db_map?: Record<string, unknown> | null;
  /** Почему изучение БД прошло без схемы (подключение не ответило и т. п.) — генерация при этом идёт дальше. */
  db_note?: string | null;
  cases: TmCase[];
  qa_doc: string;
  review: (TmReview & { fixed?: TmRemark[] }) | null;
  source_links_used?: string[];
  service_catalog_live?: boolean;
  /** resume/note — этап сам продолжается после обрыва вызова модели (готовое сохранено). */
  progress: { current: number; total: number; name: string; resume?: number; note?: string } | null;
  /** Файлы, приложенные к ответам на вопросы плана: их текст получает модель при генерации и проверке. */
  attachments?: TmAttachment[];
  error: string | null;
  failed_stage: string | null;
  elapsed: number;
  created_at: string;
  /** Пустые папки, созданные человеком после генерации (пути без корня «Новая ТМ»). */
  extra_folders?: string[];
}

export interface TmStart {
  requirement: string;
  feature: string;
  provider: string;
  platforms: string;
  source: "free" | "data" | "task";
  place: string[];
  task?: TmTask;
  source_links?: string[];
  document_ids?: string[];
  version_hint?: string;
  microservices?: string[];
  batch?: string;
  target_range?: string;
  ke?: string;
}

/** Префикс имени кейса «[W][Фича] »: ставит код (как tm_pipeline.case_name), а не модель. */
export const casePrefix = (platform: string, feature: string) =>
  `[${platform.toUpperCase().startsWith("M") ? "M" : "W"}][${feature.replace(/[[\]]/g, "").trim()}] `;
/** Имя кейса без префикса в квадратных скобках. */
export const nameRest = (name: string) => name.replace(/^(?:\s*\[[^\]]*\])+\s*/, "");

const post = <T,>(path: string, body: unknown = {}) =>
  fetchJson<T>(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export const tmStart = (b: TmStart) => post<TmSession>("/api/tm/sessions", b);
export const tmGet = (id: string) => fetchJson<TmSession>(`/api/tm/sessions/${id}`);
export const tmApprove = (id: string, plan: TmPlan, answers: Record<string, string>, dbConnectionIds: string[] = []) =>
  post<TmSession>(`/api/tm/sessions/${id}/approve`, { plan, answers, db_connection_ids: dbConnectionIds });
export const tmFix = (id: string, remark_ids: string[]) => post<TmSession>(`/api/tm/sessions/${id}/fix`, { remark_ids });
export const tmRecheck = (id: string) => post<TmSession>(`/api/tm/sessions/${id}/recheck`);
export const tmAccept = (id: string) => post<TmSession>(`/api/tm/sessions/${id}/accept`);
export const tmRetry = (id: string) => post<TmSession>(`/api/tm/sessions/${id}/retry`);
export const tmCancel = (id: string) => post<TmSession>(`/api/tm/sessions/${id}/cancel`);
/** Файл к ответу на вопрос плана (OpenAPI, ТЗ, выгрузка): разбирается на сервере, текст уходит модели. */
export function tmAttach(id: string, questionId: string, file: File) {
  const body = new FormData();
  body.append("question_id", questionId);
  body.append("file", file);
  return fetchJson<TmSession>(`/api/tm/sessions/${id}/attachments`, { method: "POST", body });
}
export const tmDetach = (id: string, attachmentId: string) =>
  fetchJson<TmSession>(`/api/tm/sessions/${id}/attachments/${attachmentId}`, { method: "DELETE" });

/** Правка размещения принятого набора до выгрузки. Пути — без корня «Новая ТМ», пустой путь — сам корень. */
export type TmFolderOp =
  | { op: "create"; parent: string; name: string }
  | { op: "rename"; path: string; name: string }
  | { op: "move"; to: string; cases: number[] }
  | { op: "move_folder"; path: string; to: string }
  | { op: "delete"; path: string }
  | { op: "rename_case"; cases: [number]; name: string }
  | { op: "delete_case"; cases: [number] };
export const tmFolders = (id: string, op: TmFolderOp) => post<TmSession>(`/api/tm/sessions/${id}/folders`, op);

export interface TmXml { files: { id: string; feature: string; task: string; xml: string }[]; xml: string }
/** Готовый XML принятых наборов: файл на сессию и общий. Проект — тот же, что в Zephyr Tool. */
export const tmXml = (ids: string[], project: string, only?: Record<string, number[]>) => post<TmXml>("/api/tm/xml", { ids, project, only: only ?? {} });

/** Проект Zephyr Tool (st_zephyr_project), по умолчанию SBER911. */
export function zephyrProject(): string {
  try { return (localStorage.getItem("st_zephyr_project") || "SBER911").trim().toUpperCase() || "SBER911"; } catch { return "SBER911"; }
}

export const TM_STATUS_LABEL: Record<TmStatus, string> = {
  studying: "Изучение требований…",
  planning: "Планирование…",
  plan_ready: "Ждёт утверждения",
  db_study: "Изучение БД…",
  writing: "Генерация…",
  reviewing: "Проверка…",
  review_ready: "Замечания арбитра",
  fixing: "Исправление…",
  done: "Готово",
  error: "Ошибка",
  cancelled: "Остановлено",
};

/** Этап на шкале «Планирование · Генерация · Проверка». */
export function tmStep(s: TmStatus, failed?: string | null): 0 | 1 | 2 | 3 {
  const st = s === "error" || s === "cancelled" ? (failed as TmStatus | null) ?? "planning" : s;
  if (st === "studying" || st === "planning" || st === "plan_ready") return 0;
  if (st === "db_study" || st === "writing") return 1;
  if (st === "done") return 3;
  return 2;
}

/** Строка справочника «КЭ — сервисы»: file — agents/tm_rules/ke-services.md, shark — добавлена здесь, confluence — живая таблица. */
export interface KeServiceRow { title: string; services: string[]; source: "file" | "shark" | "confluence"; replaced: boolean }
export interface KeServicesView { rows: KeServiceRow[]; confluence: boolean }

export const listKeServices = () => fetchJson<KeServicesView>("/api/tm/ke-services");
export const addKeService = (title: string, services: string[]) => fetchJson<KeServicesView>("/api/tm/ke-services", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title, services }),
});
export const deleteKeService = (title: string) => {
  const code = /CI\d+/i.exec(title)?.[0] ?? title;
  return fetchJson<KeServicesView>(`/api/tm/ke-services/${encodeURIComponent(code)}`, { method: "DELETE" });
};
