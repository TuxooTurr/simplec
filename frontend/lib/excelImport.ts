/**
 * Импорт списка Jira tool из Excel — чистая логика без интерфейса (окно — components/jiratool/ExcelImportModal.tsx).
 *
 * Строка файла → одна или несколько задач:
 *   * ключи Jira берутся из колонки «ключ» (несколько в ячейке: «SBER911-1, SBER911-2» или «SBER911-30483, 30465» —
 *     короткий номер получает префикс предыдущего ключа); каждая — своя задача, данные подтягиваются из Jira;
 *   * строка без ключа — задача Shark (черновик): тема и поля Jira берутся из файла;
 *   * дата («17 нояб.», «17.11.2026», «2027», «Q1 2027») фильтрует строки диапазоном «с — по»; без года — год,
 *     ближайший к опорной дате (в декабре «29 янв.» — январь следующего года);
 *   * люди: одна фамилия, найденная в справочнике, — в поле направления (или «Тестировщик»), иначе текст
 *     остаётся в своём поле с названием колонки;
 *   * «Стадия» — ручной «Статус (st)» по таблице «значение файла → статус Shark»;
 *   * режим «по датам»: каждая дата — свой список (у задачи list = подпись даты), «Команда» — папки внутри списка.
 * Профиль сопоставления хранит выбор по названию колонки: формат файла поменялся — профиль правится, код не нужен.
 */
import { FIELD_BY_ID } from "./jiraModel";
import { ROLE_FIELDS, type Participant, type TaskList } from "./jiraTool";

export type ExcelTarget = "skip" | "key" | "folder" | "date" | "stage" | "tester" | "new-own"
  | `role:${string}` | `jira:${string}` | `own:${string}`;

export interface ExcelItem {
  /** Ключ Jira; нет — задача Shark (черновик) с полями fields. */
  key?: string;
  fields?: Record<string, string>;
  folder?: string;
  /** Свои поля: id → значение. */
  values: Record<string, string>;
  /** Ручной «Статус (st)». */
  stage?: string;
  /** Направление → id человека из справочника. */
  roles: Record<string, string>;
  tester?: string;
  /** Режим «по датам»: подпись даты строки — по ней задача попадает в свой список («17.11.2026», «2027», «Q1 2027»). */
  list?: string;
}

export interface ExcelProfile {
  id: string;
  name: string;
  /** Название колонки (нормализованное) → куда она идёт. */
  map: Record<string, ExcelTarget>;
  /** Значение «Стадии» в файле (нормализованное) → статус (st) Shark; "" — не ставить. */
  stageMap: Record<string, string>;
  drafts: boolean;
  /** Каждая дата — свой список (нет — как раньше: один список). */
  byDate?: boolean;
  listPrefix?: string;
}

export const norm = (s: string) => s.trim().toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ");

/* ── Ключи Jira ─────────────────────────────────────────────────────────────── */

const KEY_TOKEN = /([A-Z][A-Z0-9_]+)-(\d+)|\b(\d{3,})\b/g;

/** Все ключи ячейки: «SBER911-30483, 30465, 30464» → три ключа; короткий номер — с префиксом предыдущего. */
export function parseKeys(cell: string): string[] {
  const out: string[] = [];
  let prefix = "";
  for (const m of (cell ?? "").toUpperCase().matchAll(KEY_TOKEN)) {
    if (m[1]) { prefix = m[1]; out.push(`${m[1]}-${m[2]}`); }
    else if (prefix) out.push(`${prefix}-${m[3]}`);
  }
  return Array.from(new Set(out));
}

/* ── Даты ───────────────────────────────────────────────────────────────────── */

const MONTHS: [RegExp, number][] = [
  [/^янв/, 1], [/^фев/, 2], [/^мар/, 3], [/^апр/, 4], [/^ма[йя]/, 5], [/^июн/, 6], [/^июл/, 7], [/^авг/, 8],
  [/^сен/, 9], [/^окт/, 10], [/^ноя/, 11], [/^дек/, 12],
];
const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/** Год для даты без года: тот из (опорный−1, опорный, опорный+1), при котором дата ближе к опорной («29 янв.» в декабре — следующий год). */
function nearestYear(month: number, day: number, ref: string): number {
  const r = new Date(`${ref}T00:00:00Z`).getTime();
  const y0 = Number(ref.slice(0, 4));
  return [y0 - 1, y0, y0 + 1].sort((a, b) =>
    Math.abs(Date.UTC(a, month - 1, day) - r) - Math.abs(Date.UTC(b, month - 1, day) - r))[0];
}

