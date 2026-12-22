"use client";

/** Общие элементы генератора инцидентов и генератора чата: корзины, выбор услуг, счётчик, переключатель, панель отправки. */

import { useState, type ReactNode } from "react";
import { Check, Copy, Loader2, Minus, Pencil, Plus, Search, Send, Trash2 } from "lucide-react";
import ScenarioIcon from "@/components/incidents/ScenarioIcon";
import { BTN, INPUT } from "@/components/incidents/ui";
import type { IncPriority, IncService } from "@/lib/incidentGenApi";

export const CARD = "rounded-xl border border-border-main bg-bg-card";
export const TITLE = "text-sm font-semibold text-text-main";
export const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40";
export const ICON_BTN = `rounded-lg p-1.5 text-text-muted transition-colors hover:bg-bg-muted hover:text-text-main ${FOCUS}`;
export const ICON_BTN_DANGER = `rounded-lg p-1.5 text-text-muted transition-colors hover:bg-red-50 hover:text-red-500 dark:hover:bg-red-950/40 ${FOCUS}`;

const DOT: Record<string, string> = { LOW: "bg-slate-400", MEDIUM: "bg-amber-400", HIGH: "bg-orange-500", CRITICAL: "bg-red-600" };
/** Цвет приоритета. Рядом всегда стоит его название: одним цветом смысл не передаём. */
export function PriorityDot({ priority }: { priority: string }) {
  return <span aria-hidden className={`inline-block h-2 w-2 flex-none rounded-full ${DOT[priority as IncPriority] ?? "bg-border-main"}`} />;
}

/** Счётчик «− 2 +»; число можно и ввести. Ноль приглушён, чтобы в таблице были видны только заполненные ячейки. */
export function Stepper({ value, max, label, onChange }: { value: number; max: number; label: string; onChange: (n: number) => void }) {
  const btn = `flex h-7 w-7 flex-none items-center justify-center rounded-md text-text-muted transition-colors hover:bg-bg-muted hover:text-text-main
    disabled:pointer-events-none disabled:opacity-30 ${FOCUS}`;
  return (
    <div className={`mx-auto inline-flex items-center rounded-lg border p-0.5 transition-colors
      ${value ? "border-primary/40 bg-primary/10" : "border-border-main bg-[var(--color-input-bg)]"}`}>
      <button type="button" className={btn} disabled={!value} aria-label={`Меньше: ${label}`} onClick={() => onChange(value - 1)}><Minus className="h-3.5 w-3.5" /></button>
      <input inputMode="numeric" value={value} aria-label={label} onFocus={e => e.target.select()}
        onChange={e => onChange(Number(e.target.value.replace(/\D/g, "")) || 0)}
        className={`w-7 bg-transparent text-center text-sm tabular-nums focus:outline-none ${value ? "font-semibold text-primary" : "text-text-muted"}`} />
      <button type="button" className={btn} disabled={value >= max} aria-label={`Больше: ${label}`} onClick={() => onChange(value + 1)}><Plus className="h-3.5 w-3.5" /></button>
    </div>
  );
}

