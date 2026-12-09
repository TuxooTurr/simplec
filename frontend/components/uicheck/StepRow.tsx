"use client";

import { useEffect, useState } from "react";
import { ArrowDown, ArrowUp, Copy, Trash2 } from "lucide-react";
import { Select } from "@/components/ui";
import { listTestDataConnections, type TestDataConnection } from "@/lib/api";
import { ACTIONS, LOCATORS, emptyTarget, type UiStep, type UiTarget } from "@/lib/uiCheckApi";

export const FIELD = "w-full rounded-md border border-border-main bg-bg-card px-2 py-1 text-xs text-text-main placeholder:text-text-muted/60 focus:outline-none focus:ring-2 focus:ring-primary/30";
const ROLES = ["", "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "tab", "menuitem", "option", "heading"];
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

// Подключения «Тестовых данных» — один запрос на все строки шагов (существующий API /api/testdata/connections).
let dbCache: Promise<TestDataConnection[]> | null = null;
export function useDbConnections() {
  const [list, setList] = useState<TestDataConnection[] | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    (dbCache ??= listTestDataConnections()).then(l => { if (alive) setList(l); }, e => {
      dbCache = null;
      if (alive) setErr((e as Error).message);
    });
    return () => { alive = false; };
  }, []);
  return { list, err };
}

