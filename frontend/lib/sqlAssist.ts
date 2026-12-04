/* Подсказки и проверка SQL для формы SQL Job: без внешних библиотек и без связи с БД —
   словарь команд и функций, разбор текста до курсора и быстрые проверки перед сохранением. */

/** Команды и ключевые слова: подставляются заглавными с пробелом после. */
const KEYWORDS = [
  "SELECT", "FROM", "WHERE", "UPDATE", "SET", "INSERT INTO", "VALUES", "DELETE FROM", "RETURNING",
  "JOIN", "LEFT JOIN", "RIGHT JOIN", "INNER JOIN", "FULL JOIN", "CROSS JOIN", "ON", "USING",
  "AND", "OR", "NOT", "NULL", "IS NULL", "IS NOT NULL", "IN", "EXISTS", "BETWEEN", "LIKE", "ILIKE", "AS", "DISTINCT",
  "GROUP BY", "ORDER BY", "HAVING", "LIMIT", "OFFSET", "UNION", "UNION ALL", "ALL", "ANY",
  "CASE", "WHEN", "THEN", "ELSE", "END", "ASC", "DESC", "WITH", "TRUE", "FALSE", "DEFAULT", "INTERVAL",
  "BEGIN", "COMMIT", "ROLLBACK", "TRUNCATE", "CREATE TABLE", "ALTER TABLE", "DROP TABLE",
];

/** Функции: подставляются со скобками, курсор встаёт внутрь. */
const FUNCTIONS = [
  "COALESCE", "COUNT", "SUM", "AVG", "MIN", "MAX", "CAST", "EXTRACT", "UPPER", "LOWER", "TRIM", "SUBSTRING",
  "LENGTH", "ROUND", "TO_CHAR", "TO_TIMESTAMP", "TO_DATE", "DATE_TRUNC", "NOW", "NULLIF", "CONCAT", "ABS",
];

/** Константы без скобок. */
const CONSTANTS = ["CURRENT_TIMESTAMP", "CURRENT_DATE"];

/** Таблица и поля Quartz из шаблона джоба и метка времени запуска. */
const SNIPPETS = ["{nextfiretime}", "qrtz_triggers", "next_fire_time", "trigger_name", "trigger_group", "trigger_state"];

export interface SqlSuggestion { label: string; insert: string; caret: number; kind: "keyword" | "function" | "snippet" }

const ALL: SqlSuggestion[] = [
  ...KEYWORDS.map(k => ({ label: k, insert: `${k} `, caret: k.length + 1, kind: "keyword" as const })),
  ...FUNCTIONS.map(f => ({ label: `${f}()`, insert: `${f}()`, caret: f.length + 1, kind: "function" as const })),
  ...CONSTANTS.map(c => ({ label: c, insert: `${c} `, caret: c.length + 1, kind: "keyword" as const })),
  ...SNIPPETS.map(s => ({ label: s, insert: s, caret: s.length, kind: "snippet" as const })),
];

