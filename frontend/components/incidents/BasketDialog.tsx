"use client";

import { useMemo, useState } from "react";
import { AlertTriangle, ChevronRight, ChevronsDownUp, ChevronsUpDown, Copy, Loader2, Save, Trash2 } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { Select } from "@/components/ui/Select";
import ScenarioIcon, { BASKET_ICONS } from "@/components/incidents/ScenarioIcon";
import { BTN, BTN_PRIMARY, INPUT } from "@/components/incidents/ui";
import type { FormControl } from "@/lib/backgroundForms";
import {
  addIncBasket, editIncBasket, previewIncPackage, type IncBasket, type IncScenario, type IncService,
} from "@/lib/incidentGenApi";

const pretty = (v: unknown) => JSON.stringify(v, null, 2);

/** Разобрать JSON одного инцидента: объект с заголовком и кодом услуги — иначе текст ошибки. */
function parse(text: string): { msg?: Record<string, unknown>; error?: string } {
  let v: unknown;
  try { v = JSON.parse(text); } catch (e) { return { error: (e as Error).message }; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "Инцидент должен быть JSON-объектом" };
  const o = v as Record<string, unknown>;
  const svc = o.itService as Record<string, unknown> | undefined;
  if (!svc || typeof svc.code !== "string" || !svc.code.trim()) return { error: "Нет кода услуги (itService.code)" };
  if (typeof o.title !== "string" || !o.title.trim()) return { error: "Нет заголовка (title)" };
  return { msg: o };
}

/** Инцидент конструктора: свой JSON, свёрнут или раскрыт. */
interface Row { key: number; text: string; open: boolean }
let seq = 0;
const row = (m: unknown, open = false): Row => ({ key: ++seq, text: pretty(m), open });

