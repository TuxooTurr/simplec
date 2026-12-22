"use client";

import { useState } from "react";
import { ChevronRight, Copy, Loader2, Trash2 } from "lucide-react";
import { Select } from "@/components/ui/Select";
import IncidentFields from "@/components/incidents/IncidentFields";
import { FOCUS, ICON_BTN, ICON_BTN_DANGER, PriorityDot } from "@/components/incidents/kit";
import { INPUT } from "@/components/incidents/ui";
import { ciOf, draftError, PRIORITY_LABEL, priorityOf, type Draft } from "@/components/incidents/draft";
import { makeIncidents, type IncCatalog, type IncEvent, type IncPriority } from "@/lib/incidentGenApi";

const KIND: Record<IncEvent["kind"], string> = { monitoring: "Мониторинг", manual: "Обращение", alert: "Алерт" };
const OWN = "__own__";
/** Выпадающий список без рамки: в строке читается как текст, под курсором — как кнопка. */
const BARE = `max-w-full rounded-md px-1.5 py-0.5 transition-colors enabled:hover:bg-bg-muted ${FOCUS}`;

/** Варианты описаний КЭ для выпадающего списка: «Мониторинг · Заполнение /var». */
export const eventOptions = (events: IncEvent[]) => events.map(e => <option key={e.id} value={e.id}>{`${KIND[e.kind]} · ${e.title}`}</option>);

/**
 * Инцидент строкой: услуга заголовком, тема под ней, приоритет и действия справа — всё, кроме действий, выпадающими списками; «Подробнее» — все поля сообщения таблицей.
 * Общий для страницы генератора и корзины. instructions — показывать инструкцию (корзина их не пишет).
 */
export default function IncidentRow({ index, draft, cat, instructions = false, onChange, onCopy, onRemove }: {
  index: number;
  draft: Draft;
  cat: IncCatalog;
  instructions?: boolean;
  onChange: (d: Draft) => void;
  onCopy: () => void;
  onRemove: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const m = draft.message;
  const ci = ciOf(m), priority = priorityOf(m);
  const service = cat.services.find(s => s.ci === ci);
  const problem = draftError(draft);

  /** Другая КЭ или другое описание: текст собирает сервер, остальные поля (и правки в них) остаются. */
  const retext = async (nextCi: string, event: string) => {
    setBusy(true); setErr("");
    try {
      const has = cat.services.find(s => s.ci === nextCi)?.events.some(e => e.id === event);
      const [b] = (await makeIncidents([{ ci: nextCi, priority: cat.priorities.includes(priority) ? priority : "MEDIUM", event: has ? event : "" }])).items;
      onChange({ ...draft, event: b.event, instruction: b.instruction,
        message: { ...m, title: b.message.title, description: b.message.description, itService: b.message.itService } });
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };

  const title = String(m.title ?? "").trim();
  return (
    <div className={problem || err ? "bg-red-50/60 dark:bg-red-950/20" : ""}>
      <div className="flex items-center gap-3 px-4 py-2.5">
        <span className="w-5 flex-none text-right text-xs tabular-nums text-text-muted">{index + 1}</span>
        <div className="min-w-0 flex-1">
          <div className="-ml-1.5 flex min-w-0" title={service ? `${service.name} · ${ci}` : ci}>
            <Select bare value={ci} disabled={busy} onChange={v => void retext(v, draft.event)} className={`${BARE} text-sm font-medium text-text-main`}
              aria-label={`Услуга инцидента ${index + 1}`} searchable searchPlaceholder="КЭ или название">
              {!service && <option value={ci}>{ci || "Выберите услугу"}</option>}
              {cat.services.map(s => <option key={s.ci} value={s.ci}>{`${s.name} · ${s.ci}`}</option>)}
            </Select>
          </div>
          <div className="-ml-1.5 flex min-w-0" title={title}>
            <Select bare value={draft.event || OWN} disabled={busy || !service} onChange={v => { if (v !== OWN) void retext(ci, v); }}
              className={`${BARE} text-xs text-text-muted`} aria-label={`Тема инцидента ${index + 1}`} searchable searchPlaceholder="Найти тему">
              {!draft.event && <option value={OWN}>{title || "Без темы"}</option>}
              {eventOptions(service?.events ?? [])}
            </Select>
          </div>
        </div>
        {busy && <Loader2 className="h-4 w-4 flex-none animate-spin text-primary" />}
        <span className="flex w-[124px] flex-none items-center text-xs text-text-main"><PriorityDot priority={priority} />
          <Select bare value={priority} onChange={v => onChange({ ...draft, message: { ...m, priorityCode: v } })} className={BARE} aria-label={`Приоритет инцидента ${index + 1}`}>
            {!cat.priorities.includes(priority) && <option value={priority}>{priority || "Без приоритета"}</option>}
            {cat.priorities.map((p: IncPriority) => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
          </Select></span>
        <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open}
          className={`inline-flex flex-none items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-primary transition-colors hover:bg-primary/10 ${FOCUS}`}>
          <ChevronRight className={`h-3.5 w-3.5 transition-transform ${open ? "rotate-90" : ""}`} /> Подробнее</button>
        <span className="flex flex-none">
          <button type="button" title="Копировать" aria-label={`Копировать инцидент ${index + 1}`} onClick={onCopy} className={ICON_BTN}><Copy className="h-3.5 w-3.5" /></button>
          <button type="button" title="Убрать" aria-label={`Убрать инцидент ${index + 1}`} onClick={onRemove} className={ICON_BTN_DANGER}><Trash2 className="h-3.5 w-3.5" /></button>
        </span>
      </div>
      {(problem || err) && <p role="alert" className="pb-2 pl-12 pr-4 text-xs text-red-600 dark:text-red-400">{err || `Не отправится: ${problem}`}</p>}
      {open && (
        <div className="border-t border-border-main bg-bg-card">
          <IncidentFields message={m} cat={cat} busy={busy} onCi={v => void retext(v, draft.event)}
            onChange={(message, path, isDate) => onChange({ ...draft, message, datesEdited: draft.datesEdited || isDate,
              event: path === "title" || path === "description" ? "" : draft.event })}
            extra={instructions && (
              <tr className="border-t border-border-main align-top">
                <th scope="row" className="px-3 py-2 text-left font-normal text-text-main">
                  <label className="flex items-center gap-2"><input type="checkbox" checked={draft.withInstruction}
                    onChange={e => onChange({ ...draft, withInstruction: e.target.checked })} className="h-4 w-4 accent-[var(--color-primary)]" /> Инструкция</label>
                  <span className="block text-[11px] text-text-muted">запишется в БД после отправки</span></th>
                <td className="px-3 py-1.5">
                  <textarea value={draft.instruction} rows={5} disabled={!draft.withInstruction} aria-label="Текст инструкции"
                    onChange={e => onChange({ ...draft, instruction: e.target.value })} className={`${INPUT} resize-y leading-relaxed disabled:opacity-50`} /></td>
              </tr>
            )} />
        </div>
      )}
    </div>
  );
}
