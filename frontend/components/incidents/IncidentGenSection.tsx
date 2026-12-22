"use client";

import { useSplitView } from "@/contexts/WorkspaceContext";
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, ChevronRight, History, Loader2, Pencil, Plus, Send, Settings2, ShoppingBasket, Trash2, X } from "lucide-react";
import BasketDialog from "@/components/incidents/BasketDialog";
import Modal from "@/components/ui/Modal";
import Toggle from "@/components/ui/Toggle";
import IncidentGenSettings from "@/components/incidents/IncidentGenSettings";
import IncidentRow from "@/components/incidents/IncidentRow";
import ServiceDialog from "@/components/incidents/ServiceDialog";
import { ciOf, copyDraft, draftError, freshNumber, newDraft, plural, PRIORITY_LABEL, priorityOf, type Draft } from "@/components/incidents/draft";
import { Baskets, CARD, CopyButton, ICON_BTN, ICON_BTN_DANGER, PriorityDot, SendBar, ServiceName, Stepper, TITLE } from "@/components/incidents/kit";
import { BTN, BTN_PRIMARY } from "@/components/incidents/ui";
import { openForm } from "@/lib/backgroundForms";
import { notify, onPage } from "@/lib/notifications";
import {
  clearIncHistory, deleteIncBasket, deleteIncService, getIncCatalog, getIncHistory, getIncState, makeIncidents, sendIncBasket, sendIncBuilt,
  type IncAsk, type IncBasket, type IncCatalog, type IncMessage, type IncPriority, type IncResult, type IncRun, type IncService, type IncState,
} from "@/lib/incidentGenApi";

/** Результат отправки: по каждому инциденту — заголовок, номер, смещение в Kafka или ошибка, инструкция. */
function ResultTable({ results }: { results: IncResult[] }) {
  return (
    <ul className="divide-y divide-border-main">
      {results.map((r, i) => (
        <li key={i} className="flex gap-2.5 px-4 py-2.5 text-xs">
          <span aria-hidden className={`mt-0.5 flex h-4 w-4 flex-none items-center justify-center rounded-full text-white ${r.error ? "bg-red-600" : "bg-green-600"}`}>
            {r.error ? <X className="h-3 w-3" strokeWidth={3} /> : <Check className="h-3 w-3" strokeWidth={3} />}</span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm text-text-main" title={r.title}>{r.title}</p>
            <p className="font-mono text-text-muted">{r.inc} · {r.ci}{!r.error && <span className="font-sans"> · offset {r.offset}</span>}</p>
            {!r.main && <p className="text-text-muted">Инцидент на другой АС</p>}
            {r.error && <p className="break-words text-red-600 dark:text-red-400">Не отправлен: {r.error}</p>}
            {r.hasInstruction && (r.instruction_id ? <p className="text-green-700 dark:text-green-400">Инструкция записана, id {r.instruction_id}</p>
              : <p className="text-amber-700 dark:text-amber-300">Инструкция: {r.instruction_error || "не записана"}</p>)}
          </div>
        </li>
      ))}
    </ul>
  );
}

const COUNTS_KEY = "st_incident_counts";   // сколько инцидентов по КЭ и приоритетам — черновик одного браузера
const OLD_KEY = "st_incident_form";        // прежний черновик: одна строка на КЭ, без разбивки по приоритетам

/** КЭ → приоритет → сколько инцидентов. */
type Counts = Record<string, Partial<Record<IncPriority, number>>>;
const MAX_CELL = 50;

/** Собранные инциденты с правками: переживают переход между разделами (до перезагрузки страницы). */
let kept: Draft[] = [];