/**
 * Дата ячейки как отрезок «с — по» (ISO): день — один день, «2027» — весь год, «Q1 2027» / «1 кв. 2027» — квартал.
 * Без года — год, ближайший к опорной дате ref (ISO). Не распознано или пусто — null.
 */
export function parseDateCell(raw: string, ref: string): { from: string; to: string } | null {
  const s = norm(raw ?? "");
  if (!s) return null;
  let m = /^(\d{4})$/.exec(s);
  if (m) return { from: iso(+m[1], 1, 1), to: iso(+m[1], 12, 31) };
  m = /^(?:q([1-4])|([1-4])\s*(?:кв\.?|квартал))\s*(\d{4})?$/.exec(s);
  if (m) {
    const q = Number(m[1] ?? m[2]), y = m[3] ? +m[3] : Number(ref.slice(0, 4));
    const last = new Date(Date.UTC(y, q * 3, 0)).getUTCDate();
    return { from: iso(y, q * 3 - 2, 1), to: iso(y, q * 3, last) };
  }
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) { const d = iso(+m[1], +m[2], +m[3]); return { from: d, to: d }; }
  m = /^(\d{1,2})\.(\d{1,2})(?:\.(\d{2,4}))?/.exec(s);
  if (m) {
    const y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : nearestYear(+m[2], +m[1], ref);
    const d = iso(y, +m[2], +m[1]);
    return { from: d, to: d };
  }
  m = /^(\d{1,2})\s+([а-я]+)\.?(?:\s+(\d{4}))?/.exec(s);
  if (m) {
    const month = MONTHS.find(([re]) => re.test(m![2]))?.[1];
    if (!month) return null;
    const d = iso(m[3] ? +m[3] : nearestYear(month, +m[1], ref), month, +m[1]);
    return { from: d, to: d };
  }
  return null;
}

/** Подпись даты для названия списка: день — «17.11.2026», весь год — «2027», квартал — «Q1 2027»; иначе текст ячейки. */
export function dateLabel(raw: string, d: { from: string; to: string } | null): string {
  if (!d) return (raw ?? "").trim();
  const [fy, fm, fd] = d.from.split("-"), [ty, tm] = d.to.split("-");
  if (d.from === d.to) return `${fd}.${fm}.${fy}`;
  if (fy === ty && fm === "01" && tm === "12") return fy;
  if (fy === ty && Number(tm) - Number(fm) === 2 && Number(fm) % 3 === 1) return `Q${(Number(fm) + 2) / 3} ${fy}`;
  return `${fd}.${fm}.${fy}–${d.to.split("-").reverse().join(".")}`;
}

export const NO_DATE_LIST = "Без даты";

/** Попадает ли дата строки в фильтр: пустая граница — без ограничения; нет даты — по галочке noDate. */
export function inRange(cell: { from: string; to: string } | null, from: string, to: string, noDate: boolean): boolean {
  if (!cell) return noDate;
  return (!from || cell.to >= from) && (!to || cell.from <= to);
}

/* ── Люди ───────────────────────────────────────────────────────────────────── */

/**
 * Человек справочника по тексту ячейки: одна фамилия или «Фамилия Имя» (скобки отбрасываются). Несколько людей
 * («Гулян, Новиков»), нет совпадения или совпадений больше одного — undefined: текст остаётся в своём поле.
 */
export function matchPerson(cell: string, people: Participant[]): Participant | undefined {
  const text = norm((cell ?? "").replace(/\([^)]*\)/g, " "));
  if (!text || /[,;/]|\sи\s/.test(text)) return undefined;
  const exact = people.filter(p => norm(p.name) === text);
  if (exact.length === 1) return exact[0];
  const first = text.split(" ")[0];
  const hits = people.filter(p => norm(p.name).split(" ").includes(first));
  return hits.length === 1 ? hits[0] : undefined;
}

