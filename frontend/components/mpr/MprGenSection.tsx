"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowLeftRight, Check, ChevronRight, Copy, Eye, History, Loader2, Pencil, Plus, Send, Settings2, Trash2, Upload } from "lucide-react";
import Modal from "@/components/ui/Modal";
import ScenarioIcon from "@/components/incidents/ScenarioIcon";
import { BTN, BTN_PRIMARY, INPUT } from "@/components/incidents/ui";
import MprBasketDialog from "@/components/mpr/MprBasketDialog";
import MprGenSettings from "@/components/mpr/MprGenSettings";
import MprParamsFields, { MprScenarioSwitch, draftProblem, toDraft, toParams, type MprDraft } from "@/components/mpr/MprParamsFields";
import { useSplitView } from "@/contexts/WorkspaceContext";
import { openForm } from "@/lib/backgroundForms";
import { notify, onPage } from "@/lib/notifications";
import {
  MPR_SCENARIOS, addMprExamples, clearMprHistory, deleteMprBasket, deleteMprExample, getMprHistory, getMprState, parseCis, previewMpr, scenarioLabel,
  sendMpr, sendMprBasket, setMprExampleScenario, type MprBasket, type MprPreviewItem, type MprResult, type MprRun, type MprScenario, type MprState,
} from "@/lib/mprGenApi";

const FORM_KEY = "st_mpr_form";   // черновик формы — одного браузера
const PAGE = "/event-generators";
const STEP = "flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-text-muted";
const NUM = "inline-flex h-5 w-5 flex-none items-center justify-center rounded-full bg-primary/10 text-[11px] font-bold text-primary";
const pretty = (v: unknown) => JSON.stringify(v, null, 2);
const CHIP = "inline-flex flex-none items-center rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide";
const CHIP_TONE: Record<MprScenario, string> = {
  change: "bg-violet-100 text-violet-700 dark:bg-violet-950/50 dark:text-violet-300",
  run: "bg-sky-100 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300",
};
/** Метка сценария Change / Run. */
const ScenarioChip = ({ s }: { s?: MprScenario }) => (s ? <span className={`${CHIP} ${CHIP_TONE[s]}`}>{scenarioLabel(s)}</span> : null);

function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? few : many;
}

