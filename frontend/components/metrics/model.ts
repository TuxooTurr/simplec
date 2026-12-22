import type { Metric, MetricBody } from "@/lib/metricsApi";

/** Статусы здоровья: подпись на экране ↔ что уходит в Kafka (metric_status и status порога). */
export const HEALTH: Record<number, { label: string; code: string; color: string }> = {
  1: { label: "Норма", code: "normal", color: "#0aac23" },
  2: { label: "Предупреждение", code: "warning", color: "#fbb315" },
  3: { label: "Высокий", code: "high", color: "#f18a59" },
  4: { label: "Критический", code: "critical", color: "#dc3c3d" },
  5: { label: "Массовый", code: "wide_ranging", color: "#8b1e3f" },
};
export const HEALTH_IDS = [1, 2, 3, 4, 5];

export const TYPES: Record<string, string> = {
  Errors: "Ошибки", Availability: "Доступность", Latency: "Время ответа", Traffic: "Нагрузка", Saturation: "Насыщение ресурсов", Other: "Другое",
};
export type Pattern = "constant" | "random" | "sine" | "spike";
export const PATTERNS: { id: Pattern; label: string; hint: string }[] = [
  { id: "constant", label: "Постоянное", hint: "Всегда одно и то же число" },
  { id: "random", label: "Случайное", hint: "Каждый раз случайное число от и до" },
  { id: "sine", label: "Волна", hint: "Плавно растёт и падает от и до" },
  { id: "spike", label: "Всплески", hint: "Обычно низкое, время от времени подскакивает" },
];
export type BaseMode = "none" | "fixed" | "offset";
export type HealthMode = "none" | "auto" | "fixed" | "degrading" | "flapping";

/** Строка порога в форме; числа — текстом, чтобы поле можно было очистить. Пустая граница — без ограничения. */
export interface FormRow { status: number; from: string; to: string }
export interface MetricFormState {
  name: string; description: string; type: string; group: string; unit: string; period: string;
  objectName: string; objectCi: string; objectType: string;
  pattern: Pattern; min: string; max: string; wave: string; spike: string;
  baseMode: BaseMode; baseValue: string;
  rows: FormRow[]; selector: "best" | "worst";
  healthMode: HealthMode; healthStatus: number; flap: string; degrade: string;
}

const EMPTY: MetricFormState = {
  name: "", description: "", type: "Errors", group: "App", unit: "tps", period: "60", objectName: "", objectCi: "", objectType: "service",
  pattern: "random", min: "0", max: "10", wave: "60", spike: "15", baseMode: "none", baseValue: "", rows: [], selector: "worst",
  healthMode: "none", healthStatus: 1, flap: "5", degrade: "4",
};

/** Готовые заготовки новой метрики: заполнено всё, кроме названия. */
export const TEMPLATES: { label: string; state: MetricFormState }[] = [
  { label: "Ошибки", state: { ...EMPTY, type: "Errors", unit: "tps", pattern: "spike", min: "1", max: "12", baseMode: "fixed", baseValue: "2",
    rows: [{ status: 1, from: "0", to: "5" }, { status: 2, from: "5", to: "10" }, { status: 3, from: "10", to: "" }], healthMode: "auto" } },
  { label: "Доступность", state: { ...EMPTY, type: "Availability", unit: "%", pattern: "random", min: "94", max: "100", baseMode: "fixed", baseValue: "99",
    rows: [{ status: 1, from: "98", to: "100" }, { status: 2, from: "95", to: "98" }, { status: 3, from: "0", to: "95" }], healthMode: "auto" } },
  { label: "Время ответа", state: { ...EMPTY, type: "Latency", unit: "ms", pattern: "sine", min: "120", max: "900", baseMode: "fixed", baseValue: "300",
    rows: [{ status: 1, from: "0", to: "400" }, { status: 2, from: "400", to: "700" }, { status: 3, from: "700", to: "" }], healthMode: "auto" } },
  { label: "Нагрузка", state: { ...EMPTY, type: "Traffic", unit: "tps", pattern: "sine", min: "50", max: "500", baseMode: "offset", baseValue: "20" } },
];
export const BLANK = TEMPLATES[0].state;

const text = (v: number | null | undefined) => (v == null ? "" : String(v));

export function fromMetric(m: Metric): MetricFormState {
  const { values: v, baseline: b, thresholds: t, health: h } = m.config;
  const healthMode: HealthMode = !h.enabled ? "none" : h.calc_method !== "pattern" ? h.calc_method
    : h.health_pattern === "degrading" || h.health_pattern === "flapping" ? h.health_pattern : "fixed";
  return {
    name: m.metricName, description: m.metricDescription, type: m.metricType, group: m.metricGroup, unit: m.metricUnit, period: String(m.metricPeriodSec),
    objectName: m.objectName, objectCi: m.objectCi ?? "", objectType: m.objectType,
    pattern: v.pattern, min: text(v.value_min), max: text(v.value_max), wave: text(v.sine_period_min ?? 60), spike: text(v.spike_interval_min ?? 15),
    baseMode: b.enabled ? b.calc_method : "none", baseValue: text(b.calc_method === "fixed" ? b.fixed_value : b.offset_value),
    rows: t.enabled ? t.rows.map(r => ({ status: r.health_type, from: text(r.min_value), to: text(r.max_value) })) : [], selector: t.combination_selector,
    healthMode, healthStatus: h.calc_method === "fixed" ? h.fixed_status ?? 1 : 1, flap: text(h.flap_interval_min ?? 5), degrade: text(h.degrade_hours ?? 4),
  };
}