/* ── Колонки ────────────────────────────────────────────────────────────────── */

const ROLE_HEADERS: [RegExp, string][] = [
  [/^(дизайн|дизайнер|design)$/, "design"], [/^(аналитик|аналитика|analytics|ba)$/, "analytics"],
  [/^(бэк|бек|back|back-end|backend|бэкенд)$/, "back"], [/^(фронт|front|front-end|frontend|фронтенд)$/, "front"],
  [/^(mobile|мобайл|мобильная разработка)$/, "mobile"], [/^(devops|девопс)$/, "dev"],
];

/** Куда по умолчанию идёт колонка — по названию и содержимому. */
export function guessTarget(header: string, rows: string[][], col: number, list: TaskList | null): ExcelTarget {
  const h = norm(header);
  const sample = rows.slice(1, 30).map(r => r[col] ?? "");
  if (/^(ключ|key|jira|номер задачи|номер|issue key|линк из jira|ссылка на jira|задача jira)$/.test(h)
      || (h && sample.filter(v => parseKeys(v).length && /[A-Z]+-\d+/i.test(v)).length >= 3)) return "key";
  if (/(^| )(дата|релиз)/.test(h)) return "date";
  if (/^(стадия|статус работы|статус \(st\))$/.test(h)) return "stage";
  if (/^(задача|название|наименование|тема|описание задачи|summary)$/.test(h)) return "jira:summary";
  if (/^(тест|тестировщик|qa|тест \/ прочие|тестирование)$/.test(h)) return "tester";
  const role = ROLE_HEADERS.find(([re]) => re.test(h));
  if (role) return `role:${role[1]}`;
  if (/^(папка|folder|раздел|команда|команда разработки)$/.test(h)) return "folder";
  const own = list?.ownFields.find(f => norm(f.name) === h);
  if (own) return `own:${own.id}`;
  const jira = Object.values(FIELD_BY_ID).find(f => norm(f.name) === h || norm(f.id) === h);
  if (jira) return `jira:${jira.id}`;
  return h ? "new-own" : "skip";
}

/** Сопоставление колонок: из профиля по названию колонки (если цель ещё есть), остальное — по guessTarget. */
export function mapColumns(header: string[], rows: string[][], list: TaskList | null, profile?: ExcelProfile): ExcelTarget[] {
  const ownIds = new Set(list?.ownFields.map(f => f.id) ?? []);
  return header.map((h, c) => {
    const saved = profile?.map[norm(h)];
    if (saved && (!saved.startsWith("own:") || ownIds.has(saved.slice(4)))) return saved;
    return guessTarget(h, rows, c, list);
  });
}

export const roleLabel = (id: string) => ROLE_FIELDS.find(f => f.id === id)?.label ?? id;

/* ── Сборка ─────────────────────────────────────────────────────────────────── */

export interface BuildInput {
  header: string[];
  rows: string[][];
  map: ExcelTarget[];
  people: Participant[];
  /** Значение «Стадии» (нормализованное) → статус (st); "" — не ставить. */
  stageMap: Record<string, string>;
  dateFrom: string;
  dateTo: string;
  noDate: boolean;
  /** Опорная дата (ISO) для дат без года. */
  refDate: string;
  drafts: boolean;
  /** Каждая дата — свой список: у задачи заполняется list. */
  byDate?: boolean;
  /** Новый id своего поля (для «Новое своё поле» и запасных полей людей). */
  newId: () => string;
}

export interface BuildResult {
  items: ExcelItem[];
  /** Новые свои поля (текст), которые нужно создать в списке. */
  newOwn: { id: string; name: string }[];
  jiraCols: string[];
  stats: { rows: number; inRange: number; jira: number; drafts: number; skipped: number; peopleMatched: number; peopleText: number };
}

