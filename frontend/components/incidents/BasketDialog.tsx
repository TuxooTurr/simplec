"use client";

import { useMemo, useState } from "react";
import { AlertTriangle, Loader2, Save } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { Select } from "@/components/ui/Select";
import ScenarioIcon, { BASKET_ICONS } from "@/components/incidents/ScenarioIcon";
import { BTN, BTN_PRIMARY, INPUT } from "@/components/incidents/ui";
import type { FormControl } from "@/lib/backgroundForms";
import {
  addIncBasket, editIncBasket, previewIncPackage, type IncBasket, type IncScenario, type IncService,
} from "@/lib/incidentGenApi";

const pretty = (v: unknown) => JSON.stringify(v, null, 2);

/** Разобрать JSON корзины: массив сообщений Sber ESM, у каждого заголовок и код услуги — иначе текст ошибки. */
function parse(text: string): { msgs?: Record<string, unknown>[]; error?: string } {
  if (!text.trim()) return { msgs: [] };
  let v: unknown;
  try { v = JSON.parse(text); } catch (e) { return { error: (e as Error).message }; }
  if (!Array.isArray(v)) return { error: "Корзина — JSON-массив сообщений: [ {…}, {…} ]" };
  for (const [i, m] of v.entries()) {
    if (!m || typeof m !== "object" || Array.isArray(m)) return { error: `Инцидент ${i + 1}: должен быть JSON-объектом` };
    const o = m as Record<string, unknown>;
    const svc = o.itService as Record<string, unknown> | undefined;
    if (!svc || typeof svc.code !== "string" || !svc.code.trim()) return { error: `Инцидент ${i + 1}: нет кода услуги (itService.code)` };
    if (typeof o.title !== "string" || !o.title.trim()) return { error: `Инцидент ${i + 1}: нет заголовка (title)` };
  }
  return { msgs: v as Record<string, unknown>[] };
}

/**
 * Корзина: имя, значок и JSON — массив сообщений Sber ESM с услугами. «Добавить услугу» дописывает в JSON инциденты этой
 * услуги, собранные по выбранному сценарию (как его предпросмотр); дальше их правят руками. Открывается через openForm —
 * правки переживают переход между разделами, окно сворачивается на полку.
 */