/**
 * Корзина — конструктор: имя, значок и инциденты, каждый — отдельный сворачиваемый блок со своим JSON (сообщение Sber ESM
 * с услугой). «Добавить услугу» дописывает блоки инцидентов этой услуги, собранные по выбранному сценарию (как его
 * предпросмотр); дальше их правят, копируют или убирают по одному. Открывается через openForm —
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
  const [rows, setRows] = useState<Row[]>(() => (editing?.messages ?? []).map(m => row(m)));
  const [base, setBase] = useState(scenarios[0]?.id ?? "");
  const [busy, setBusy] = useState<"" | "add" | "save">("");
  const [err, setErr] = useState("");

  const parsed = useMemo(() => rows.map(r => parse(r.text)), [rows]);
  const invalid = parsed.filter(p => p.error).length;
  const msgs = parsed.flatMap(p => (p.msg ? [p.msg] : []));
  const cis = [...new Set(msgs.map(m => String((m.itService as { code: string }).code)))];

  const patch = (key: number, p: Partial<Row>) => setRows(prev => prev.map(r => (r.key === key ? { ...r, ...p } : r)));
  const remove = (key: number) => setRows(prev => prev.filter(r => r.key !== key));
  const duplicate = (key: number) => setRows(prev => {
    const i = prev.findIndex(r => r.key === key);
    return [...prev.slice(0, i + 1), { key: ++seq, text: prev[i].text, open: true }, ...prev.slice(i + 1)];
  });
  const allOpen = rows.length > 0 && rows.every(r => r.open);

  const addService = async (ci: string) => {
    if (!ci) return;
    setBusy("add"); setErr("");
    try {
      const { items } = await previewIncPackage({ scenario: base, items: [{ ci, count: 1 }] });
      setRows(prev => [...prev.map(r => ({ ...r, open: false })), ...items.map((it, k) => row(it.message, k === 0))]);
      if (!name.trim()) setName(services.find(s => s.ci === ci)?.name || ci);
    } catch (e) { setErr((e as Error).message); }
    setBusy("");
  };

  const save = async () => {
    if (!name.trim() || !msgs.length || invalid) return;
    setBusy("save"); setErr("");
    try {
      const body = { name: name.trim(), icon, messages: msgs };
      const r = editing ? await editIncBasket(editing.id, body) : await addIncBasket(body);
      onSaved(r.baskets);
      control.close();
    } catch (e) { setErr((e as Error).message); setBusy(""); }
  };

  const why = !name.trim() ? "Задайте имя корзины" : invalid ? "Исправьте JSON инцидентов с ошибкой" : !msgs.length ? "Добавьте хотя бы одну услугу" : "";

  return (
    <Modal open onClose={() => { if (!busy) control.close(); }} title={editing ? `Корзина · ${editing.name}` : "Новая корзина"} size="max-w-4xl"
      footer={(
        <div className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-xs text-text-muted">
            Инцидентов: <b className="text-text-main">{msgs.length}</b>
            {cis.length > 0 && <> · услуги: <span className="font-mono">{cis.join(", ")}</span></>}
            {invalid > 0 && <span className="text-red-600 dark:text-red-400"> · с ошибкой JSON: {invalid}</span>}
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
          <p className="mb-2 text-xs font-semibold text-text-muted">Добавить услугу — её инциденты по сценарию добавятся отдельными блоками</p>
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
          <div className="mb-1.5 flex items-center gap-2">
            <span className="text-xs font-semibold text-text-muted">Инциденты корзины · {rows.length}</span>
            <span className="flex-1" />
            {rows.length > 0 && (
              <button type="button" className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-text-main"
                onClick={() => setRows(prev => prev.map(r => ({ ...r, open: !allOpen })))}>
                {allOpen ? <><ChevronsDownUp className="w-3.5 h-3.5" /> Свернуть все</> : <><ChevronsUpDown className="w-3.5 h-3.5" /> Раскрыть все</>}</button>
            )}
          </div>
          {!rows.length && (
            <p className="rounded-lg border border-dashed border-border-main px-3 py-6 text-center text-sm text-text-muted">
              Выберите услугу выше — здесь появятся её инциденты</p>
          )}
          <div className="space-y-2">
            {rows.map((r, i) => {
              const p = parsed[i];
              const m = p.msg ?? {};
              const ci = String((m.itService as { code?: string } | undefined)?.code ?? "");
              return (
                <div key={r.key} className={`rounded-lg border ${p.error ? "border-red-300 dark:border-red-800" : "border-border-main"}`}>
                  <div className="flex items-center gap-2 px-3 py-2 text-sm">
                    <button type="button" onClick={() => patch(r.key, { open: !r.open })} aria-expanded={r.open}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left">
                      <ChevronRight className={`h-4 w-4 flex-none text-text-muted transition-transform ${r.open ? "rotate-90" : ""}`} />
                      <span className="flex-none text-xs text-text-muted">{i + 1}</span>
                      {p.error ? <span className="truncate text-xs text-red-600 dark:text-red-400" title={p.error}>Ошибка: {p.error}</span> : <>
                        <span className="flex-none font-mono text-xs text-primary">{ci}</span>
                        <span className="min-w-0 truncate text-text-main" title={String(m.title)}>{String(m.title)}</span>
                        {typeof m.priorityCode === "string" && <span className="flex-none text-xs text-text-muted">· {m.priorityCode}</span>}
                      </>}
                    </button>
                    <button type="button" title="Копировать инцидент" aria-label={`Копировать инцидент ${i + 1}`} onClick={() => duplicate(r.key)}
                      className="rounded p-1.5 text-text-muted hover:bg-bg-subtle hover:text-text-main"><Copy className="h-3.5 w-3.5" /></button>
                    <button type="button" title="Убрать из корзины" aria-label={`Убрать инцидент ${i + 1}`} onClick={() => remove(r.key)}
                      className="rounded p-1.5 text-text-muted hover:bg-red-50 hover:text-red-500 dark:hover:bg-red-950/40"><Trash2 className="h-3.5 w-3.5" /></button>
                  </div>
                  {r.open && (
                    <div className="border-t border-border-main px-3 py-2">
                      <textarea value={r.text} onChange={e => patch(r.key, { text: e.target.value })} spellCheck={false} rows={14}
                        aria-label={`JSON инцидента ${i + 1}`}
                        className="w-full resize-y rounded-lg border border-border-main bg-[var(--color-input-bg)] px-3 py-2 font-mono text-[11px] leading-relaxed text-text-main focus:outline-none focus:ring-2 focus:ring-primary/30" />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <p className="mt-1.5 text-[11px] text-text-muted">Каждый инцидент — сообщение Sber ESM; услуга — <code className="font-mono">itService.code</code>.
            При каждой отправке у сообщений новые <code className="font-mono">id</code> и номер (<code className="font-mono">businessId</code>), время
            сдвигается к моменту отправки с теми же интервалами. Инструкции корзина не записывает.</p>
        </div>
      </div>
    </Modal>
  );
}
