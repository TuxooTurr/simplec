"use client";

import { useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { Select } from "@/components/ui";
import Modal from "@/components/ui/Modal";
import RequirementsPicker, { requirementsPayload, requirementsReady, type RequirementsSource } from "@/components/jiratool/RequirementsPicker";
import { useAlertsScheduler } from "@/contexts/AlertsSchedulerContext";
import { useWorkspace } from "@/contexts/WorkspaceContext";
import { aiGenerateScript, type AlertScriptDraft } from "@/lib/api";

/** Для чего генерируем: весь скрипт (веток нет) или одна ветка мультискрипта. */
export interface AiTarget {
  /** id ячейки-начала ветки; null — весь скрипт. */
  branchId: string | null;
  branchName: string;
  /** Код общих блоков (до и после веток) — ИИ ими пользуется и не повторяет. */
  commonCode: string;
}

const INPUT = "w-full rounded-lg border border-border-main px-2.5 py-1.5 bg-[var(--color-input-bg)] text-sm";

/**
 * ИИ-генератор скрипта окном: требования (из «Данных», по ссылке или текстом — общий RequirementsPicker), пример,
 * пожелания. Результат — черновики (не сохраняются): окно скрипта подставляет их в блокнот ветки или всего скрипта.
 */
export default function AiScriptModal({ target, onClose, onResult }: {
  target: AiTarget;
  onClose: () => void;
  onResult: (drafts: AlertScriptDraft[]) => void;
}) {
  const { provider } = useWorkspace();
  const { scripts: examples } = useAlertsScheduler();
  const [reqs, setReqs] = useState<RequirementsSource>({ ref: "", ids: [], mode: "data", text: "" });
  const [example, setExample] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const ready = requirementsReady(reqs);

  const generate = async () => {
    setBusy(true); setErr("");
    try {
      const d = await aiGenerateScript({
        provider, ...requirementsPayload(reqs), example_id: example, notes,
        branch_name: target.branchId ? target.branchName : "", common_code: target.branchId ? target.commonCode : "",
      });
      const drafts = d.drafts ?? [d];
      if (!drafts.length) throw new Error("Модель не вернула ни одного черновика.");
      onResult(drafts);
      onClose();
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  };

  const title = target.branchId ? `ИИ-генератор · ветка «${target.branchName || "без имени"}»` : "ИИ-генератор скрипта";
  return (
    <Modal open onClose={() => { if (!busy) onClose(); }} title={title} size="max-w-2xl"
      footer={(
        <div className="flex items-center justify-end gap-3">
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 text-sm text-text-muted border border-border-main rounded-lg">Отмена</button>
          <button type="button" onClick={() => void generate()} disabled={busy || !ready}
            title={ready ? "Сгенерировать блокнот и параметры" : "Укажите требования: документы «Данных», ссылку на Confluence или текст"}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white disabled:opacity-40">
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}{busy ? "Пишу скрипт…" : "Сгенерировать"}</button>
        </div>
      )}>
      <div className="space-y-3 text-xs">
        <p className="text-text-muted">
          {target.branchId
            ? "Блоки и поля запуска этой ветки заменятся черновиком ИИ. Общие блоки ИИ видит и не повторяет. Если вариантов сценария несколько — остальные станут новыми ветками."
            : "Для каждого варианта сценария ИИ подготовит отдельный блокнот и поля запуска. Результат подставится в окно — проверьте его перед сохранением."}
        </p>
        <RequirementsPicker value={reqs} onChange={setReqs} disabled={busy} switchable />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="block"><span className="block mb-1 text-text-muted">Пример — существующий скрипт (необязательно)</span>
            <Select value={example} onChange={setExample} aria-label="Скрипт-пример" disabled={busy}>
              <option value="">Без примера — ИИ напишет сам</option>
              {examples.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select></label>
          <label className="block"><span className="block mb-1 text-text-muted">Пожелания (необязательно)</span>
            <input value={notes} onChange={e => setNotes(e.target.value)} maxLength={4000} disabled={busy}
              placeholder="топик, формат, количество событий…" className={INPUT} /></label>
        </div>
        {err && <p role="alert" className="tone-danger rounded-lg px-3 py-2">{err}</p>}
      </div>
    </Modal>
  );
}
