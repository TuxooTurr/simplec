"use client";

import { useMemo, useState } from "react";
import { AlertTriangle, Loader2, RotateCcw, Send, Undo2, X } from "lucide-react";
import Modal from "@/components/ui/Modal";
import NotionRenderer from "@/components/NotionRenderer";
import { BTN, BTN_PRIMARY } from "@/components/incidents/ui";
import type { FormControl } from "@/lib/backgroundForms";
import { notify, onPage } from "@/lib/notifications";
import { sendIncBuilt, type IncPreviewItem, type IncRun } from "@/lib/incidentGenApi";

interface Row { item: IncPreviewItem; text: string; removed: boolean }

const pretty = (m: Record<string, unknown>) => JSON.stringify(m, null, 2);

/** Разобрать правку: объект с номером и заголовком — иначе текст ошибки. */
function parse(text: string): { msg?: Record<string, unknown>; error?: string } {
  let v: unknown;
  try { v = JSON.parse(text); } catch (e) { return { error: (e as Error).message }; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { error: "Сообщение должно быть JSON-объектом" };
  const m = v as Record<string, unknown>;
  if (typeof m.businessId !== "string" || !m.businessId.trim()) return { error: "Нет номера инцидента (businessId)" };
  if (typeof m.title !== "string" || !m.title.trim()) return { error: "Нет заголовка (title)" };
  return { msg: m };
}

/**
 * Предпросмотр пакета инцидентов: ровно те сообщения Sber ESM, что уйдут в Kafka. Каждое можно поправить (JSON) или
 * убрать из отправки. Отправляются как есть: тексты и время не выбираются заново. Открывается через openForm —
 * правки переживают переход между разделами, окно сворачивается на полку.
 */
export default function IncidentPreview({ control, items, scenario, scenarioName, topic, onSent }: {
  control: FormControl;
  items: IncPreviewItem[];
  scenario: string;
  scenarioName: string;
  topic: string;
  onSent: (run: IncRun) => void;
}) {
  const [rows, setRows] = useState<Row[]>(() => items.map(item => ({ item, text: pretty(item.message), removed: false })));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const parsed = useMemo(() => rows.map(r => parse(r.text)), [rows]);
  const live = rows.map((r, i) => ({ r, p: parsed[i] })).filter(x => !x.r.removed);
  const invalid = live.filter(x => x.p.error).length;
  const edited = rows.filter(r => !r.removed && r.text !== pretty(r.item.message)).length;

  const patch = (i: number, p: Partial<Row>) => setRows(prev => prev.map((r, k) => (k === i ? { ...r, ...p } : r)));

  const send = async () => {
    if (!live.length || invalid) return;
    if (!confirm(`Отправить в Kafka (топик ${topic}) сообщений: ${live.length}${edited ? `, из них поправлено: ${edited}` : ""}?`)) return;
    setBusy(true); setErr("");
    try {
      const run = await sendIncBuilt(scenario, live.map(x => ({ ...x.r.item, message: x.p.msg! })));
      const ok = run.results.filter(r => !r.error).length;
      notify({
        kind: ok === run.results.length ? "success" : "error",
        title: `Инциденты: отправлено ${ok} из ${run.results.length}`,
        text: scenarioName, links: [{ label: "Генераторы событий", href: "/event-generators" }],
        silent: onPage("/event-generators"),
      });
      onSent(run);
      control.close();
    } catch (e) { setErr((e as Error).message); setBusy(false); }
  };

  return (
    <Modal open onClose={() => { if (!busy) control.close(); }} title={`Предпросмотр · ${scenarioName} · ${rows.length}`} size="max-w-5xl"
      footer={(
        <div className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-xs text-text-muted">
            К отправке: <b className="text-text-main">{live.length}</b>
            {edited > 0 && <> · поправлено: {edited}</>}
            {rows.length > live.length && <> · убрано: {rows.length - live.length}</>}
            {invalid > 0 && <span className="text-red-600 dark:text-red-400"> · с ошибкой JSON: {invalid}</span>}
          </p>
          {err && <p role="alert" className="basis-full flex items-start gap-1.5 text-sm text-red-600 dark:text-red-400"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />{err}</p>}
          <button type="button" className={BTN} disabled={busy} onClick={() => control.close()}>Закрыть</button>
          <button type="button" className={BTN_PRIMARY} disabled={busy || !live.length || invalid > 0} onClick={() => void send()}
            title={invalid ? "Исправьте сообщения с ошибкой" : undefined}>
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            {busy ? "Отправляю…" : `Отправить (${live.length})`}</button>
        </div>
      )}>
      <div className="space-y-3">
        <p className="text-xs text-text-muted">Уйдут ровно эти сообщения: тексты и время — как здесь (время зафиксировано в момент предпросмотра).
          Поправьте JSON нужного сообщения или уберите его из отправки. Основные инциденты — первыми, за ними другие по той же АС.</p>
        {rows.map((r, i) => {
          const p = parsed[i];
          const changed = r.text !== pretty(r.item.message);
          const title = String(p.msg?.title ?? r.item.message.title ?? "");
          return (
            <details key={i} className={`rounded-lg border ${p.error && !r.removed ? "border-red-300 dark:border-red-800" : "border-border-main"} ${r.removed ? "opacity-50" : ""}`}
              open={i === 0}>
              <summary className="cursor-pointer px-3 py-2 text-sm">
                <span className={`mr-1.5 rounded px-1.5 py-0.5 text-[10px] font-medium ${r.item.main ? "bg-primary/10 text-primary" : "bg-bg-subtle text-text-muted"}`}>
                  {r.item.main ? "основной" : "другой на АС"}</span>
                <span className="font-mono text-xs text-primary">{r.item.ci}</span> · <span className={r.removed ? "line-through" : ""}>{title}</span>
                <span className="text-text-muted"> · {String(p.msg?.priorityCode ?? r.item.message.priorityCode ?? "")}</span>
                {changed && !r.removed && <span className="ml-1.5 rounded bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">поправлено</span>}
                {r.removed && <span className="ml-1.5 text-[10px] text-text-muted">не отправится</span>}
              </summary>
              <div className="border-t border-border-main px-3 py-2 space-y-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-semibold text-text-muted">Сообщение Sber ESM (JSON)</span>
                  {p.error && !r.removed && <span className="truncate text-[11px] text-red-600 dark:text-red-400" title={p.error}>{p.error}</span>}
                  <span className="flex-1" />
                  {changed && <button type="button" className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-text-main"
                    onClick={() => patch(i, { text: pretty(r.item.message) })}><RotateCcw className="w-3 h-3" /> Как было</button>}
                  <button type="button" className="inline-flex items-center gap-1 text-xs text-text-muted hover:text-red-500"
                    onClick={() => patch(i, { removed: !r.removed })} aria-pressed={r.removed}>
                    {r.removed ? <><Undo2 className="w-3 h-3" /> Вернуть</> : <><X className="w-3 h-3" /> Убрать</>}</button>
                </div>
                <textarea value={r.text} onChange={e => patch(i, { text: e.target.value })} disabled={r.removed} spellCheck={false}
                  aria-label={`JSON сообщения ${i + 1}`} rows={14}
                  className="w-full resize-y rounded-lg border border-border-main bg-[var(--color-input-bg)] px-3 py-2 font-mono text-[11px] leading-relaxed text-text-main focus:outline-none focus:ring-2 focus:ring-primary/30" />
                {r.item.instruction && (
                  <div><p className="text-xs font-semibold text-text-muted mb-1">Инструкция (запишется в БД после отправки)</p><NotionRenderer text={r.item.instruction} /></div>
                )}
              </div>
            </details>
          );
        })}
      </div>
    </Modal>
  );
}
