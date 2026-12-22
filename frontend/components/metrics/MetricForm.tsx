"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, ChevronRight, Loader2, Play, Plus, Save, X } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { Select } from "@/components/ui/Select";
import MetricChart from "@/components/metrics/MetricChart";
import {
  BLANK, formErrors, fromMetric, HEALTH, HEALTH_IDS, PATTERNS, TEMPLATES, toBody, TYPES, type BaseMode, type HealthMode, type MetricFormState,
} from "@/components/metrics/model";
import { BTN, BTN_PRIMARY, INPUT } from "@/components/incidents/ui";
import type { FormControl } from "@/lib/backgroundForms";
import { createMetric, previewDraft, toggleMetric, updateMetric, type DraftPreview, type Metric, type System } from "@/lib/metricsApi";

const LABEL = "mb-1 block text-xs font-medium text-text-muted";

function Field({ label, error, className = "", children }: { label: string; error?: string; className?: string; children: ReactNode }) {
  return (
    <label className={`block min-w-0 ${className}`}>
      <span className={LABEL}>{label}</span>
      {children}
      {error && <span className="mt-1 block text-xs text-red-600 dark:text-red-400">{error}</span>}
    </label>
  );
}

function Block({ title, hint, error, children }: { title: string; hint: string; error?: string; children: ReactNode }) {
  return (
    <section className="border-t border-border-main pt-4 first:border-0 first:pt-0">
      <h3 className="text-sm font-semibold text-text-main">{title}</h3>
      <p className="mb-2.5 text-xs text-text-muted">{hint}</p>
      {children}
      {error && <p className="mt-1.5 text-xs text-red-600 dark:text-red-400">{error}</p>}
    </section>
  );
}

/** Выбор одного из вариантов кнопками в ряд. */
function Choice<T extends string>({ label, value, options, onChange }: {
  label: string; value: T; options: { id: T; label: string; hint?: string }[]; onChange: (v: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map(o => (
        <button key={o.id} type="button" role="radio" aria-checked={o.id === value} title={o.hint} onClick={() => onChange(o.id)}
          className={`rounded-lg border px-3 py-1.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40
            ${o.id === value ? "border-primary bg-primary/10 font-medium text-primary" : "border-border-main text-text-main hover:bg-bg-subtle"}`}>{o.label}</button>
      ))}
    </div>
  );
}

const BASE: { id: BaseMode; label: string; hint: string }[] = [
  { id: "none", label: "Не передавать", hint: "baseline_value: null" },
  { id: "fixed", label: "Одно число", hint: "Всегда одна и та же базовая линия" },
  { id: "offset", label: "Рядом со значением", hint: "Значение плюс или минус число" },
];
const HEALTH_MODES: { id: HealthMode; label: string; hint: string }[] = [
  { id: "none", label: "Не передавать", hint: "metric_status: null" },
  { id: "auto", label: "По порогам", hint: "Статус того порога, в который попало значение" },
  { id: "fixed", label: "Всегда один", hint: "Один и тот же статус, какое бы ни было значение" },
  { id: "degrading", label: "Ухудшается", hint: "От нормы до массового за заданное время" },
  { id: "flapping", label: "Мигает", hint: "Норма и «Высокий» по очереди" },
];

/**
 * Метрика на одном листе: что за метрика → значение → базовая линия → пороги → здоровье. Справа сразу видно график на будущее
 * и сообщения, которые уйдут в Kafka: их собирает тот же код сервера, что и настоящую отправку.
 * source — правка (copy = false) или копия (copy = true) готовой метрики.
 */