function savedCounts(cat: IncCatalog): Counts {
  const out: Counts = {};
  const put = (ci: string, p: IncPriority, n: number) => {
    if (n > 0 && cat.priorities.includes(p) && cat.services.some(s => s.ci === ci)) out[ci] = { ...out[ci], [p]: Math.min(MAX_CELL, Math.floor(n)) };
  };
  try {
    const now = localStorage.getItem(COUNTS_KEY);
    if (now) {
      for (const [ci, row] of Object.entries(JSON.parse(now) as Counts)) for (const p of cat.priorities) put(ci, p, Number(row?.[p]) || 0);
    } else {
      const old = JSON.parse(localStorage.getItem(OLD_KEY) || "{}") as { rows?: Record<string, { count?: number; priority?: IncPriority }> };
      for (const [ci, row] of Object.entries(old.rows ?? {})) put(ci, row.priority || "MEDIUM", Number(row.count) || 0);
    }
  } catch { /* черновика нет */ }
  return out;
}

function countOf(drafts: Draft[]): Counts {
  const out: Counts = {};
  for (const d of drafts) {
    const ci = ciOf(d.message), p = priorityOf(d.message);
    out[ci] = { ...out[ci], [p]: (out[ci]?.[p] ?? 0) + 1 };
  }
  return out;
}

/** Чего нет на стенде по КЭ: без логов или метрик агенту нечего разбирать. Когда всё есть, метка не нужна. */
function Missing({ service }: { service: IncService }) {
  const no = [service.logs === false && "логов", service.metrics === false && "метрик"].filter(Boolean);
  return no.length ? <span className="font-sans text-amber-700 dark:text-amber-300">нет {no.join(" и ")}</span> : null;
}

/**
 * Генератор инцидентов: у каждой КЭ — сколько инцидентов какого приоритета. Сколько указано, столько строк и появляется
 * ниже, у каждой своё описание; КЭ, приоритет, описание и остальные поля правятся в строке. Уходит ровно то, что на экране, —
 * сообщениями Sber ESM в Kafka; подключение и SQL инструкций — «Настройки».
 */