/** Внутри строкового литерала до позиции? Одинарные кавычки, '' — экранированная кавычка. */
function inString(text: string): boolean {
  return ((text.match(/'/g) ?? []).length % 2) === 1;
}

/** Набираемое слово перед курсором (буквы, цифры, _, открывающая «{» метки) и его начало. */
export function wordAt(text: string, pos: number): { word: string; start: number } {
  const before = text.slice(0, pos);
  const m = before.match(/\{?[A-Za-z_][A-Za-z0-9_]*$/) ?? before.match(/\{$/);
  if (!m) return { word: "", start: pos };
  return { word: m[0], start: pos - m[0].length };
}

/** Подсказки для слова перед курсором: от 2 символов (или «{»), не в строке, без полного совпадения. */
export function suggest(text: string, pos: number, limit = 8): { items: SqlSuggestion[]; start: number } {
  const { word, start } = wordAt(text, pos);
  if (!word || (word.length < 2 && word !== "{") || inString(text.slice(0, start))) return { items: [], start };
  const w = word.toLowerCase();
  const hits = ALL.filter(s => s.label.toLowerCase().startsWith(w) && s.label.toLowerCase() !== w);
  // Сначала ключевые слова, потом функции и поля; внутри — короче выше.
  const rank = { keyword: 0, function: 1, snippet: 2 };
  hits.sort((a, b) => rank[a.kind] - rank[b.kind] || a.label.length - b.label.length);
  return { items: hits.slice(0, limit), start };
}

/** Подставить подсказку вместо набираемого слова: новый текст и позиция курсора. */
export function applySuggestion(text: string, pos: number, start: number, s: SqlSuggestion): { text: string; caret: number } {
  // Пробел после ключевого слова не удваиваем, если он уже есть.
  const after = text.slice(pos);
  const insert = s.insert.endsWith(" ") && /^\s/.test(after) ? s.insert.trimEnd() : s.insert;
  return { text: text.slice(0, start) + insert + after, caret: start + Math.min(s.caret, insert.length) };
}

export interface SqlIssue { level: "error" | "warning"; text: string }

const STATEMENTS = ["SELECT", "UPDATE", "INSERT", "DELETE", "WITH", "MERGE", "CALL", "BEGIN", "TRUNCATE", "CREATE", "ALTER", "DROP"];

/** Убрать комментарии и строковые литералы — чтобы скобки и слова внутри них не мешали проверке. */
function strip(sql: string): string {
  return sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/'(?:[^']|'')*'/g, "''");
}

/** Быстрая проверка перед сохранением. Ошибки блокируют сохранение, предупреждения — нет. */
export function validateSql(sql: string): SqlIssue[] {
  const issues: SqlIssue[] = [];
  const src = sql.trim();
  if (!src) return [{ level: "error", text: "SQL пуст" }];

  const noComments = src.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
  if (((noComments.match(/'/g) ?? []).length % 2) === 1) issues.push({ level: "error", text: "Не закрыта одинарная кавычка" });
  if (((noComments.match(/"/g) ?? []).length % 2) === 1) issues.push({ level: "error", text: "Не закрыта двойная кавычка" });
  if (/\/\*(?![\s\S]*\*\/)/.test(src)) issues.push({ level: "error", text: "Не закрыт комментарий /* … */" });

  const code = strip(src);
  let depth = 0;
  for (const ch of code) {
    if (ch === "(") depth++;
    if (ch === ")" && --depth < 0) break;
  }
  if (depth > 0) issues.push({ level: "error", text: `Не закрыто скобок: ${depth}` });
  if (depth < 0) issues.push({ level: "error", text: "Лишняя закрывающая скобка" });

  const first = code.trim().split(/\s+/)[0]?.toUpperCase() ?? "";
  if (!STATEMENTS.includes(first)) {
    issues.push({ level: "error", text: `Запрос должен начинаться с команды (${STATEMENTS.slice(0, 4).join(", ")} …), а не с «${first.slice(0, 20)}»` });
  }
  const up = code.toUpperCase();
  if (first === "UPDATE" && !/\bSET\b/.test(up)) issues.push({ level: "error", text: "В UPDATE нет SET" });
  if (first === "INSERT" && !/\bINTO\b/.test(up)) issues.push({ level: "error", text: "В INSERT нет INTO" });
  if (first === "SELECT" && !/\bFROM\b/.test(up) && /\b[a-z_][a-z0-9_]*\.[a-z_]/i.test(code)) {
    issues.push({ level: "warning", text: "В SELECT нет FROM" });
  }
  if ((first === "UPDATE" || first === "DELETE") && !/\bWHERE\b/.test(up)) {
    issues.push({ level: "warning", text: `${first} без WHERE изменит все строки таблицы` });
  }
  if (/;\s*\S/.test(code)) issues.push({ level: "warning", text: "Несколько запросов через «;» — драйвер может выполнить только первый" });

  const unknown = [...new Set((src.match(/\{[^{}\s]*\}/g) ?? []).filter(p => p !== "{nextfiretime}"))];
  if (unknown.length) issues.push({ level: "warning", text: `Неизвестные метки ${unknown.join(", ")} — заменяется только {nextfiretime}` });
  return issues;
}