/** Результат запуска: по каждому сообщению цепочки — шаг, топик, строк, смещение в Kafka или ошибка. */
function ResultTable({ run }: { run: MprRun }) {
  const [copied, setCopied] = useState(false);
  const ok = run.results.filter(r => !r.error).length;
  const copy = async () => {
    try { await navigator.clipboard.writeText(run.numbers.join("\n")); setCopied(true); setTimeout(() => setCopied(false), 1500); }
    catch { /* браузер не дал доступ к буферу */ }
  };
  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-3 text-sm">
        <span className="text-green-700 dark:text-green-400">Отправлено: {ok} из {run.results.length}</span>
        <span className="text-text-muted">МПР: <span className="font-mono text-xs">{run.numbers.join(", ")}</span></span>
        <span className="flex-1" />
        {run.numbers.length > 0 && <button type="button" className={BTN} onClick={() => void copy()}>
          {copied ? <Check className="w-3.5 h-3.5 text-green-600" /> : <Copy className="w-3.5 h-3.5" />} Номера МПР</button>}
      </div>
      <div className="overflow-auto scrollbar-thin rounded-lg border border-border-main">
        <table className="w-full text-sm">
          <thead className="bg-bg-subtle text-[11px] uppercase tracking-wide text-text-muted">
            <tr><th className="text-left px-3 py-2">Шаг</th><th className="text-left px-3 py-2">Топик · таблица</th>
              <th className="text-right px-3 py-2">Строк</th><th className="text-left px-3 py-2">Kafka</th></tr>
          </thead>
          <tbody>
            {run.results.map((r: MprResult, i) => (
              <tr key={i} className="border-t border-border-main align-top">
                <td className="px-3 py-1.5 whitespace-nowrap"><span className={NUM}>{r.step}</span> <span className="text-text-main">{r.title}</span>
                  {r.step === 4 && r.numbers[0] && <span className="block font-mono text-[11px] text-text-muted">{r.numbers[0]}</span>}</td>
                <td className="px-3 py-1.5 text-xs"><span className="font-mono">{r.topic}</span><span className="block text-text-muted font-mono">{r.table}</span></td>
                <td className="px-3 py-1.5 text-right text-xs">{r.rows}</td>
                <td className="px-3 py-1.5 text-xs">{r.error ? <span className="text-red-600 dark:text-red-400">{r.error}</span>
                  : <span className="text-text-muted">p{r.partition} · offset {r.offset}</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Загрузка своих примеров: файл mpr_examples_*.json или вставленный JSON — массив сообщений {table_name, table_schema, data}. */
function ExamplesUpload({ initialScenario, onDone }: {
  initialScenario: MprScenario;
  onDone: (st: { added: number; skipped: number; examples: MprState["examples"] }, scenario: MprScenario) => void;
}) {
  const [scenario, setScenario] = useState<MprScenario>(initialScenario);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const upload = async (raw: string) => {
    let v: unknown;
    try { v = JSON.parse(raw); } catch (e) { setErr(`Это не JSON: ${(e as Error).message}`); return; }
    setBusy(true); setErr("");
    try { onDone(await addMprExamples(v, scenario), scenario); } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  return (
    <div className="space-y-3">
      <div role="radiogroup" aria-label="Сценарий загружаемых примеров" className="flex flex-wrap gap-2">
        {MPR_SCENARIOS.map(sc => (
          <button key={sc.value} type="button" role="radio" aria-checked={scenario === sc.value} onClick={() => setScenario(sc.value)}
            className={`flex-1 basis-[200px] rounded-lg border px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40
              ${scenario === sc.value ? "border-primary bg-primary/5" : "border-border-main hover:border-primary/40 hover:bg-bg-subtle"}`}>
            <span className="font-medium text-text-main">{sc.label}</span>
          </button>
        ))}
      </div>
      <p className="text-sm text-text-muted">Все примеры из файла попадут в сценарий {scenarioLabel(scenario)}; перенести пример можно и потом. Файл вида <code className="font-mono">mpr_examples_*.json</code> — массив сообщений
        {" "}<code className="font-mono">{"{table_name, table_schema, data:[…]}"}</code>. Каждое сообщение — отдельный пример; повторы не добавляются.
        Номер МПР и услуга подставляются при отправке.</p>
      <div className="flex items-center gap-2">
        <input ref={fileRef} type="file" accept=".json,application/json" className="hidden"
          onChange={e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) void f.text().then(upload); }} />
        <button type="button" className={BTN} disabled={busy} onClick={() => fileRef.current?.click()}><Upload className="w-4 h-4" /> Выбрать файл</button>
        <span className="text-xs text-text-muted">или вставьте JSON ниже</span>
      </div>
      <textarea value={text} onChange={e => setText(e.target.value)} rows={10} spellCheck={false} aria-label="JSON примеров МПР"
        placeholder='[{"table_name": "espd13_sbrisktaskm1", "table_schema": "espd_receiver", "data": [{…}]}]'
        className={`${INPUT} resize-y font-mono text-[11px] leading-relaxed`} />
      {err && <p role="alert" className="flex items-start gap-1.5 text-sm text-red-600 dark:text-red-400"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />{err}</p>}
      <div className="flex justify-end">
        <button type="button" className={BTN_PRIMARY} disabled={busy || !text.trim()} onClick={() => void upload(text)}>
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />} Добавить</button>
      </div>
    </div>
  );
}

/** Предпросмотр цепочки: сообщения по шагам, JSON — по клику. Номера МПР и имена серверов при отправке выбираются заново. */
function PreviewList({ items }: { items: MprPreviewItem[] }) {
  const [open, setOpen] = useState<number | null>(2);
  return (
    <div className="space-y-2">
      <p className="text-xs text-text-muted">Так выглядит цепочка. При отправке номер МПР и номера серверов выбираются заново.</p>
      {items.map((m, i) => (
        <div key={i} className="rounded-lg border border-border-main">
          <button type="button" onClick={() => setOpen(o => (o === i ? null : i))} aria-expanded={open === i}
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm">
            <ChevronRight className={`h-4 w-4 flex-none text-text-muted transition-transform ${open === i ? "rotate-90" : ""}`} />
            <span className={NUM}>{m.step}</span>
            <span className="font-medium text-text-main">{m.title}</span>
            <span className="min-w-0 truncate font-mono text-xs text-text-muted">{m.topic} · {m.table}</span>
            <span className="flex-1" />
            <span className="flex-none text-xs text-text-muted">{m.value.data.length} {plural(m.value.data.length, "строка", "строки", "строк")}
              {m.numbers?.length ? ` · ${m.numbers.join(", ")}` : ""}</span>
          </button>
          {open === i && (
            <pre className="max-h-[360px] overflow-auto scrollbar-thin border-t border-border-main bg-bg-subtle/40 px-3 py-2 font-mono text-[11px] leading-relaxed text-text-main">
              {pretty(m.value)}</pre>
          )}
        </div>
      ))}
    </div>
  );
}

/** Параметры формы из значений по умолчанию в настройках. */
const defaults = (s: MprState, example_id: string): MprDraft => toDraft({
  example_id, service_ci: s.settings.service_ci, ir_ci: s.settings.ir_ci, server_prefix: s.settings.server_prefix, related_cis: s.settings.related_cis,
});

/**
 * Генератор МПР: пример МПР (встроенные SOWA, RHEL и загруженные) + параметры цепочки → в Kafka по порядку уходят
 * КЭ серверов и их связи с ИР (топик CMDB), затем МПР и связи МПР–КЭ (топик МПР) — как в ноутбуке владельца.
 * Корзины — сохранённые параметры, клик отправляет цепочку сразу. Подключение и топики — «Настройки».
 */
export default function MprGenSection() {
  const split = useSplitView();
  const [st, setSt] = useState<MprState | null>(null);
  const [draft, setDraftState] = useState<MprDraft | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState<"" | "preview" | "send">("");
  const [run, setRun] = useState<MprRun | null>(null);
  const [sending, setSending] = useState<string | null>(null);
  const [preview, setPreview] = useState<MprPreviewItem[] | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<MprRun[] | null>(null);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [scenario, setScenarioState] = useState<MprScenario>("change");

  const setDraft = (p: Partial<MprDraft>) => setDraftState(prev => {
    if (!prev) return prev;
    const v = { ...prev, ...p };
    try { localStorage.setItem(FORM_KEY, JSON.stringify(v)); } catch { /* приватный режим */ }
    return v;
  });
  const load = useCallback(() => {
    getMprState().then(s => {
      setSt(s);
      let saved: Partial<MprDraft> = {};
      try { saved = JSON.parse(localStorage.getItem(FORM_KEY) || "{}"); } catch { /* черновика нет */ }
      const base = defaults(s, s.examples[0]?.id ?? "");
      const exampleOk = s.examples.some(e => e.id === saved.example_id);
      const example_id = exampleOk ? saved.example_id! : base.example_id;
      setDraftState({ ...base, ...saved, example_id });
      setScenarioState(s.examples.find(e => e.id === example_id)?.scenario ?? "change");
    }, e => setErr((e as Error).message));
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (historyOpen) getMprHistory().then(r => setHistory(r.history), e => setErr((e as Error).message)); }, [historyOpen]);

  if (!st || !draft) return (
    <div className="flex items-center justify-center h-full">
      {err ? <p className="text-sm text-red-600">{err}</p> : <Loader2 className="w-6 h-6 animate-spin text-primary" />}
    </div>
  );

  const example = st.examples.find(e => e.id === draft.example_id);
  const shown = st.examples.filter(e => e.scenario === scenario);
  /** Смена сценария: если выбранный пример из другого — берём первый пример нового сценария. */
  const pickScenario = (s: MprScenario, examples = st.examples) => {
    setScenarioState(s);
    if (!examples.some(e => e.id === draft.example_id && e.scenario === s)) setDraft({ example_id: examples.find(e => e.scenario === s)?.id ?? "" });
  };
  const cisCount = parseCis(draft.cis).length;
  const problem = draftProblem(draft);
  const rows = example?.rows ?? 0;

  const doPreview = async () => {
    setBusy("preview"); setErr("");
    try { setPreview((await previewMpr(toParams(draft))).items); } catch (e) { setErr((e as Error).message); }
    setBusy("");
  };
  const doSend = async () => {
    if (!confirm(`Отправить в Sber911 МПР ${scenarioLabel(example?.scenario)} «${example?.name}» (${rows} ${plural(rows, "строка", "строки", "строк")}) на услугу ${draft.service_ci.trim()} `
      + `с ${cisCount} ${plural(cisCount, "сервером", "серверами", "серверами")}?\n${st.settings.cmdb_topic} → ${st.settings.mpr_topic}`)) return;
    setBusy("send"); setErr(""); setRun(null);
    try { setRun(await sendMpr(toParams(draft), example?.name ?? "")); } catch (e) { setErr((e as Error).message); }
    setBusy("");
  };

  const setBaskets = (b: MprBasket[]) => setSt(prev => (prev ? { ...prev, baskets: b } : prev));
  const editBasket = (editing: MprBasket | null) => openForm(control => (
    <MprBasketDialog control={control} editing={editing} initial={editing ? toDraft(editing.params) : draft} examples={st.examples}
      prefixes={st.serverPrefixes} onSaved={setBaskets} />
  ));
  /** Клик по корзине — сразу вся цепочка; результат — уведомлением и таблицей. */
  const sendBasket = async (b: MprBasket) => {
    setSending(b.id); setErr(""); setRun(null);
    try {
      const r = await sendMprBasket(b.id);
      const ok = r.results.filter(x => !x.error).length;
      notify({ kind: ok === r.results.length ? "success" : "error", title: `Корзина МПР «${b.name}»: отправлено ${ok} из ${r.results.length}`,
        text: `МПР: ${r.numbers.join(", ")}`, links: [{ label: "Генераторы событий", href: PAGE }], silent: onPage(PAGE) });
      setRun(r);
    } catch (e) {
      const m = (e as Error).message;
      notify({ kind: "error", title: `Корзина МПР «${b.name}» не отправлена`, text: m, silent: onPage(PAGE) });
      setErr(m);
    }
    setSending(null);
  };
  const removeBasket = async (b: MprBasket) => {
    if (!confirm(`Удалить корзину «${b.name}»? МПР в Sber911 останутся.`)) return;
    try { setBaskets((await deleteMprBasket(b.id)).baskets); } catch (e) { setErr((e as Error).message); }
  };
  const removeExample = async (id: string, name: string) => {
    if (!confirm(`Удалить пример «${name}»? Корзины с ним перестанут отправляться.`)) return;
    try {
      const r = await deleteMprExample(id);
      setSt({ ...st, examples: r.examples });
      if (draft.example_id === id) setDraft({ example_id: r.examples.find(e => e.scenario === scenario)?.id ?? "" });
    } catch (e) { setErr((e as Error).message); }
  };
  /** Перенести пример в другой сценарий; корзины с ним переходят вместе с ним. */
  const moveExample = async (id: string, to: MprScenario) => {
    try {
      const r = await setMprExampleScenario(id, to);
      setSt({ ...st, examples: r.examples });
      if (draft.example_id === id) setDraft({ example_id: r.examples.find(e => e.scenario === scenario)?.id ?? "" });
    } catch (e) { setErr((e as Error).message); }
  };
  const exampleOf = (id: string) => st.examples.find(e => e.id === id);

  return (
    <div className="h-full overflow-y-auto scrollbar-thin">
      <div className="p-6 space-y-4">
        <div className="flex items-center gap-2">
          <p className="text-sm text-text-muted">Отправьте корзину одним кликом или выберите пример МПР и параметры. Уходит цепочка: КЭ серверов и связи с ИР
            (<code className="font-mono">{st.settings.cmdb_topic}</code>), затем МПР и её связи (<code className="font-mono">{st.settings.mpr_topic}</code>).</p>
          <span className="flex-1" />
          <button type="button" className={BTN} onClick={() => setHistoryOpen(true)}><History className="w-4 h-4" /> История</button>
          <button type="button" className={BTN} onClick={() => setSettingsOpen(true)}><Settings2 className="w-4 h-4" /> Настройки</button>
        </div>
        {err && <p className="flex items-start gap-2 text-sm text-red-600 dark:text-red-400"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /> {err}</p>}

        {/* Зона одна — результат сбоку, зон две — под формой */}
        <div className={run && !split ? "grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] items-start gap-4" : "space-y-4"}>
        <div className="space-y-4">
        <section className="rounded-xl border border-border-main bg-bg-card p-4" aria-labelledby="mpr-baskets">
          <h3 id="mpr-baskets" className={STEP}>Корзины
            <span className="font-normal normal-case tracking-normal">· сохранённые наборы — клик отправляет всю цепочку</span></h3>
          <div className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-2">
            {st.baskets.map(b => {
              const now = sending === b.id;
              const exm = exampleOf(b.params.example_id);
              const ex = exm?.name;
              return (
                <div key={b.id} className="group relative">
                  <button type="button" onClick={() => void sendBasket(b)} disabled={!!sending}
                    title={`${exm ? `${scenarioLabel(exm.scenario)} · ${ex}` : "пример удалён"} · ${b.params.service_ci} · ${b.params.related_cis.length} серверов`}
                    className="flex w-full items-start gap-2.5 rounded-lg border border-border-main p-2.5 pr-14 text-left transition-colors
                      hover:border-primary/40 hover:bg-bg-subtle disabled:cursor-wait disabled:opacity-60
                      focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
                    {now ? <span className="inline-flex h-8 w-8 flex-none items-center justify-center rounded-lg bg-primary text-white">
                      <Loader2 className="h-4 w-4 animate-spin" /></span> : <ScenarioIcon name={b.icon} />}
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium leading-tight text-text-main">{b.name}</span>
                      <span className={`mt-0.5 block truncate text-[11px] leading-snug ${ex ? "text-text-muted" : "text-red-600 dark:text-red-400"}`}>
                        {now ? "Отправляю…" : ex ? <>{scenarioLabel(exm?.scenario)} · {b.params.service_ci} · {b.params.related_cis.length} {plural(b.params.related_cis.length, "сервер", "сервера", "серверов")}</>
                          : "Пример МПР удалён — измените корзину"}</span>
                    </span>
                  </button>
                  <span className="absolute right-1.5 top-1.5 flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                    <button type="button" title="Изменить" aria-label={`Изменить корзину ${b.name}`} onClick={() => editBasket(b)}
                      className="rounded p-1.5 text-text-muted hover:bg-bg-subtle hover:text-text-main"><Pencil className="h-3.5 w-3.5" /></button>
                    <button type="button" title="Удалить" aria-label={`Удалить корзину ${b.name}`} onClick={() => void removeBasket(b)}
                      className="rounded p-1.5 text-text-muted hover:bg-red-50 hover:text-red-500 dark:hover:bg-red-950/40"><Trash2 className="h-3.5 w-3.5" /></button>
                  </span>
                </div>
              );
            })}
            <button type="button" onClick={() => editBasket(null)} aria-label="Новая корзина МПР"
              className="flex items-center justify-center gap-2 rounded-lg border border-dashed border-border-main p-2.5 text-sm text-text-muted
                transition-colors hover:border-primary/40 hover:bg-bg-subtle hover:text-primary min-h-[58px]
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
              <Plus className="h-4 w-4" /> {st.baskets.length ? "Корзина" : "Собрать первую корзину"}</button>
          </div>
        </section>

        <section className="rounded-xl border border-border-main bg-bg-card p-4" aria-labelledby="mpr-step-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id="mpr-step-1" className={STEP}><span className={NUM}>1</span> Пример МПР
              <span className="font-normal normal-case tracking-normal whitespace-nowrap">· номер и услуга подставляются при отправке</span></h3>
            <span className="flex-1" />
            <MprScenarioSwitch value={scenario} onChange={s => pickScenario(s)} examples={st.examples} />
            <button type="button" className={BTN} onClick={() => setUploadOpen(true)}><Upload className="w-4 h-4" /> Загрузить примеры</button>
          </div>
          <div role="radiogroup" aria-labelledby="mpr-step-1" className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-2">
            {!shown.length && (
              <p className="col-span-full rounded-lg border border-dashed border-border-main px-3 py-4 text-center text-sm text-text-muted">
                Примеров {scenarioLabel(scenario)} нет — нажмите «Загрузить примеры» или перенесите пример из другого сценария.</p>
            )}
            {shown.map(e => {
              const on = e.id === draft.example_id;
              const other = e.scenario === "change" ? "run" : "change";
              return (
                <div key={e.id} className="group relative">
                  <button type="button" role="radio" aria-checked={on} onClick={() => setDraft({ example_id: e.id })}
                    className={`flex w-full items-start gap-2.5 rounded-lg border p-2.5 text-left transition-colors
                      focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${e.builtin ? "pr-9" : "pr-16"}
                      ${on ? "border-primary bg-primary/5" : "border-border-main hover:border-primary/40 hover:bg-bg-subtle"}`}>
                    <ScenarioIcon name={e.icon} active={on} />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium leading-tight text-text-main line-clamp-2" title={e.name}>{e.name}</span>
                      <span className="mt-0.5 block truncate text-[11px] leading-snug text-text-muted">
                        {[e.risk_number, e.category, `${e.rows} ${plural(e.rows, "строка", "строки", "строк")}`, e.builtin ? "встроенный" : "свой"].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                  </button>
                  <span className="absolute right-1.5 top-1.5 flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                    <button type="button" title={`Перенести в ${scenarioLabel(other)}`} aria-label={`Перенести пример ${e.name} в ${scenarioLabel(other)}`}
                      onClick={() => void moveExample(e.id, other)}
                      className="rounded p-1.5 text-text-muted hover:bg-bg-subtle hover:text-text-main"><ArrowLeftRight className="h-3.5 w-3.5" /></button>
                    {!e.builtin && (
                      <button type="button" title="Удалить пример" aria-label={`Удалить пример ${e.name}`} onClick={() => void removeExample(e.id, e.name)}
                        className="rounded p-1.5 text-text-muted hover:bg-red-50 hover:text-red-500 dark:hover:bg-red-950/40"><Trash2 className="h-3.5 w-3.5" /></button>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        </section>

        <section className="rounded-xl border border-border-main bg-bg-card p-4 space-y-3" aria-labelledby="mpr-step-2">
          <div className="flex items-center gap-2">
            <h3 id="mpr-step-2" className={STEP}><span className={NUM}>2</span> Параметры цепочки</h3>
            <span className="flex-1" />
            <button type="button" className="text-xs text-text-muted hover:text-text-main"
              onClick={() => setDraft({ ...defaults(st, draft.example_id) })}>Вернуть из настроек</button>
          </div>
          <MprParamsFields draft={draft} onChange={setDraft} prefixes={st.serverPrefixes} idPrefix="mpr-form" />
        </section>

        <div className="sticky bottom-0 flex flex-wrap items-center gap-3 rounded-xl border border-border-main bg-bg-card px-4 py-3 shadow-sm">
          <ScenarioIcon name={example?.icon ?? "file"} active />
          <div className="min-w-0 flex-1 basis-[280px] text-sm">
            <p className="flex items-center gap-2 font-medium text-text-main"><ScenarioChip s={example?.scenario} />
              <span className="truncate">{example?.name ?? "Пример не выбран"}</span></p>
            <p className="text-xs text-text-muted">{problem || <>{cisCount} {plural(cisCount, "сервер", "сервера", "серверов")} → связи с {draft.ir_ci.trim()}
              {" "}→ {rows} МПР на {draft.service_ci.trim()} → связи МПР–КЭ · всего {3 + rows} {plural(3 + rows, "сообщение", "сообщения", "сообщений")}</>}</p>
          </div>
          <button type="button" className={BTN} disabled={!!problem || !!busy} onClick={() => void doPreview()}>
            {busy === "preview" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Eye className="w-4 h-4" />} Предпросмотр</button>
          <button type="button" className={BTN_PRIMARY} disabled={!!problem || !!busy} title={problem || undefined} onClick={() => void doSend()}>
            {busy === "send" ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            {busy === "send" ? "Отправляю…" : "Отправить"}</button>
        </div>
        </div>

        {run && (
          <section className="rounded-xl border border-border-main bg-bg-card p-4">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-text-main mb-3"><ScenarioChip s={run.scenario} /> Результат · {run.name || "отправка"}</h3>
            <ResultTable run={run} />
          </section>
        )}
        </div>
      </div>

      <Modal open={!!preview} onClose={() => setPreview(null)} title="Предпросмотр цепочки МПР" size="max-w-4xl">
        <div className="max-h-[75vh] overflow-y-auto scrollbar-thin pr-1">{preview && <PreviewList items={preview} />}</div>
      </Modal>
      <Modal open={uploadOpen} onClose={() => setUploadOpen(false)} title="Свои примеры МПР" size="max-w-3xl">
        <ExamplesUpload initialScenario={scenario} onDone={(r, sc) => {
          setSt({ ...st, examples: r.examples });
          setUploadOpen(false);
          pickScenario(sc, r.examples);
          notify({ kind: "success", title: `Примеры МПР ${scenarioLabel(sc)}: добавлено ${r.added}${r.skipped ? `, повторов ${r.skipped}` : ""}`, silent: onPage(PAGE) });
        }} />
      </Modal>
      <Modal open={settingsOpen} onClose={() => setSettingsOpen(false)} title="Генератор МПР — настройки" size="max-w-3xl">
        <div className="max-h-[75vh] overflow-y-auto scrollbar-thin pr-1">
          <MprGenSettings initial={st.settings} serverTemplate={st.serverTemplate} prefixes={st.serverPrefixes}
            onSaved={settings => setSt({ ...st, settings })} />
        </div>
      </Modal>
      <Modal open={historyOpen} onClose={() => setHistoryOpen(false)} title="История отправок МПР" size="max-w-4xl">
        <div className="max-h-[75vh] overflow-y-auto scrollbar-thin space-y-2 pr-1">
          {history === null ? <Loader2 className="w-5 h-5 animate-spin text-primary" /> : !history.length ? <p className="text-sm text-text-muted">Отправок ещё не было.</p> : (
            <>
              <div className="flex justify-end">
                <button type="button" className={`${BTN} text-red-500`}
                  onClick={() => { if (confirm("Очистить историю отправок? МПР в Sber911 останутся.")) void clearMprHistory().then(r => setHistory(r.history)); }}>
                  <Trash2 className="w-4 h-4" /> Очистить</button>
              </div>
              {history.map(h => {
                const ok = h.results.filter(r => !r.error).length;
                return (
                  <div key={h.id} className="rounded-xl border border-border-main p-3">
                    <button type="button" onClick={() => setOpenRun(o => (o === h.id ? null : h.id))} aria-expanded={openRun === h.id}
                      className="w-full flex items-center gap-3 text-left text-sm">
                      <ChevronRight className={`w-4 h-4 text-text-muted transition-transform ${openRun === h.id ? "rotate-90" : ""}`} />
                      <span>{new Date(h.at).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" })}</span>
                      <ScenarioChip s={h.scenario} />
                      <span className="font-medium text-text-main truncate">{h.name}</span>
                      <span className="text-text-muted truncate">· {h.service_ci} · {h.numbers.join(", ")}</span>
                      <span className="flex-1" />
                      <span className="text-green-700 dark:text-green-400">{ok}</span>
                      {ok < h.results.length && <span className="text-red-600 dark:text-red-400">· ошибок {h.results.length - ok}</span>}
                    </button>
                    {openRun === h.id && <div className="mt-3"><ResultTable run={h} /></div>}
                  </div>
                );
              })}
            </>
          )}
        </div>
      </Modal>
    </div>
  );
}
