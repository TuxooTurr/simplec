"use client";

import { useState } from "react";
import { AlertTriangle, Loader2, Plus, Save } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { Select } from "@/components/ui/Select";
import IncidentRow, { eventOptions } from "@/components/incidents/IncidentRow";
import ScenarioIcon, { BASKET_ICONS } from "@/components/incidents/ScenarioIcon";
import { ciOf, copyDraft, draftError, newDraft, PRIORITY_LABEL, type Draft } from "@/components/incidents/draft";
import { BTN, BTN_PRIMARY, INPUT } from "@/components/incidents/ui";
import type { FormControl } from "@/lib/backgroundForms";
import { addIncBasket, editIncBasket, makeIncidents, type IncBasket, type IncCatalog, type IncMessage, type IncPriority } from "@/lib/incidentGenApi";

/**
 * Корзина — сохранённый набор инцидентов: имя, значок и строки. У каждой строки КЭ, приоритет и описание выбираются из
 * списков, «Подробнее» — остальные поля таблицей. Открывается через openForm: правки переживают переход между разделами.
 */
export default function BasketDialog({ control, editing, initial = [], cat, onSaved }: {
  control: FormControl;
  editing: IncBasket | null;
  /** Инциденты новой корзины — «Сохранить как корзину» со страницы генератора. */
  initial?: IncMessage[];
  cat: IncCatalog;
  onSaved: (baskets: IncBasket[]) => void;
}) {
  const [name, setName] = useState(editing?.name ?? "");
  const [icon, setIcon] = useState(editing?.icon ?? "shopping-basket");
  const [drafts, setDrafts] = useState<Draft[]>(() => (editing?.messages ?? initial).map(message => newDraft({ message })));
  const [add, setAdd] = useState<{ ci: string; priority: IncPriority; event: string }>({ ci: cat.services[0]?.ci ?? "", priority: "MEDIUM", event: "" });
  const [busy, setBusy] = useState<"" | "add" | "save">("");
  const [err, setErr] = useState("");

  const invalid = drafts.filter(d => draftError(d)).length;
  const cis = [...new Set(drafts.map(d => ciOf(d.message)))].filter(Boolean);
  const service = cat.services.find(s => s.ci === add.ci);

  const addIncident = async () => {
    setBusy("add"); setErr("");
    try {
      const used = { [add.ci]: drafts.filter(d => ciOf(d.message) === add.ci && d.event).map(d => d.event) };
      const { items } = await makeIncidents([add], used);
      setDrafts(prev => [...prev, ...items.map(b => newDraft(b))]);
    } catch (e) { setErr((e as Error).message); }
    setBusy("");
  };
  const save = async () => {
    setBusy("save"); setErr("");
    try {
      const body = { name: name.trim(), icon, messages: drafts.map(d => d.message) };
      const r = editing ? await editIncBasket(editing.id, body) : await addIncBasket(body);
      onSaved(r.baskets);
      control.close();
    } catch (e) { setErr((e as Error).message); setBusy(""); }
  };
  const why = !name.trim() ? "Задайте имя корзины" : !drafts.length ? "Добавьте хотя бы один инцидент" : invalid ? "Заполните отмеченные инциденты" : "";

  return (
    <Modal open onClose={() => { if (!busy) control.close(); }} title={editing ? `Корзина · ${editing.name}` : "Новая корзина"} size="max-w-6xl"
      footer={(
        <div className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-xs text-text-muted">{why || <>Инцидентов: <b className="text-text-main">{drafts.length}</b> · <span className="font-mono">{cis.join(", ")}</span></>}</p>
          {err && <p role="alert" className="basis-full flex items-start gap-1.5 text-sm text-red-600 dark:text-red-400"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />{err}</p>}
          <button type="button" className={BTN} disabled={!!busy} onClick={() => control.close()}>Отмена</button>
          <button type="button" className={BTN_PRIMARY} disabled={!!busy || !!why} onClick={() => void save()}>
            {busy === "save" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Сохранить</button>
        </div>
      )}>
      <div className="space-y-4">
        <label className="block">
          <span className="mb-1 block text-xs font-semibold text-text-muted">Имя</span>
          <input value={name} onChange={e => setName(e.target.value)} maxLength={120} placeholder="Например: утренняя проверка Карточки" className={INPUT} autoFocus />
        </label>
        <div>
          <span className="mb-1 block text-xs font-semibold text-text-muted">Значок</span>
          <div role="radiogroup" aria-label="Значок корзины" className="flex flex-wrap gap-1.5">
            {BASKET_ICONS.map(n => (
              <button key={n} type="button" role="radio" aria-checked={n === icon} aria-label={n} onClick={() => setIcon(n)}
                className={`rounded-lg p-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40
                  ${n === icon ? "ring-2 ring-primary" : "hover:bg-bg-subtle"}`}><ScenarioIcon name={n} active={n === icon} /></button>
            ))}
          </div>
        </div>

        <div className="space-y-2">
          <span className="block text-xs font-semibold text-text-muted">Инциденты</span>
          {drafts.length > 0 && <div className="divide-y divide-border-main overflow-hidden rounded-lg border border-border-main">{drafts.map((d, i) => (
            <IncidentRow key={d.key} index={i} draft={d} cat={cat}
              onChange={next => setDrafts(prev => prev.map(x => (x.key === d.key ? next : x)))}
              onCopy={() => setDrafts(prev => [...prev.slice(0, i + 1), copyDraft(d), ...prev.slice(i + 1)])}
              onRemove={() => setDrafts(prev => prev.filter(x => x.key !== d.key))} />
          ))}</div>}
          <div className="flex items-end gap-2 rounded-lg border border-dashed border-border-main p-2.5">
            <div className="w-[260px] flex-none"><span className="mb-1 block text-xs text-text-muted">Услуга</span>
              <Select value={add.ci} onChange={ci => setAdd(a => ({ ...a, ci, event: "" }))} aria-label="КЭ нового инцидента" searchable searchPlaceholder="КЭ или название">
                {cat.services.map(s => <option key={s.ci} value={s.ci}>{`${s.name} · ${s.ci}`}</option>)}
              </Select></div>
            <div className="w-[140px] flex-none"><span className="mb-1 block text-xs text-text-muted">Приоритет</span>
              <Select value={add.priority} onChange={v => setAdd(a => ({ ...a, priority: v as IncPriority }))} aria-label="Приоритет нового инцидента">
                {cat.priorities.map(p => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
              </Select></div>
            <div className="min-w-0 flex-1"><span className="mb-1 block text-xs text-text-muted">Описание</span>
              <Select value={add.event} onChange={event => setAdd(a => ({ ...a, event }))} aria-label="Описание нового инцидента" searchable searchPlaceholder="Найти описание">
                <option value="">Подобрать автоматически</option>
                {eventOptions(service?.events ?? [])}
              </Select></div>
            <button type="button" className={BTN} disabled={!!busy || !add.ci} onClick={() => void addIncident()}>
              {busy === "add" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />} Добавить</button>
          </div>
          <p className="text-xs text-text-muted">При каждой отправке у инцидентов новые номера, время сдвигается к моменту отправки. Инструкции корзина не записывает.</p>
        </div>
      </div>
    </Modal>
  );
}
