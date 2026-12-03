"use client";

import { ArrowDown, ArrowUp, Copy, Trash2 } from "lucide-react";
import { Select } from "@/components/ui";
import { ACTIONS, LOCATORS, emptyTarget, type UiStep, type UiTarget } from "@/lib/uiCheckApi";

export const FIELD = "w-full rounded-md border border-border-main bg-bg-card px-2 py-1 text-xs text-text-main placeholder:text-text-muted/60 focus:outline-none focus:ring-2 focus:ring-primary/30";
const ROLES = ["", "button", "link", "textbox", "searchbox", "combobox", "checkbox", "radio", "tab", "menuitem", "option", "heading"];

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
  const setTarget = (patch: Partial<UiTarget>) => set({ target: { ...target, ...patch } });
  const loc = LOCATORS.find(l => l.id === target.by) ?? LOCATORS[0];

  const changeAction = (a: string) => {
    const next = ACTIONS.find(x => x.id === a)!;
    set({ action: next.id, target: next.fields.includes("target") ? (step.target ?? emptyTarget()) : null });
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
            {has("url") && (
              <input className={`${FIELD} min-w-[16rem] flex-1 font-mono`} value={step.url} placeholder="/builds или https://…"
                onChange={e => set({ url: e.target.value })} aria-label="Адрес" />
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