/** Число из поля: «1,5» и «1.5» — одно и то же; пусто или не число — null. */
export function num(s: string): number | null {
  const t = s.trim().replace(",", ".");
  return t === "" || !Number.isFinite(Number(t)) ? null : Number(t);
}
const whole = (s: string) => { const n = num(s); return n === null ? null : Math.round(n); };

/** Что не заполнено или противоречит: поле → сообщение. Пусто — форму можно сохранять. */
export function formErrors(f: MetricFormState): Partial<Record<"name" | "period" | "objectCi" | "values" | "baseline" | "thresholds" | "health", string>> {
  const e: ReturnType<typeof formErrors> = {};
  if (!f.name.trim()) e.name = "Укажите название";
  if ((whole(f.period) ?? 0) < 10) e.period = "Не чаще раза в 10 секунд";
  if (f.objectCi.trim() && !/^CI\d{8}$/.test(f.objectCi.trim())) e.objectCi = "Формат: CI и 8 цифр";
  const lo = num(f.min), hi = num(f.max);
  if (lo === null || (f.pattern !== "constant" && hi === null)) e.values = "Укажите значение числом";
  else if (f.pattern !== "constant" && lo > hi!) e.values = "«От» больше, чем «до»";
  else if (f.pattern === "sine" && (whole(f.wave) ?? 0) < 1) e.values = "Период волны — не меньше минуты";
  else if (f.pattern === "spike" && (whole(f.spike) ?? 0) < 1) e.values = "Интервал всплесков — не меньше минуты";
  if (f.baseMode !== "none" && num(f.baseValue) === null) e.baseline = "Укажите базовую линию числом";
  for (const r of f.rows) {
    const a = num(r.from), b = num(r.to);
    if ((r.from.trim() && a === null) || (r.to.trim() && b === null)) e.thresholds = "Границы порога — числа";
    else if (a === null && b === null) e.thresholds = "У порога должна быть хотя бы одна граница";
    else if (a !== null && b !== null && a > b) e.thresholds = "У порога «от» больше, чем «до»";
  }
  if (f.healthMode === "auto" && !f.rows.length) e.health = "Чтобы считать здоровье по порогам, добавьте пороги";
  if (f.healthMode === "flapping" && (whole(f.flap) ?? 0) < 1) e.health = "Интервал — не меньше минуты";
  if (f.healthMode === "degrading" && (whole(f.degrade) ?? 0) < 1) e.health = "Срок — не меньше часа";
  return e;
}

export function toBody(f: MetricFormState): MetricBody {
  const min = num(f.min) ?? 0;
  const pattern = f.healthMode === "degrading" || f.healthMode === "flapping" ? f.healthMode : null;
  return {
    metricName: f.name.trim(), metricDescription: f.description.trim(), metricType: f.type, metricGroup: f.group, metricUnit: f.unit.trim(),
    metricPeriodSec: whole(f.period) ?? 60, objectName: f.objectName.trim(), objectCi: f.objectCi.trim(), objectType: f.objectType.trim() || "service",
    values: { pattern: f.pattern, value_min: min, value_max: f.pattern === "constant" ? min : num(f.max) ?? min,
      sine_period_min: whole(f.wave) || 60, spike_interval_min: whole(f.spike) || 15 },
    baseline: { enabled: f.baseMode !== "none", calc_method: f.baseMode === "fixed" ? "fixed" : "offset",
      fixed_value: f.baseMode === "fixed" ? num(f.baseValue) : null, offset_value: f.baseMode === "offset" ? num(f.baseValue) : null },
    thresholds: { enabled: f.rows.length > 0, combination_selector: f.selector,
      rows: f.rows.map(r => ({ health_type: r.status, min_value: num(r.from), max_value: num(r.to) })) },
    health: { enabled: f.healthMode !== "none", calc_method: pattern ? "pattern" : f.healthMode === "fixed" ? "fixed" : "auto",
      fixed_status: f.healthMode === "fixed" ? f.healthStatus : null, health_pattern: pattern,
      flap_interval_min: whole(f.flap) || 5, degrade_hours: whole(f.degrade) || 4 },
  };
}

export const fmtNum = (v: number | null | undefined) => (v == null ? "—" : v.toLocaleString("ru-RU", { maximumFractionDigits: 2 }));
export const withUnit = (v: number | null | undefined, unit: string) => (v == null ? "—" : `${fmtNum(v)}${unit ? ` ${unit}` : ""}`);

/** Порог словами: «0–5», «от 10», «до 95». */
export function rangeText(from: number | null, to: number | null): string {
  if (from !== null && to !== null) return `${fmtNum(from)}–${fmtNum(to)}`;
  return from !== null ? `от ${fmtNum(from)}` : to !== null ? `до ${fmtNum(to)}` : "любое";
}

export function fmtAgo(iso: string | null): string {
  if (!iso) return "ещё не отправлялась";
  const d = new Date(iso), sec = Math.max(0, (Date.now() - d.getTime()) / 1000);
  if (sec < 60) return `${Math.floor(sec)} с назад`;
  if (sec < 3600) return `${Math.floor(sec / 60)} мин назад`;
  return d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}