export default function MetricForm({ control, system, source, copy = false, onSaved }: {
  control: FormControl;
  system: System;
  source?: Metric;
  copy?: boolean;
  onSaved: () => void;
}) {
  const editing = source && !copy ? source : null;
  const [f, setF] = useState<MetricFormState>(() => (source ? { ...fromMetric(source), ...(copy ? { name: `${source.metricName}-2` } : {}) } : BLANK));
  const [more, setMore] = useState(false);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState<"" | "save" | "start">("");
  const [err, setErr] = useState("");
  const [preview, setPreview] = useState<DraftPreview | null>(null);
  const [previewErr, setPreviewErr] = useState("");

  const patch = (p: Partial<MetricFormState>) => setF(prev => ({ ...prev, ...p }));
  const errors = formErrors(f);
  const bad = Object.keys(errors).length > 0;
  const objectCiHidden = !!errors.objectCi && !more;

  // Название для графика не обязательно: пока его нет, показывается пример.
  const draft = useMemo(() => {
    const { name: _name, ...rest } = formErrors(f);
    return Object.keys(rest).length ? "" : JSON.stringify(toBody({ ...f, name: f.name.trim() || "НАЗВАНИЕ" }));
  }, [f]);
  useEffect(() => {
    if (!draft) return;
    const ctl = new AbortController();
    const t = setTimeout(() => {
      previewDraft(system.id, JSON.parse(draft), editing?.id, ctl.signal).then(
        p => { setPreview(p); setPreviewErr(""); },
        e => { if (!ctl.signal.aborted) setPreviewErr((e as Error).message); });
    }, 300);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [draft, system.id, editing?.id]);

  const save = async (start: boolean) => {
    setTried(true);
    if (bad) { if (objectCiHidden) setMore(true); return; }
    setBusy(start ? "start" : "save"); setErr("");
    try {
      if (editing) {
        const m = await updateMetric(editing.id, toBody(f));
        if (start && !m.isActive) await toggleMetric(m.id);
      } else await createMetric(system.id, { ...toBody(f), start });
      onSaved();
      control.close();
    } catch (e) { setErr((e as Error).message); setBusy(""); }
  };

  const setRow = (i: number, p: Partial<MetricFormState["rows"][number]>) => patch({ rows: f.rows.map((r, k) => (k === i ? { ...r, ...p } : r)) });
  const addRow = () => {
    const last = f.rows[f.rows.length - 1];
    patch({ rows: [...f.rows, { status: Math.min(5, (last?.status ?? 0) + 1), from: last?.to ?? "0", to: "" }] });
  };

  return (
    <Modal open onClose={() => { if (!busy) control.close(); }} size="max-w-6xl"
      title={`${editing ? "Метрика" : copy ? "Копия метрики" : "Новая метрика"} · ${system.name}`}
      footer={(
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-0 flex-1">
            {err && <p role="alert" className="flex items-start gap-1.5 text-sm text-red-600 dark:text-red-400"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{err}</p>}
            {!err && tried && bad && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{Object.values(errors)[0]}</p>}
          </div>
          <button type="button" className={BTN} disabled={!!busy} onClick={() => control.close()}>Отмена</button>
          <button type="button" className={editing?.isActive ? BTN_PRIMARY : BTN} disabled={!!busy} onClick={() => void save(false)}>
            {busy === "save" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Сохранить</button>
          {!editing?.isActive && (
            <button type="button" className={BTN_PRIMARY} disabled={!!busy} onClick={() => void save(true)}>
              {busy === "start" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />} Сохранить и запустить</button>
          )}
        </div>
      )}>
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,460px)] gap-6">
        <div className="space-y-5">
          {!source && (
            <div className="flex flex-wrap items-center gap-1.5 text-sm">
              <span className="text-text-muted">Заготовка:</span>
              {TEMPLATES.map(t => (
                <button key={t.label} type="button" className={`${BTN} py-1`}
                  onClick={() => setF(prev => ({ ...t.state, name: prev.name, description: prev.description, objectName: prev.objectName, objectCi: prev.objectCi }))}>{t.label}</button>
              ))}
            </div>
          )}

          <Block title="Что за метрика" hint="Уходит в топик METADATA при запуске и дальше раз в сутки">
            <div className="grid grid-cols-6 gap-3">
              <Field label="Название" className="col-span-3" error={tried ? errors.name : undefined}>
                <input autoFocus value={f.name} maxLength={255} placeholder="CERT-REQUEST-FAIL" className={INPUT} onChange={e => patch({ name: e.target.value })} /></Field>
              <Field label="Описание" className="col-span-3">
                <input value={f.description} maxLength={255} placeholder="Как название, если пусто" className={INPUT} onChange={e => patch({ description: e.target.value })} /></Field>
              <div className="col-span-2"><span className={LABEL}>Тип</span>
                <Select value={f.type} onChange={type => patch({ type })} aria-label="Тип метрики">
                  {Object.entries(TYPES).map(([id, label]) => <option key={id} value={id}>{`${label} · ${id}`}</option>)}
                </Select></div>
              <Field label="Единица" className="col-span-2">
                <input value={f.unit} maxLength={32} placeholder="tps, %, ms" className={INPUT} onChange={e => patch({ unit: e.target.value })} /></Field>
              <Field label="Отправлять каждые, секунд" className="col-span-2" error={errors.period}>
                <input value={f.period} inputMode="numeric" className={INPUT} onChange={e => patch({ period: e.target.value })} /></Field>
            </div>
            <button type="button" aria-expanded={more} onClick={() => setMore(v => !v)} className="mt-2.5 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
              <ChevronRight className={`h-3.5 w-3.5 transition-transform ${more ? "rotate-90" : ""}`} /> Объект и группа</button>
            {more && (
              <div className="mt-2 grid grid-cols-2 gap-3">
                <Field label="Объект"><input value={f.objectName} placeholder={system.name} className={INPUT} onChange={e => patch({ objectName: e.target.value })} /></Field>
                <Field label="КЭ объекта" error={errors.objectCi}><input value={f.objectCi} placeholder={system.itServiceCi} className={INPUT} onChange={e => patch({ objectCi: e.target.value })} /></Field>
                <Field label="Тип объекта"><input value={f.objectType} placeholder="service" className={INPUT} onChange={e => patch({ objectType: e.target.value })} /></Field>
                <div><span className={LABEL}>Группа</span>
                  <Select value={f.group} onChange={group => patch({ group })} aria-label="Группа метрики">
                    <option value="App">Приложение · App</option><option value="Infra">Инфраструктура · Infra</option>
                  </Select></div>
              </div>
            )}
          </Block>

          <Block title="Значение" hint={PATTERNS.find(p => p.id === f.pattern)!.hint} error={errors.values}>
            <Choice label="Как меняется значение" value={f.pattern} options={PATTERNS} onChange={pattern => patch({ pattern })} />
            <div className="mt-2.5 flex gap-3">
              <Field label={f.pattern === "constant" ? "Значение" : f.pattern === "spike" ? "Обычно" : "От"} className="w-32">
                <input value={f.min} inputMode="decimal" className={INPUT} onChange={e => patch({ min: e.target.value })} /></Field>
              {f.pattern !== "constant" && <Field label={f.pattern === "spike" ? "Всплеск до" : "До"} className="w-32">
                <input value={f.max} inputMode="decimal" className={INPUT} onChange={e => patch({ max: e.target.value })} /></Field>}
              {f.pattern === "sine" && <Field label="Полная волна, минут" className="w-40">
                <input value={f.wave} inputMode="numeric" className={INPUT} onChange={e => patch({ wave: e.target.value })} /></Field>}
              {f.pattern === "spike" && <Field label="Всплеск каждые, минут" className="w-40">
                <input value={f.spike} inputMode="numeric" className={INPUT} onChange={e => patch({ spike: e.target.value })} /></Field>}
            </div>
          </Block>

          <Block title="Базовая линия" hint="Обычный уровень метрики, с которым сравнивают значение" error={errors.baseline}>
            <div className="flex flex-wrap items-center gap-3">
              <Choice label="Базовая линия" value={f.baseMode} options={BASE} onChange={baseMode => patch({ baseMode })} />
              {f.baseMode !== "none" && (
                <label className="flex items-center gap-2 text-sm text-text-muted">{f.baseMode === "fixed" ? "Число" : "Значение +"}
                  <input value={f.baseValue} inputMode="decimal" aria-label={f.baseMode === "fixed" ? "Базовая линия" : "Отличие базовой линии от значения"}
                    placeholder={f.baseMode === "offset" ? "−5" : ""} className={`${INPUT} !w-24`} onChange={e => patch({ baseValue: e.target.value })} /></label>
              )}
            </div>
          </Block>

          <Block title="Пороги" hint="Какому статусу соответствует значение. Пустая граница — без ограничения. Нет порогов — в THRESHOLDS ничего не уходит" error={errors.thresholds}>
            <div className="space-y-1.5">
              {f.rows.map((r, i) => (
                <div key={i} className="flex items-center gap-2 text-sm text-text-muted">
                  <span aria-hidden className="h-2.5 w-2.5 flex-none rounded-full" style={{ background: HEALTH[r.status].color }} />
                  <div className="w-60"><Select value={String(r.status)} onChange={v => setRow(i, { status: Number(v) })} aria-label={`Статус порога ${i + 1}`}>
                    {HEALTH_IDS.map(h => <option key={h} value={String(h)}>{`${HEALTH[h].label} · ${HEALTH[h].code}`}</option>)}
                  </Select></div>
                  от <input value={r.from} inputMode="decimal" aria-label={`Порог ${i + 1}: от`} className={`${INPUT} !w-24`} onChange={e => setRow(i, { from: e.target.value })} />
                  до <input value={r.to} inputMode="decimal" aria-label={`Порог ${i + 1}: до`} className={`${INPUT} !w-24`} onChange={e => setRow(i, { to: e.target.value })} />
                  <button type="button" aria-label={`Убрать порог ${i + 1}`} onClick={() => patch({ rows: f.rows.filter((_, k) => k !== i) })}
                    className="rounded p-1 hover:bg-bg-subtle hover:text-red-500"><X className="h-4 w-4" /></button>
                </div>
              ))}
            </div>
            <div className="mt-2 flex items-center gap-4">
              {f.rows.length < 5 && <button type="button" className={`${BTN} py-1`} onClick={addRow}><Plus className="h-4 w-4" /> Порог</button>}
              {f.rows.length > 1 && (
                <label className="flex items-center gap-2 text-xs text-text-muted">Значение попало в несколько порогов — брать
                  <span className="w-32"><Select value={f.selector} onChange={v => patch({ selector: v as "best" | "worst" })} aria-label="Какой порог брать">
                    <option value="worst">худший</option><option value="best">лучший</option>
                  </Select></span></label>
              )}
            </div>
          </Block>

          <Block title="Здоровье" hint={HEALTH_MODES.find(h => h.id === f.healthMode)!.hint} error={errors.health}>
            <div className="flex flex-wrap items-center gap-3">
              <Choice label="Здоровье" value={f.healthMode} options={HEALTH_MODES} onChange={healthMode => patch({ healthMode })} />
              {f.healthMode === "fixed" && <div className="w-56"><Select value={String(f.healthStatus)} onChange={v => patch({ healthStatus: Number(v) })} aria-label="Статус здоровья">
                {HEALTH_IDS.map(h => <option key={h} value={String(h)}>{`${HEALTH[h].label} · ${HEALTH[h].code}`}</option>)}
              </Select></div>}
              {f.healthMode === "degrading" && <label className="flex items-center gap-2 text-sm text-text-muted">За, часов
                <input value={f.degrade} inputMode="numeric" className={`${INPUT} !w-20`} onChange={e => patch({ degrade: e.target.value })} /></label>}
              {f.healthMode === "flapping" && <label className="flex items-center gap-2 text-sm text-text-muted">Менять каждые, минут
                <input value={f.flap} inputMode="numeric" className={`${INPUT} !w-20`} onChange={e => patch({ flap: e.target.value })} /></label>}
            </div>
          </Block>
        </div>

        <aside className="sticky top-0 self-start space-y-4" aria-label="Предпросмотр">
          <div className="rounded-xl border border-border-main bg-bg-card p-3">
            <h3 className="mb-2 text-sm font-semibold text-text-main">Так будет выглядеть</h3>
            {preview ? <MetricChart points={preview.points} rows={formErrors(f).thresholds ? [] : f.rows} unit={f.unit} />
              : <div className="flex h-52 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-text-muted" /></div>}
            {(previewErr || !draft) && <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">{previewErr || "График обновится, когда поля слева будут заполнены верно"}</p>}
          </div>
          {preview && (
            <div className="rounded-xl border border-border-main bg-bg-card">
              <h3 className="px-3 pt-3 text-sm font-semibold text-text-main">Что уйдёт в Kafka</h3>
              {([["DATA", "значение, базовая линия, здоровье", preview.data], ["METADATA", "описание метрики", preview.metadata],
                ["THRESHOLDS", "пороги", preview.thresholds]] as const).map(([kind, what, msg]) => (
                <details key={kind} className="border-b border-border-main px-3 py-2 last:border-0">
                  <summary className="cursor-pointer text-xs text-text-muted"><b className="text-text-main">{kind}</b> · {msg ? what : "не отправляется: порогов нет"}</summary>
                  {msg && <pre className="mt-2 max-h-56 overflow-auto rounded-lg bg-[var(--color-code-bg)] p-2 font-mono text-[11px] leading-relaxed text-text-main">{JSON.stringify(msg, null, 2)}</pre>}
                </details>
              ))}
            </div>
          )}
        </aside>
      </div>
    </Modal>
  );
}