export function buildImport(x: BuildInput): BuildResult {
  const col = (t: ExcelTarget) => x.map.indexOf(t);
  const keyCol = col("key"), dateCol = col("date"), stageCol = col("stage"), folderCol = col("folder"), summaryCol = col("jira:summary");
  const newOwn: { id: string; name: string }[] = [];
  const ownOf = new Map<number, string>();
  const fallback = new Map<number, string>();          // колонки людей → запасное своё поле (создаётся при первом тексте)
  const ownFor = (c: number) => {
    if (!fallback.has(c)) {
      const id = x.newId();
      fallback.set(c, id);
      newOwn.push({ id, name: (x.header[c] || `Колонка ${c + 1}`).trim().slice(0, 60) });
    }
    return fallback.get(c)!;
  };
  x.map.forEach((t, c) => {
    if (t === "new-own") { const id = x.newId(); ownOf.set(c, id); newOwn.push({ id, name: (x.header[c] || `Колонка ${c + 1}`).trim().slice(0, 60) }); }
    else if (t.startsWith("own:")) ownOf.set(c, t.slice(4));
  });
  const stats = { rows: 0, inRange: 0, jira: 0, drafts: 0, skipped: 0, peopleMatched: 0, peopleText: 0 };
  const items: ExcelItem[] = [];
  const seen = new Set<string>();
  for (const r of x.rows) {
    if (!r.some(v => v.trim())) continue;
    stats.rows++;
    const date = dateCol >= 0 ? parseDateCell(r[dateCol] ?? "", x.refDate) : null;
    if (dateCol >= 0 && !inRange(date, x.dateFrom, x.dateTo, x.noDate)) continue;
    stats.inRange++;
    const base: ExcelItem = { values: {}, roles: {} };
    if (x.byDate) base.list = dateLabel(r[dateCol] ?? "", date) || NO_DATE_LIST;
    if (folderCol >= 0 && r[folderCol]?.trim()) base.folder = r[folderCol].trim();
    if (stageCol >= 0) { const st = x.stageMap[norm(r[stageCol] ?? "")]; if (st) base.stage = st; }
    for (const [c, id] of ownOf) { const v = (r[c] ?? "").trim(); if (v) base.values[id] = v; }
    x.map.forEach((t, c) => {
      const v = (r[c] ?? "").trim();
      if (!v || (t !== "tester" && !t.startsWith("role:"))) return;
      const person = matchPerson(v, x.people);
      if (person) {
        stats.peopleMatched++;
        if (t === "tester") base.tester = person.id; else base.roles[t.slice(5)] = person.id;
      } else {
        stats.peopleText++;
        base.values[ownFor(c)] = v;
      }
    });
    const keys = keyCol >= 0 ? parseKeys(r[keyCol] ?? "") : [];
    if (keys.length) {
      for (const key of keys) {
        const once = `${base.list ?? ""}|${key}`;   // тот же ключ дважды в одном списке — берём первую строку
        if (seen.has(once)) continue;
        seen.add(once);
        items.push({ ...base, key, values: { ...base.values }, roles: { ...base.roles } });
        stats.jira++;
      }
      continue;
    }
    const summary = (summaryCol >= 0 ? r[summaryCol] : "")?.trim()
      || x.map.map((t, c) => (t.startsWith("jira:") || t === "new-own" ? (r[c] ?? "").trim() : "")).find(Boolean) || "";
    if (!x.drafts || !summary) { stats.skipped++; continue; }
    const fields: Record<string, string> = { summary, issuetype: "Задача" };
    x.map.forEach((t, c) => { if (t.startsWith("jira:") && t !== "jira:summary" && r[c]?.trim()) fields[t.slice(5)] = r[c].trim(); });
    items.push({ ...base, fields });
    stats.drafts++;
  }
  const jiraCols = Array.from(new Set(x.map.filter(t => t.startsWith("jira:"))));
  return { items, newOwn, jiraCols, stats };
}

/* ── Профили (localStorage, попадают в резервную копию раздела Jira tool) ────── */

const PROFILES_KEY = "st_jira_excel_profiles";

export function loadProfiles(): ExcelProfile[] {
  try {
    const raw = JSON.parse(localStorage.getItem(PROFILES_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter(p => p && p.id && p.name && p.map) : [];
  } catch { return []; }
}

export function saveProfiles(list: ExcelProfile[]): void {
  try { localStorage.setItem(PROFILES_KEY, JSON.stringify(list)); } catch { /* не запомнится */ }
}
