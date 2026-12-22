"use client";

import { useState } from "react";
import { Loader2, Save } from "lucide-react";
import Modal from "@/components/ui/Modal";
import ScenarioIcon, { BASKET_ICONS } from "@/components/incidents/ScenarioIcon";
import { Segmented, ServicePicker } from "@/components/incidents/kit";
import { BTN, BTN_PRIMARY, INPUT } from "@/components/incidents/ui";
import type { IncService } from "@/lib/incidentGenApi";
import { addChatBasket, editChatBasket, type ChatBasket } from "@/lib/incidentChatApi";

const LABEL = "block text-xs font-medium text-text-muted mb-1";

/**
 * Корзина генератора чата: имя, значок, услуги и (по желанию) свой номер инцидента. Без своего номера корзина берёт
 * номер из формы в момент клика — удобно, когда набор КЭ постоянный, а инцидент каждый раз новый.
 */
export default function ChatBasketDialog({ open, editing, draft, services, onClose, onSaved }: {
  open: boolean;
  editing: ChatBasket | null;
  /** Новая корзина — предзаполнение из формы. */
  draft: { cis: string[]; description: string; process: boolean };
  services: IncService[];
  onClose: () => void;
  onSaved: (baskets: ChatBasket[]) => void;
}) {
  const [name, setName] = useState(editing?.name ?? "");
  const [icon, setIcon] = useState(editing?.icon ?? "shopping-basket");
  const [cis, setCis] = useState<string[]>(editing?.cis ?? draft.cis);
  const [inc, setInc] = useState(editing?.inc ?? "");
  const [description, setDescription] = useState(editing?.description ?? draft.description);
  const [process, setProcess] = useState(editing?.process ?? draft.process);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const save = async () => {
    setBusy(true); setErr("");
    try {
      const body = { name: name.trim(), icon, cis, inc: inc.trim(), description, process };
      const r = editing ? await editChatBasket(editing.id, body) : await addChatBasket(body);
      onSaved(r.baskets);
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };

  return (
    <Modal open={open} onClose={onClose} title={editing ? `Корзина «${editing.name}»` : "Новая корзина чатов"} size="max-w-2xl"
      footer={
        <div className="flex items-center gap-3">
          {err && <span className="flex-1 text-sm text-red-600 dark:text-red-400">{err}</span>}
          <span className="flex-1" />
          <button type="button" className={BTN} onClick={onClose}>Отмена</button>
          <button type="button" className={BTN_PRIMARY} disabled={busy || !name.trim() || !cis.length} onClick={() => void save()}>
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Сохранить</button>
        </div>
      }>
      <div className="space-y-4">
        <label className="block"><span className={LABEL}>Название</span>
          <input value={name} onChange={e => setName(e.target.value)} placeholder="Например: Рефлекс + БС" className={INPUT} autoFocus /></label>
        <div>
          <span className={LABEL}>Значок</span>
          <div role="radiogroup" aria-label="Значок корзины" className="flex flex-wrap gap-1.5">
            {BASKET_ICONS.slice(0, 14).map(n => (
              <button key={n} type="button" role="radio" aria-checked={icon === n} aria-label={n} onClick={() => setIcon(n)}
                className={`rounded-lg p-0.5 ${icon === n ? "ring-2 ring-primary" : ""}`}><ScenarioIcon name={n} active={icon === n} /></button>
            ))}
          </div>
        </div>
        <div>
          <span className={LABEL}>Услуги · по чату на каждую ({cis.length})</span>
          <ServicePicker services={services} value={cis} onChange={setCis} maxHeight="max-h-56" />
        </div>
        <div className="flex flex-wrap items-center gap-3"><span className={`${LABEL} !mb-0`}>Что передать агенту</span>
          <Segmented label="Что передать агенту" value={process ? "inc" : "chat"} onChange={v => setProcess(v === "inc")}
            options={[{ value: "inc", label: "Инцидент" }, { value: "chat", label: "Ничего, только чат" }]} /></div>
        {process && (
          <>
            <label className="block"><span className={LABEL}>Номер инцидента · необязательно</span>
              <input value={inc} onChange={e => setInc(e.target.value)} placeholder="IM0284587308" className={`${INPUT} !w-64 font-mono`} />
              <span className="mt-1 block text-xs text-text-muted">Пусто — возьмём номер из формы в момент отправки</span></label>
            <label className="block"><span className={LABEL}>Описание для агента · необязательно</span>
              <textarea rows={3} value={description} onChange={e => setDescription(e.target.value)} className={INPUT} /></label>
          </>
        )}
      </div>
    </Modal>
  );
}
