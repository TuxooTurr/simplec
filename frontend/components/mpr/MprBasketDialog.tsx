"use client";

import { useState } from "react";
import { AlertTriangle, Loader2, Save } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { Select } from "@/components/ui/Select";
import ScenarioIcon, { BASKET_ICONS } from "@/components/incidents/ScenarioIcon";
import { BTN, BTN_PRIMARY, INPUT } from "@/components/incidents/ui";
import MprParamsFields, { MprScenarioSwitch, draftProblem, toParams, type MprDraft } from "@/components/mpr/MprParamsFields";
import type { FormControl } from "@/lib/backgroundForms";
import { addMprBasket, editMprBasket, type MprBasket, type MprExample, type MprScenario } from "@/lib/mprGenApi";

/**
 * Корзина МПР: имя, значок, пример МПР и параметры цепочки (услуга, ИР, префикс сервера, связанные CI).
 * Клик по корзине в разделе отправляет всю цепочку 1–4. Открывается через openForm — правки переживают переход между разделами.
 */
export default function MprBasketDialog({ control, editing, initial, examples, prefixes, onSaved }: {
  control: FormControl;
  editing: MprBasket | null;
  initial: MprDraft;
  examples: MprExample[];
  prefixes: { value: string; label: string }[];
  onSaved: (baskets: MprBasket[]) => void;
}) {
  const [name, setName] = useState(editing?.name ?? "");
  const [icon, setIcon] = useState(editing?.icon ?? "shopping-basket");
  const [draft, setDraft] = useState<MprDraft>(initial);
  const [scenario, setScenario] = useState<MprScenario>(examples.find(e => e.id === initial.example_id)?.scenario ?? "change");
  const shown = examples.filter(e => e.scenario === scenario);
  const pickScenario = (s: MprScenario) => {
    setScenario(s);
    if (!examples.some(e => e.id === draft.example_id && e.scenario === s)) setDraft(d => ({ ...d, example_id: examples.find(e => e.scenario === s)?.id ?? "" }));
  };
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const why = !name.trim() ? "Задайте имя корзины" : draftProblem(draft);
  const save = async () => {
    if (why) return;
    setBusy(true); setErr("");
    try {
      const body = { name: name.trim(), icon, params: toParams(draft) };
      const r = editing ? await editMprBasket(editing.id, body) : await addMprBasket(body);
      onSaved(r.baskets);
      control.close();
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  };

  return (
    <Modal open onClose={() => { if (!busy) control.close(); }} title={editing ? `Корзина МПР · ${editing.name}` : "Новая корзина МПР"} size="max-w-3xl"
      footer={(
        <div className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-xs text-text-muted">Клик по корзине отправит: КЭ серверов → связи с ИР → МПР → связи МПР–КЭ.</p>
          {err && <p role="alert" className="basis-full flex items-start gap-1.5 text-sm text-red-600 dark:text-red-400"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />{err}</p>}
          <button type="button" className={BTN} disabled={busy} onClick={() => control.close()}>Отмена</button>
          <button type="button" className={BTN_PRIMARY} disabled={busy || !!why} title={why || undefined} onClick={() => void save()}>
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Сохранить</button>
        </div>
      )}>
      <div className="space-y-4">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3">
          <label className="block">
            <span className="mb-1 block text-xs font-semibold text-text-muted">Имя</span>
            <input value={name} onChange={e => setName(e.target.value)} maxLength={120} placeholder="Например: SOWA на Карточке, 40 серверов"
              className={INPUT} autoFocus />
          </label>
          <ScenarioIcon name={icon} active />
        </div>
        <div>
          <span className="mb-1 block text-xs font-semibold text-text-muted">Значок</span>
          <div role="radiogroup" aria-label="Значок корзины" className="flex flex-wrap gap-1.5">
            {BASKET_ICONS.map(n => (
              <button key={n} type="button" role="radio" aria-checked={n === icon} aria-label={n} title={n} onClick={() => setIcon(n)}
                className={`rounded-lg p-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40
                  ${n === icon ? "ring-2 ring-primary" : "hover:bg-bg-subtle"}`}>
                <ScenarioIcon name={n} active={n === icon} />
              </button>
            ))}
          </div>
        </div>
        <div>
          <div className="mb-1 flex items-center gap-2">
            <span className="text-xs font-semibold text-text-muted">Сценарий и пример МПР</span>
            <span className="flex-1" />
            <MprScenarioSwitch value={scenario} onChange={pickScenario} examples={examples} size="sm" />
          </div>
          {shown.length ? (
            <Select value={draft.example_id} onChange={v => setDraft(d => ({ ...d, example_id: v }))} aria-label="Пример МПР" searchable
              searchPlaceholder="Описание или номер риска">
              {shown.map(e => <option key={e.id} value={e.id}>{e.name}{e.risk_number ? ` · ${e.risk_number}` : ""}</option>)}
            </Select>
          ) : <p className="rounded-lg border border-dashed border-border-main px-3 py-2 text-sm text-text-muted">
            Примеров этого сценария нет — загрузите их в разделе («Загрузить примеры»).</p>}
        </div>
        <MprParamsFields draft={draft} onChange={p => setDraft(d => ({ ...d, ...p }))} prefixes={prefixes} idPrefix="mpr-basket" />
      </div>
    </Modal>
  );
}