/** Переключатель из двух-трёх вариантов. */
export function Segmented<T extends string>({ value, options, label, onChange }: {
  value: T; options: { value: T; label: string }[]; label: string; onChange: (v: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-lg bg-bg-muted p-0.5">
      {options.map(o => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value} onClick={() => onChange(o.value)}
          className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${FOCUS}
            ${o.value === value ? "bg-bg-card text-text-main shadow-sm" : "text-text-muted hover:text-text-main"}`}>{o.label}</button>
      ))}
    </div>
  );
}

/** Услуга: название крупно, код КЭ под ним. */
export function ServiceName({ service, children }: { service: Pick<IncService, "ci" | "name">; children?: ReactNode }) {
  return (
    <span className="block min-w-0">
      <span className="block truncate text-sm font-medium text-text-main" title={service.name}>{service.name}</span>
      <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-text-muted"><span className="font-mono">{service.ci}</span>{children}</span>
    </span>
  );
}

/** Выбор услуг: строка целиком — флажок. Поиск появляется, когда список длинный. */
export function ServicePicker({ services, value, onChange, maxHeight = "" }: {
  services: IncService[]; value: string[]; onChange: (cis: string[]) => void; maxHeight?: string;
}) {
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const shown = needle ? services.filter(s => `${s.ci} ${s.name}`.toLowerCase().includes(needle)) : services;
  return (
    <div className="space-y-2">
      {services.length > 8 && (
        <div className="relative">
          <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-text-muted" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="КЭ или название" aria-label="Найти услугу" className={`${INPUT} !pl-9`} />
        </div>
      )}
      <ul className={`divide-y divide-border-main overflow-y-auto scrollbar-thin rounded-lg border border-border-main ${maxHeight}`}>
        {shown.map(s => {
          const on = value.includes(s.ci);
          return (
            <li key={s.ci}>
              <button type="button" role="checkbox" aria-checked={on} aria-label={`${s.name}, ${s.ci}`}
                onClick={() => onChange(on ? value.filter(x => x !== s.ci) : [...value, s.ci])}
                className={`flex w-full items-center gap-3 px-3 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2
                  focus-visible:ring-inset focus-visible:ring-primary/40 ${on ? "bg-primary/5" : "hover:bg-bg-subtle"}`}>
                <span aria-hidden className={`flex h-5 w-5 flex-none items-center justify-center rounded-md border transition-colors
                  ${on ? "border-primary bg-primary text-white" : "border-border-main bg-[var(--color-input-bg)]"}`}>
                  {on && <Check className="h-3.5 w-3.5" strokeWidth={3} />}</span>
                <ServiceName service={s} />
              </button>
            </li>
          );
        })}
        {!shown.length && <li className="px-3 py-4 text-center text-sm text-text-muted">Ничего не найдено</li>}
      </ul>
    </div>
  );
}

export interface BasketItem { id: string; name: string; icon: string; hint: string; title: string; blocked?: boolean }

/** Корзины: клик по карточке отправляет набор сразу, карандаш и корзина справа — правка и удаление. */
export function Baskets({ items, sending, disabled, onSend, onEdit, onRemove, onAdd }: {
  items: BasketItem[]; sending: string | null; disabled: boolean;
  onSend: (id: string) => void; onEdit: (id: string) => void; onRemove: (id: string) => void; onAdd: () => void;
}) {
  return (
    <section aria-label="Корзины">
      <h3 className={TITLE}>Корзины <span className="font-normal text-text-muted">· готовые наборы, отправляются одним кликом</span></h3>
      <div className="mt-2 grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-2">
        {items.map(b => {
          const now = sending === b.id;
          return (
            <div key={b.id} className={`${CARD} flex items-center pr-1.5 transition-colors ${b.blocked ? "" : "hover:border-primary/40"}`}>
              <button type="button" onClick={() => onSend(b.id)} disabled={disabled || !!sending || b.blocked} title={b.title} aria-label={`Отправить корзину ${b.name}`}
                className={`group flex min-w-0 flex-1 items-center gap-3 rounded-xl p-2.5 text-left disabled:cursor-not-allowed ${now ? "" : "disabled:opacity-60"} ${FOCUS}`}>
                <span className="relative flex-none">
                  <span className={now ? "invisible" : "group-enabled:group-hover:invisible"}><ScenarioIcon name={b.icon} /></span>
                  <span aria-hidden className={`absolute inset-0 h-8 w-8 items-center justify-center rounded-lg bg-primary text-white
                    ${now ? "flex" : "hidden group-enabled:group-hover:flex"}`}>
                    {now ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}</span>
                </span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-text-main">{b.name}</span>
                  <span className="block truncate text-xs text-text-muted">{now ? "Отправляю…" : b.hint}</span>
                </span>
              </button>
              <button type="button" title="Изменить" aria-label={`Изменить корзину ${b.name}`} onClick={() => onEdit(b.id)} className={ICON_BTN}><Pencil className="h-3.5 w-3.5" /></button>
              <button type="button" title="Удалить" aria-label={`Удалить корзину ${b.name}`} onClick={() => onRemove(b.id)} className={ICON_BTN_DANGER}><Trash2 className="h-3.5 w-3.5" /></button>
            </div>
          );
        })}
        <button type="button" onClick={onAdd}
          className={`flex min-h-[54px] items-center justify-center gap-2 rounded-xl border border-dashed border-border-main text-sm text-text-muted
            transition-colors hover:border-primary/40 hover:bg-bg-card hover:text-primary ${FOCUS}`}><Plus className="h-4 w-4" /> Новая корзина</button>
      </div>
    </section>
  );
}

/** Панель внизу экрана: что будет отправлено, чего не хватает и кнопки. */
export function SendBar({ title, hint, tone = "muted", children }: { title: string; hint?: ReactNode; tone?: "muted" | "warn" | "error"; children: ReactNode }) {
  const color = tone === "error" ? "text-red-600 dark:text-red-400" : tone === "warn" ? "text-amber-700 dark:text-amber-300" : "text-text-muted";
  return (
    <div className={`${CARD} sticky bottom-0 z-10 flex flex-wrap items-center gap-3 px-4 py-3 shadow-lg shadow-slate-900/5`}>
      <div className="min-w-0 flex-1 basis-[260px]">
        <p className={TITLE}>{title}</p>
        {hint && <p className={`text-xs ${color}`}>{hint}</p>}
      </div>
      {children}
    </div>
  );
}

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className={BTN} onClick={() => {
      void navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }, () => undefined);
    }}>{done ? <Check className="w-3.5 h-3.5 text-green-600" /> : <Copy className="w-3.5 h-3.5" />} {done ? "Скопировано" : label}</button>
  );
}