export default function BasketDialog({ control, editing, services, scenarios, onSaved }: {
  control: FormControl;
  editing: IncBasket | null;
  services: IncService[];
  scenarios: IncScenario[];
  onSaved: (baskets: IncBasket[]) => void;
}) {
  const [name, setName] = useState(editing?.name ?? "");
  const [icon, setIcon] = useState(editing?.icon ?? "shopping-basket");
  const [text, setText] = useState(editing ? pretty(editing.messages) : "");
  const [base, setBase] = useState(scenarios[0]?.id ?? "");
  const [busy, setBusy] = useState<"" | "add" | "save">("");
  const [err, setErr] = useState("");

  const parsed = useMemo(() => parse(text), [text]);
  const msgs = parsed.msgs ?? [];
  const cis = [...new Set(msgs.map(m => String((m.itService as { code: string }).code)))];

  const addService = async (ci: string) => {
    if (!ci) return;
    if (parsed.error) { setErr("Сначала исправьте JSON — иначе новые инциденты некуда дописать"); return; }
    setBusy("add"); setErr("");
    try {
      const { items } = await previewIncPackage({ scenario: base, items: [{ ci, count: 1 }] });
      setText(pretty([...msgs, ...items.map(it => it.message)]));
      if (!name.trim()) setName(services.find(s => s.ci === ci)?.name || ci);
    } catch (e) { setErr((e as Error).message); }
    setBusy("");
  };

  const save = async () => {
    if (!name.trim() || !msgs.length || parsed.error) return;
    setBusy("save"); setErr("");
    try {
      const body = { name: name.trim(), icon, messages: msgs };
      const r = editing ? await editIncBasket(editing.id, body) : await addIncBasket(body);
      onSaved(r.baskets);
      control.close();
    } catch (e) { setErr((e as Error).message); setBusy(""); }
  };

  const why = !name.trim() ? "Задайте имя корзины" : parsed.error ? "Исправьте JSON" : !msgs.length ? "Добавьте хотя бы одну услугу" : "";

  return (
    <Modal open onClose={() => { if (!busy) control.close(); }} title={editing ? `Корзина · ${editing.name}` : "Новая корзина"} size="max-w-4xl"
      footer={(
        <div className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-xs text-text-muted">
            Инцидентов: <b className="text-text-main">{msgs.length}</b>
            {cis.length > 0 && <> · услуги: <span className="font-mono">{cis.join(", ")}</span></>}
            {parsed.error && <span className="text-red-600 dark:text-red-400"> · ошибка JSON</span>}
          </p>
          {err && <p role="alert" className="basis-full flex items-start gap-1.5 text-sm text-red-600 dark:text-red-400"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />{err}</p>}
          <button type="button" className={BTN} disabled={!!busy} onClick={() => control.close()}>Отмена</button>
          <button type="button" className={BTN_PRIMARY} disabled={!!busy || !!why} title={why || undefined} onClick={() => void save()}>
            {busy === "save" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Сохранить</button>
        </div>
      )}>
      <div className="space-y-4">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-end gap-3">
          <label className="block">
            <span className="mb-1 block text-xs font-semibold text-text-muted">Имя</span>
            <input value={name} onChange={e => setName(e.target.value)} maxLength={120} placeholder="Например: утренняя проверка Карточки"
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

        <div className="rounded-lg border border-border-main bg-bg-subtle/40 p-3">
          <p className="mb-2 text-xs font-semibold text-text-muted">Добавить услугу — в JSON допишутся её инциденты по сценарию</p>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-[11px] text-text-muted">За основу — сценарий</span>
              <Select value={base} onChange={setBase} aria-label="Сценарий за основу" disabled={!!busy}>
                {scenarios.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            </label>
            <label className="block">
              <span className="mb-1 block text-[11px] text-text-muted">Услуга (КЭ)</span>
              <Select value="" onChange={ci => void addService(ci)} aria-label="Добавить услугу" disabled={!!busy}
                placeholder={busy === "add" ? "Собираю…" : "+ Выберите услугу"} searchable searchPlaceholder="КЭ или название">
                {services.map(s => <option key={s.ci} value={s.ci}>{s.ci} · {s.name}</option>)}
              </Select>
            </label>
          </div>
        </div>

        <div>
          <div className="mb-1 flex items-center gap-2">
            <span className="text-xs font-semibold text-text-muted">Инциденты корзины (JSON-массив сообщений Sber ESM)</span>
            {parsed.error && <span className="truncate text-[11px] text-red-600 dark:text-red-400" title={parsed.error}>{parsed.error}</span>}
          </div>
          <textarea value={text} onChange={e => setText(e.target.value)} spellCheck={false} rows={18} aria-label="JSON корзины"
            placeholder="Выберите услугу выше — здесь появится предзаполненный JSON"
            className={`w-full resize-y rounded-lg border bg-[var(--color-input-bg)] px-3 py-2 font-mono text-[11px] leading-relaxed text-text-main
              focus:outline-none focus:ring-2 focus:ring-primary/30 ${parsed.error ? "border-red-300 dark:border-red-800" : "border-border-main"}`} />
          <p className="mt-1 text-[11px] text-text-muted">Услуга инцидента — <code className="font-mono">itService.code</code>. При каждой отправке
            у сообщений новые <code className="font-mono">id</code> и номер (<code className="font-mono">businessId</code>), время сдвигается
            к моменту отправки с теми же интервалами. Инструкции корзина не записывает.</p>
        </div>
      </div>
    </Modal>
  );
}