export default function IncidentGenSection() {
  const split = useSplitView();
  const [cat, setCat] = useState<IncCatalog | null>(null);
  const [st, setSt] = useState<IncState | null>(null);
  const [want, setWant] = useState<Counts>({});
  const [drafts, setDrafts] = useState<Draft[]>(kept);
  const [allInstr, setAllInstr] = useState(false);
  const [building, setBuilding] = useState(false);
  const inFlight = useRef(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<IncRun | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<IncRun[] | null>(null);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [svcDialog, setSvcDialog] = useState<{ editing: IncService | null } | null>(null);
  const [sending, setSending] = useState<string | null>(null);   // id корзины, которая сейчас отправляется

  const load = useCallback(() => {
    getIncState().then(setSt, e => setErr((e as Error).message));
    getIncCatalog().then(c => {
      setCat(c);
      setWant(kept.length ? countOf(kept) : savedCounts(c));
    }, e => setErr((e as Error).message));
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (historyOpen) getIncHistory().then(r => setHistory(r.history), e => setErr((e as Error).message)); }, [historyOpen]);
  useEffect(() => { kept = drafts; }, [drafts]);
  useEffect(() => {
    if (!cat) return;
    try { localStorage.setItem(COUNTS_KEY, JSON.stringify(want)); } catch { /* приватный режим */ }
  }, [want, cat]);

  // Список догоняет таблицу: лишние строки убираются с конца, недостающие собирает сервер. Один запрос за раз — быстрый ввод
  // («1», «12») не плодит лишних: после ответа разница считается заново.
  useEffect(() => {
    if (!cat || inFlight.current) return;
    const have = countOf(drafts);
    const drop = new Set<number>();
    const need: IncAsk[] = [];
    for (const ci of new Set([...Object.keys(want), ...Object.keys(have)])) {
      for (const p of new Set([...cat.priorities, ...Object.keys(have[ci] ?? {}) as IncPriority[]])) {
        const diff = (want[ci]?.[p] ?? 0) - (have[ci]?.[p] ?? 0);
        if (diff < 0) drafts.filter(d => ciOf(d.message) === ci && priorityOf(d.message) === p).slice(diff).forEach(d => drop.add(d.key));
        for (let i = 0; i < diff; i++) need.push({ ci, priority: p });
      }
    }
    if (drop.size) { setDrafts(prev => prev.filter(d => !drop.has(d.key))); return; }
    if (!need.length) return;
    const used: Record<string, string[]> = {};
    for (const d of drafts) if (d.event) (used[ciOf(d.message)] ??= []).push(d.event);
    inFlight.current = true; setBuilding(true);
    makeIncidents(need, used).then(
      r => { inFlight.current = false; setErr(""); setDrafts(prev => [...prev, ...r.items.map(b => newDraft(b, allInstr))]); },
      e => { inFlight.current = false; setErr((e as Error).message); setWant(countOf(drafts)); },
    ).finally(() => setBuilding(false));
  }, [want, drafts, cat, allInstr]);

  if (!cat || !st) return (
    <div className="flex items-center justify-center h-full">
      {err ? <p className="text-sm text-red-600">{err}</p> : <Loader2 className="w-6 h-6 animate-spin text-primary" />}
    </div>
  );

  const rowTotal = (ci: string) => cat.priorities.reduce((n, p) => n + (want[ci]?.[p] ?? 0), 0);
  const total = Object.keys(want).reduce((n, ci) => n + rowTotal(ci), 0);
  const setCount = (ci: string, p: IncPriority, value: string) => {
    const others = total - (want[ci]?.[p] ?? 0);
    const n = Math.max(0, Math.min(MAX_CELL, cat.maxTotal - others, Math.floor(Number(value) || 0)));
    setWant(prev => ({ ...prev, [ci]: { ...prev[ci], [p]: n } }));
  };
  /** Правка строк списка: таблица сверху пересчитывается по ним. */
  const editDrafts = (next: Draft[]) => { setDrafts(next); setWant(countOf(next)); };

  const invalid = drafts.filter(d => draftError(d)).length;
  const cis = new Set(drafts.map(d => ciOf(d.message)));
  const wantInstr = drafts.some(d => d.withInstruction && d.instruction.trim());

  const doSend = async () => {
    if (!confirm(`Зарегистрировать в Sber911 ${drafts.length} ${plural(drafts.length, "инцидент", "инцидента", "инцидентов")} через топик ${st.settings.topic}?`)) return;
    setBusy(true); setErr(""); setRun(null);
    try {
      const r = await sendIncBuilt(drafts.map(d => ({ ci: ciOf(d.message), message: d.message, instruction: d.withInstruction ? d.instruction : "", shift_time: !d.datesEdited })));
      setRun(r);
      const ok = r.results.filter(x => !x.error).length;
      notify({ kind: ok === r.results.length ? "success" : "error", title: `Инциденты: отправлено ${ok} из ${r.results.length}`, text: `Топик ${r.topic}`,
        links: [{ label: "Генераторы событий", href: "/event-generators" }], silent: onPage("/event-generators") });
      setDrafts(prev => prev.map(d => ({ ...d, message: freshNumber(d.message) })));   // следующая отправка — новые инциденты
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const baskets: IncBasket[] = st.baskets ?? [];
  const setBaskets = (b: IncBasket[]) => setSt(prev => (prev ? { ...prev, baskets: b } : prev));
  const editBasket = (editing: IncBasket | null, initial?: IncMessage[]) => openForm(control => (
    <BasketDialog control={control} editing={editing} initial={initial} cat={cat} onSaved={setBaskets} />
  ));
  /** Клик по корзине — сразу отправка её инцидентов (без предпросмотра), результат — уведомлением и таблицей. */
  const sendBasket = async (b: IncBasket) => {
    setSending(b.id); setErr(""); setRun(null);
    try {
      const r = await sendIncBasket(b.id);
      const ok = r.results.filter(x => !x.error).length;
      notify({ kind: ok === r.results.length ? "success" : "error", title: `Корзина «${b.name}»: отправлено ${ok} из ${r.results.length}`,
        text: `Топик ${r.topic}`, links: [{ label: "Генераторы событий", href: "/event-generators" }] });
      setRun(r);
    } catch (e) {
      const m = (e as Error).message;
      notify({ kind: "error", title: `Корзина «${b.name}» не отправлена`, text: m, silent: onPage("/event-generators") });
      setErr(m);
    }
    setSending(null);
  };
  const removeBasket = async (b: IncBasket) => {
    if (!confirm(`Удалить корзину «${b.name}»? Инциденты в Sber911 останутся.`)) return;
    try { setBaskets((await deleteIncBasket(b.id)).baskets); } catch (e) { setErr((e as Error).message); }
  };

  const removeService = async (s: IncService) => {
    if (!confirm(`Удалить КЭ ${s.ci}${s.name !== s.ci ? ` «${s.name}»` : ""} из списка? Инциденты в Sber911 останутся.`)) return;
    try {
      const r = await deleteIncService(s.ci);
      setCat({ ...cat, services: r.services });
      setWant(prev => { const next = { ...prev }; delete next[s.ci]; return next; });
    } catch (e) { setErr((e as Error).message); }
  };

  const inc = (n: number) => `${n} ${plural(n, "инцидент", "инцидента", "инцидентов")}`;
  const basketOf = (id: string) => baskets.find(b => b.id === id)!;
  const okRun = run ? run.results.filter(r => !r.error) : [];

  return (
    <div className="h-full overflow-y-auto scrollbar-thin">
      <div className="p-6 space-y-5">
        <div className="flex items-center gap-2">
          <p className="min-w-0 flex-1 text-sm text-text-muted">Регистрирует в Sber911 настоящие инциденты: укажите, сколько и какого приоритета нужно на каждую услугу.</p>
          <button type="button" className={BTN} onClick={() => setHistoryOpen(true)}><History className="w-4 h-4" /> История</button>
          <button type="button" className={BTN} onClick={() => setSettingsOpen(true)}><Settings2 className="w-4 h-4" /> Настройки</button>
        </div>
        {err && <p role="alert" className="flex items-start gap-2 text-sm text-red-600 dark:text-red-400"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /> {err}</p>}

        <Baskets sending={sending} disabled={busy} onAdd={() => editBasket(null)}
          onSend={id => void sendBasket(basketOf(id))} onEdit={id => editBasket(basketOf(id))} onRemove={id => void removeBasket(basketOf(id))}
          items={baskets.map(b => {
            const codes = [...new Set(b.messages.map(ciOf))].filter(Boolean);
            return { id: b.id, name: b.name, icon: b.icon, hint: `${inc(b.messages.length)} · ${codes.length} ${plural(codes.length, "услуга", "услуги", "услуг")}`,
              title: `Отправить ${inc(b.messages.length)}: ${codes.join(", ")}` };
          })} />

        {/* Зона одна — результат отправки сбоку, зон две — под формой */}
        <div className={run && !split ? "grid grid-cols-[minmax(0,1fr)_340px] items-start gap-4" : "space-y-4"}>
          <div className="space-y-4">
            <section className={CARD} aria-labelledby="inc-counts">
              <div className="flex items-center gap-2 px-4 py-3">
                <h3 id="inc-counts" className={`${TITLE} flex-1`}>Сколько инцидентов</h3>
                {total > 0 && <button type="button" className={BTN} onClick={() => { if (confirm("Убрать все инциденты из списка?")) editDrafts([]); }}>Очистить</button>}
                <button type="button" className={BTN} onClick={() => setSvcDialog({ editing: null })}><Plus className="w-4 h-4" /> Своя КЭ</button>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[680px] table-fixed text-sm">
                  <thead className="text-xs text-text-muted">
                    <tr className="border-y border-border-main bg-bg-subtle">
                      <th className="px-4 py-2 text-left font-medium">Услуга</th>
                      {cat.priorities.map(p => <th key={p} className="w-[112px] px-1 py-2 font-medium">
                        <span className="flex items-center justify-center gap-1.5"><PriorityDot priority={p} />{PRIORITY_LABEL[p]}</span></th>)}
                      <th className="w-[76px] px-2 py-2" aria-label="Действия" />
                    </tr>
                  </thead>
                  <tbody>
                    {cat.services.map(s => (
                      <tr key={s.ci} className="border-b border-border-main last:border-0">
                        <td className="px-4 py-2"><ServiceName service={s}><Missing service={s} /></ServiceName></td>
                        {cat.priorities.map(p => {
                          const v = want[s.ci]?.[p] ?? 0;
                          return <td key={p} className="px-1 py-2 text-center"><Stepper value={v} max={Math.min(MAX_CELL, v + cat.maxTotal - total)}
                            label={`${s.name}, приоритет ${PRIORITY_LABEL[p].toLowerCase()}`} onChange={n => setCount(s.ci, p, String(n))} /></td>;
                        })}
                        <td className="px-2 py-2">
                          {s.custom && (
                            <span className="flex justify-end">
                              <button type="button" title="Изменить" aria-label={`Изменить КЭ ${s.ci}`} onClick={() => setSvcDialog({ editing: s })} className={ICON_BTN}><Pencil className="h-3.5 w-3.5" /></button>
                              <button type="button" title="Удалить" aria-label={`Удалить КЭ ${s.ci}`} onClick={() => void removeService(s)} className={ICON_BTN_DANGER}><Trash2 className="h-3.5 w-3.5" /></button>
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className={CARD} aria-labelledby="inc-list">
              <div className="flex min-h-[52px] items-center gap-3 border-b border-border-main px-4 py-2">
                <h3 id="inc-list" className={TITLE}>Что будет отправлено</h3>
                {building && <Loader2 className="h-4 w-4 animate-spin text-primary" aria-label="Собираю" />}
                <span className="flex-1" />
                {drafts.length > 0 && <Toggle label="Все с инструкцией" value={drafts.every(d => d.withInstruction)}
                  onChange={on => { setAllInstr(on); setDrafts(prev => prev.map(d => ({ ...d, withInstruction: on }))); }} />}
              </div>
              {!drafts.length && !building && (
                <p className="px-6 py-10 text-center text-sm text-text-muted">Прибавьте инциденты в таблице выше, и они появятся здесь, каждый со своим описанием</p>
              )}
              <div className="divide-y divide-border-main">
                {drafts.map((d, i) => (
                  <IncidentRow key={d.key} index={i} draft={d} cat={cat} instructions
                    onChange={next => {
                      // функцией: ответ сервера на смену описания приходит позже, список за это время мог измениться
                      const was = d.message, now = next.message;
                      setDrafts(prev => prev.map(x => (x.key === d.key ? next : x)));
                      if (ciOf(was) !== ciOf(now) || priorityOf(was) !== priorityOf(now)) setWant(prev => {
                        const a = ciOf(was), pa = priorityOf(was), b = ciOf(now), pb = priorityOf(now);
                        const out = { ...prev, [a]: { ...prev[a], [pa]: Math.max(0, (prev[a]?.[pa] ?? 0) - 1) } };
                        return { ...out, [b]: { ...out[b], [pb]: (out[b]?.[pb] ?? 0) + 1 } };
                      });
                    }}
                    onCopy={() => { if (drafts.length < cat.maxTotal) editDrafts([...drafts.slice(0, i + 1), copyDraft(d), ...drafts.slice(i + 1)]); }}
                    onRemove={() => editDrafts(drafts.filter(x => x.key !== d.key))} />
                ))}
              </div>
            </section>
          </div>

          {run && (
            <section className={CARD} aria-labelledby="inc-result" aria-live="polite">
              <div className="flex min-h-[52px] items-center gap-2 border-b border-border-main px-4 py-2">
                <div className="min-w-0 flex-1"><h3 id="inc-result" className={TITLE}>Отправлено: {okRun.length} из {run.results.length}</h3>
                  {run.preset && <p className="truncate text-xs text-text-muted" title={run.preset}>{run.preset}</p>}</div>
                {okRun.length > 0 && <CopyButton text={okRun.map(r => r.inc).join("\n")} label="Номера" />}
                <button type="button" title="Закрыть" aria-label="Закрыть результат" onClick={() => setRun(null)} className={ICON_BTN}><X className="h-4 w-4" /></button>
              </div>
              <div className="max-h-[560px] overflow-y-auto scrollbar-thin"><ResultTable results={run.results} /></div>
            </section>
          )}
        </div>

        <SendBar title={drafts.length ? `${inc(drafts.length)} на ${cis.size} ${plural(cis.size, "услугу", "услуги", "услуг")}` : "Инциденты не выбраны"}
          tone={invalid ? "error" : wantInstr && st.instructionsBlocked ? "warn" : "muted"}
          hint={invalid ? `Заполните отмеченные инциденты: ${invalid}`
            : wantInstr && st.instructionsBlocked ? `Инструкции не запишутся: ${st.instructionsBlocked}. Это задаётся в «Настройках»`
            : drafts.length ? `Уйдут в топик ${st.settings.topic}` : "Укажите количество хотя бы у одной услуги"}>
          <button type="button" className={BTN} disabled={!drafts.length || building} onClick={() => editBasket(null, drafts.map(d => d.message))}>
            <ShoppingBasket className="w-4 h-4" /> Сохранить как корзину</button>
          <button type="button" className={BTN_PRIMARY} disabled={!drafts.length || !!invalid || busy || building} onClick={() => void doSend()}>
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            {busy ? "Отправляю…" : "Отправить"}</button>
        </SendBar>
      </div>

      <ServiceDialog open={!!svcDialog} editing={svcDialog?.editing ?? null} crits={cat.crits} onClose={() => setSvcDialog(null)}
        onSaved={(services, ci) => {
          const was = svcDialog?.editing?.ci;
          setCat({ ...cat, services });
          // Изменили КЭ — её инциденты собираются заново (в описании другие хосты и название).
          if (was) setDrafts(prev => prev.filter(d => ciOf(d.message) !== was));
          setWant(prev => {
            const next = { ...prev };
            const row = was ? next[was] : undefined;
            if (was) delete next[was];
            next[ci] = row ?? { MEDIUM: 1 };
            return next;
          });
          setSvcDialog(null);
        }} />
      <Modal open={settingsOpen} onClose={() => setSettingsOpen(false)} title="Генератор инцидентов — настройки" size="max-w-3xl">
        <div className="max-h-[75vh] overflow-y-auto scrollbar-thin pr-1">
          <IncidentGenSettings initial={st.settings} onSaved={(settings, instructionsBlocked) => setSt({ ...st, settings, instructionsBlocked })} />
        </div>
      </Modal>
      <Modal open={historyOpen} onClose={() => setHistoryOpen(false)} title="История отправок" size="max-w-4xl">
        <div className="max-h-[75vh] overflow-y-auto scrollbar-thin space-y-2 pr-1">
          {history === null ? <Loader2 className="w-5 h-5 animate-spin text-primary" /> : !history.length ? <p className="text-sm text-text-muted">Отправок ещё не было.</p> : (
            <>
              <div className="flex justify-end">
                <button type="button" className={`${BTN} text-red-500`}
                  onClick={() => { if (confirm("Очистить историю отправок? Инциденты в Sber911 останутся.")) void clearIncHistory().then(r => setHistory(r.history)); }}>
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
                      {h.preset && <span className="font-medium text-text-main truncate">{h.preset}</span>}
                      <span className="text-text-muted truncate">· {h.cis.join(", ")}</span>
                      <span className="flex-1" />
                      <span className="text-green-700 dark:text-green-400">{ok}</span>
                      {ok < h.results.length && <span className="text-red-600 dark:text-red-400">· ошибок {h.results.length - ok}</span>}
                    </button>
                    {openRun === h.id && <div className="mt-3 -mx-3 -mb-3 border-t border-border-main"><ResultTable results={h.results} /></div>}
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