const headersText = (h: Record<string, string>) => Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\n");
function parseHeaders(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const i = line.indexOf(":");
    if (i > 0 && line.slice(0, i).trim()) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

/** Заголовки «Имя: значение» построчно; недописанная строка не теряется, пока её набирают. */
function HeadersField({ value, onChange }: { value: Record<string, string>; onChange: (h: Record<string, string>) => void }) {
  const [text, setText] = useState(() => headersText(value));
  useEffect(() => {
    if (JSON.stringify(parseHeaders(text)) !== JSON.stringify(value)) setText(headersText(value));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value]);
  return (
    <textarea className={`${FIELD} h-12 basis-[45%] flex-1 font-mono`} value={text} spellCheck={false} aria-label="Заголовки запроса"
      placeholder={"Заголовки, по строке: Authorization: Bearer {{token}}"}
      onChange={e => { setText(e.target.value); onChange(parseHeaders(e.target.value)); }} />
  );
}

/** Сохранить значение шага в переменную {{имя}} для следующих шагов. */
function SaveVar({ step, set, pathLabel }: { step: UiStep; set: (p: Partial<UiStep>) => void; pathLabel: string }) {
  return (
    <span className="flex items-center gap-1 text-[11px] text-text-muted" title="Значение подставится в следующие шаги как {{имя}}">
      в переменную
      <input className={`${FIELD} w-28 font-mono`} value={step.save_as} placeholder="client_id"
        onChange={e => set({ save_as: e.target.value.replace(/[^A-Za-z0-9_]/g, "") })} aria-label="Имя переменной" />
      {step.save_as && (
        <input className={`${FIELD} w-36 font-mono`} value={step.save_path} placeholder={pathLabel}
          onChange={e => set({ save_path: e.target.value })} aria-label="Откуда взять значение" />
      )}
    </span>
  );
}

/**
 * Один шаг сценария: действие → нужные ему поля. Элемент («параметр фронта») — способ поиска + значение;
 * для «Подписи» подсказки берутся из снятых элементов страницы (datalist), роль и № совпадения уточняют выбор.
 */
export default function StepRow({ step, index, total, onChange, onMove, onRemove, onDuplicate, elementsListId, error }: {
  step: UiStep; index: number; total: number; onChange: (s: UiStep) => void; onMove: (d: -1 | 1) => void;
  onRemove: () => void; onDuplicate: () => void; elementsListId: string; error?: string;
}) {
  const meta = ACTIONS.find(a => a.id === step.action) ?? ACTIONS[0];
  const has = (f: (typeof meta.fields)[number]) => meta.fields.includes(f);
  const set = (patch: Partial<UiStep>) => onChange({ ...step, ...patch });
  const target = step.target ?? emptyTarget();
  const db = useDbConnections();
  const setTarget = (patch: Partial<UiTarget>) => set({ target: { ...target, ...patch } });
  const loc = LOCATORS.find(l => l.id === target.by) ?? LOCATORS[0];

  const changeAction = (a: string) => {
    const next = ACTIONS.find(x => x.id === a)!;
    set({ action: next.id, target: next.fields.includes("target") ? (step.target ?? emptyTarget()) : null,
      method: next.id === "api" ? (step.method || "GET") : step.method });
  };

  return (
    <li className={`rounded-lg border ${error ? "border-amber-400/70" : step.action === "todo" ? "border-dashed border-amber-400/70" : "border-border-main"} bg-bg-card p-2.5`}>
      <div className="flex items-start gap-2">
        <span className="mt-1 w-6 shrink-0 text-right font-mono text-xs text-text-muted">{index + 1}</span>
        <div className="grid flex-1 grid-cols-12 gap-2">
          <div className="col-span-3">
            <Select sm value={step.action} onChange={changeAction} aria-label={`Действие шага ${index + 1}`}>
              {ACTIONS.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
            </Select>
            <p className="mt-1 text-[10px] leading-tight text-text-muted">{meta.hint}</p>
          </div>

          <div className="col-span-9 flex flex-wrap items-start gap-2">
            {has("api") && (
              <div className="w-24 shrink-0">
                <Select sm value={step.method || "GET"} onChange={v => set({ method: v })} aria-label="HTTP-метод">
                  {METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                </Select>
              </div>
            )}
            {has("url") && (
              <input className={`${FIELD} min-w-[16rem] flex-1 font-mono`} value={step.url}
                placeholder={step.action === "api" ? "/clients/{{client_id}} или https://…" : "/builds или https://…"}
                onChange={e => set({ url: e.target.value })} aria-label="Адрес" />
            )}
            {has("api") && (
              <>
                <HeadersField value={step.headers} onChange={headers => set({ headers })} />
                {(!["GET", "HEAD"].includes(step.method || "GET") || step.body) && (
                  <textarea className={`${FIELD} h-12 basis-[45%] flex-1 font-mono`} value={step.body} spellCheck={false}
                    placeholder='Тело запроса: {"name": "{{name}}"}' onChange={e => set({ body: e.target.value })} aria-label="Тело запроса" />
                )}
                <label className="flex items-center gap-1 text-[11px] text-text-muted" title="Код или класс через запятую: 200, 2xx, 200,201, 4xx. Пусто — любой 2xx">
                  статус
                  <input className={`${FIELD} w-20 font-mono`} value={step.expect_status} placeholder="2xx"
                    onChange={e => set({ expect_status: e.target.value })} aria-label="Ожидаемый статус" />
                </label>
                <input className={`${FIELD} min-w-[10rem] flex-1 font-mono`} value={step.expect_json.join(", ")}
                  placeholder="поля ответа: id, items.0.name" title="Эти поля должны быть в JSON-ответе"
                  onChange={e => set({ expect_json: e.target.value.split(",").map(x => x.trim()).filter(Boolean) })} aria-label="Обязательные поля ответа" />
                <input className={`${FIELD} min-w-[10rem] flex-1`} value={step.text} placeholder="в ответе есть текст (необязательно)"
                  onChange={e => set({ text: e.target.value })} aria-label="Текст в ответе" />
                <label className="flex items-center gap-1 text-[11px] text-text-muted" title="Клиентский сертификат и Basic из подключения «Проверки UI»">
                  <input type="checkbox" checked={step.use_auth} onChange={e => set({ use_auth: e.target.checked })} /> подключение
                </label>
                <SaveVar step={step} set={set} pathLabel="поле: items.0.id" />
              </>
            )}
            {has("db") && (
              <>
                <div className="min-w-[14rem] flex-1">
                  {db.err ? <p className="text-[11px] text-red-600">Подключения не загружены: {db.err}</p> : (
                    <Select sm searchable value={step.connection_id} onChange={v => set({ connection_id: v })}
                      placeholder={db.list ? (db.list.length ? "База из «Тестовых данных»" : "Нет подключений — добавьте в «Тестовых данных»") : "Загружаю…"}
                      aria-label="Подключение к БД">
                      {(db.list ?? []).map(c => <option key={c.id} value={c.id}>{c.display_name || c.db_name}{c.host ? ` · ${c.host}` : ""}</option>)}
                      {step.connection_id && db.list && !db.list.some(c => c.id === step.connection_id) && (
                        <option value={step.connection_id}>Подключение {step.connection_id} не найдено</option>
                      )}
                    </Select>
                  )}
                </div>
                <label className="flex items-center gap-1 text-[11px] text-text-muted" title="«>=1», «0», «=3», «<=10». Пусто — не проверять">
                  строк
                  <input className={`${FIELD} w-16 font-mono`} value={step.expect_rows} placeholder=">=1"
                    onChange={e => set({ expect_rows: e.target.value })} aria-label="Ожидаемое число строк" />
                </label>
                <textarea className={`${FIELD} h-14 basis-full font-mono`} value={step.sql} spellCheck={false}
                  placeholder="SELECT id, phone FROM clients WHERE status = 'active'" onChange={e => set({ sql: e.target.value })} aria-label="SQL-запрос" />
                <input className={`${FIELD} min-w-[12rem] flex-1`} value={step.text} placeholder="значение в первой строке (необязательно)"
                  onChange={e => set({ text: e.target.value })} aria-label="Значение в первой строке" />
                <SaveVar step={step} set={set} pathLabel="колонка (по умолч. 1-я)" />
              </>
            )}
            {has("target") && (
              <>
                <div className="w-28 shrink-0">
                  <Select sm value={target.by} onChange={v => setTarget({ by: v as UiTarget["by"] })} aria-label="Способ поиска элемента">
                    {LOCATORS.map(l => <option key={l.id} value={l.id}>{l.label}</option>)}
                  </Select>
                </div>
                <input className={`${FIELD} min-w-[12rem] flex-1 ${target.by === "text" ? "" : "font-mono"}`} value={target.value}
                  placeholder={loc.placeholder} list={target.by === "text" ? elementsListId : undefined}
                  onChange={e => setTarget({ value: e.target.value })} aria-label="Элемент страницы" />
                <div className="w-28 shrink-0" title="Роль элемента в дереве доступности — сужает поиск">
                  <Select sm value={target.role} onChange={v => setTarget({ role: v })} aria-label="Роль элемента">
                    {ROLES.map(r => <option key={r} value={r}>{r || "любая роль"}</option>)}
                  </Select>
                </div>
                <label className="flex items-center gap-1 text-[11px] text-text-muted" title="Если совпадений несколько — какое по счёту взять">
                  №<input type="number" min={1} max={51} className={`${FIELD} w-12`} value={target.index + 1}
                    onChange={e => setTarget({ index: Math.max(0, Math.min(50, Number(e.target.value) - 1 || 0)) })} />
                </label>
                {target.by === "text" && (
                  <label className="flex items-center gap-1 text-[11px] text-text-muted" title="Только точное совпадение подписи">
                    <input type="checkbox" checked={target.exact} onChange={e => setTarget({ exact: e.target.checked })} /> точно
                  </label>
                )}
              </>
            )}
            {has("value") && (
              <input className={`${FIELD} min-w-[10rem] flex-1`} value={step.value} placeholder="Что ввести"
                onChange={e => set({ value: e.target.value })} aria-label="Значение" />
            )}
            {has("key") && (
              <input className={`${FIELD} w-40 font-mono`} value={step.key} placeholder="Enter"
                onChange={e => set({ key: e.target.value })} aria-label="Клавиша" />
            )}
            {has("text") && (
              <input className={`${FIELD} min-w-[14rem] flex-1`} value={step.text}
                placeholder={step.action === "assert_url" ? "/builds" : "Текст на странице"}
                onChange={e => set({ text: e.target.value })} aria-label="Текст" />
            )}
            {has("name") && (
              <input className={`${FIELD} w-48`} value={step.name} placeholder="имя-скриншота"
                onChange={e => set({ name: e.target.value })} aria-label="Имя скриншота" />
            )}
            {has("timeout") && (
              <label className="flex items-center gap-1 whitespace-nowrap text-[11px] text-text-muted" title="Сколько ждать, секунд; 0 — по умолчанию MCP">
                ждать, с<input type="number" min={0} max={300} className={`${FIELD} w-14`} value={step.timeout_s}
                  onChange={e => set({ timeout_s: Math.max(0, Math.min(300, Number(e.target.value) || 0)) })} />
              </label>
            )}
            <input className={`${FIELD} basis-full text-text-muted`} value={step.note} placeholder="Описание шага (исходный текст из Zephyr/требований)"
              onChange={e => set({ note: e.target.value })} aria-label="Описание шага" />
            {(step.expected || step.action === "todo") && (
              <input className={`${FIELD} basis-full text-text-muted`} value={step.expected} placeholder="Ожидаемый результат"
                onChange={e => set({ expected: e.target.value })} aria-label="Ожидаемый результат" />
            )}
            {error && <p className="basis-full text-[11px] text-amber-700 dark:text-amber-400">{error}</p>}
          </div>
        </div>
        <div className="flex shrink-0 flex-col gap-0.5">
          <button type="button" className="rounded p-1 text-text-muted hover:bg-bg-subtle hover:text-text-main disabled:opacity-30"
            disabled={index === 0} onClick={() => onMove(-1)} title="Выше" aria-label="Переместить шаг выше"><ArrowUp className="h-3.5 w-3.5" /></button>
          <button type="button" className="rounded p-1 text-text-muted hover:bg-bg-subtle hover:text-text-main disabled:opacity-30"
            disabled={index === total - 1} onClick={() => onMove(1)} title="Ниже" aria-label="Переместить шаг ниже"><ArrowDown className="h-3.5 w-3.5" /></button>
          <button type="button" className="rounded p-1 text-text-muted hover:bg-bg-subtle hover:text-text-main"
            onClick={onDuplicate} title="Дублировать" aria-label="Дублировать шаг"><Copy className="h-3.5 w-3.5" /></button>
          <button type="button" className="rounded p-1 text-text-muted hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-900/30"
            onClick={onRemove} title="Удалить шаг" aria-label="Удалить шаг"><Trash2 className="h-3.5 w-3.5" /></button>
        </div>
      </div>
    </li>
  );
}
