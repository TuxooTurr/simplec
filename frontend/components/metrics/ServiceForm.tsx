"use client";

import { useState } from "react";
import { Loader2, Save } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { BTN, BTN_PRIMARY, INPUT } from "@/components/incidents/ui";
import { createSystem, updateSystem, type System } from "@/lib/metricsApi";

/** Услуга, от имени которой идут метрики: КЭ, название, КЭ системы мониторинга. */
export default function ServiceForm({ editing, first = false, onSaved, onClose }: { editing: System | null; /** Услуг ещё нет — предлагается Sber911. */ first?: boolean; onSaved: (s: System) => void; onClose: () => void }) {
  const [ci, setCi] = useState(editing?.itServiceCi ?? (first ? "CI00233293" : ""));
  const [name, setName] = useState(editing?.name ?? (first ? "Sber911" : ""));
  const [mon, setMon] = useState(editing?.monSystemCi ?? "CI00221084");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const save = async () => {
    setBusy(true); setErr("");
    try {
      onSaved(editing ? await updateSystem(editing.id, { name: name.trim(), monSystemCi: mon.trim() })
        : await createSystem({ itServiceCi: ci.trim(), name: name.trim(), monSystemCi: mon.trim() }));
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  };

  return (
    <Modal open onClose={onClose} title={editing ? "Услуга" : "Новая услуга"} size="max-w-md"
      footer={(
        <div className="flex justify-end gap-2">
          <button type="button" className={BTN} onClick={onClose}>Отмена</button>
          <button type="button" className={BTN_PRIMARY} disabled={busy || !ci.trim() || !name.trim() || !mon.trim()} onClick={() => void save()}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Сохранить</button>
        </div>
      )}>
      <div className="space-y-3">
        <label className="block"><span className="mb-1 block text-xs font-medium text-text-muted">КЭ услуги</span>
          <input value={ci} disabled={!!editing} placeholder="CI и 8 цифр" autoFocus={!editing} onChange={e => setCi(e.target.value)} className={`${INPUT} disabled:opacity-60`} />
          {editing && <span className="mt-1 block text-xs text-text-muted">КЭ после создания не меняется</span>}</label>
        <label className="block"><span className="mb-1 block text-xs font-medium text-text-muted">Название</span>
          <input value={name} placeholder="Sber911" onChange={e => setName(e.target.value)} className={INPUT} /></label>
        <label className="block"><span className="mb-1 block text-xs font-medium text-text-muted">КЭ системы мониторинга</span>
          <input value={mon} placeholder="CI и 8 цифр" onChange={e => setMon(e.target.value)} className={INPUT} /></label>
        {err && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{err}</p>}
      </div>
    </Modal>
  );
}
