"use client";

import { useSplitView } from "@/contexts/WorkspaceContext";
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Check, ChevronRight, Copy, History, Loader2, Pencil, Plus, Send, Settings2, Trash2 } from "lucide-react";
import Modal from "@/components/ui/Modal";
import ChatBasketDialog from "@/components/incidents/ChatBasketDialog";
import IncidentChatSettings from "@/components/incidents/IncidentChatSettings";
import ScenarioIcon from "@/components/incidents/ScenarioIcon";
import ServiceDialog from "@/components/incidents/ServiceDialog";
import { BTN, BTN_PRIMARY, INPUT } from "@/components/incidents/ui";
import { notify, onPage } from "@/lib/notifications";
import { getIncCatalog, type IncCatalog } from "@/lib/incidentGenApi";
import {
  clearChatHistory, deleteChatBasket, getChatHistory, getChatState, sendChat, sendChatBasket,
  type ChatBasket, type ChatResult, type ChatRun, type ChatState,
} from "@/lib/incidentChatApi";

const FORM_KEY = "st_incident_chat_form";   // выбранные КЭ, номер и описание — черновик одного браузера
interface Form { cis: string[]; inc: string; description: string; process: boolean }
const EMPTY_FORM: Form = { cis: [], inc: "", description: "", process: true };

const STEP = "flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-text-muted";
const NUM = "inline-flex h-5 w-5 flex-none items-center justify-center rounded-full bg-primary/10 text-[11px] font-bold text-primary";
const INC_RE = /^[A-Za-z]{2,5}\d{3,15}$/;

function plural(n: number, one: string, few: string, many: string) {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? few : many;
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className={BTN} onClick={() => {
      void navigator.clipboard.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); }, () => undefined);
    }}>{done ? <Check className="w-3.5 h-3.5 text-green-600" /> : <Copy className="w-3.5 h-3.5" />} {label}</button>
  );
}

const status = (offset?: number | null, error?: string | null) => error
  ? <span className="text-red-600 dark:text-red-400">{error}</span>
  : offset != null ? <span className="text-text-muted">offset {offset}</span> : <span className="text-text-muted">—</span>;

/** Результат: по каждой КЭ — номер чата (INC_NUM_FOR_CHAT), номер на обработку, что ушло в Kafka. */
function ResultTable({ results }: { results: ChatResult[] }) {
  const ok = results.filter(r => !r.chat_error);
  return (
    <div>
      <div className="mb-2 flex items-center gap-3 text-sm">
        <span className="text-green-700 dark:text-green-400">Чатов: {ok.length}</span>
        {results.length > ok.length && <span className="text-red-600 dark:text-red-400">Ошибок: {results.length - ok.length}</span>}
        <span className="flex-1" />
        {ok.length > 0 && <CopyButton text={ok.map(r => r.chat).join("\n")} label="Номера чатов" />}
      </div>
      <div className="max-h-[360px] overflow-auto scrollbar-thin rounded-lg border border-border-main">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-bg-subtle text-[11px] uppercase tracking-wide text-text-muted">
            <tr><th className="text-left px-3 py-2">Номер чата</th><th className="text-left px-3 py-2">КЭ</th>
              <th className="text-left px-3 py-2">На обработку</th><th className="text-left px-3 py-2">Чат</th>
              <th className="text-left px-3 py-2">Обработка</th></tr>
          </thead>
          <tbody>
            {results.map((r, i) => (
              <tr key={i} className="border-t border-border-main align-top">
                <td className="px-3 py-1.5"><span className="font-mono text-sm font-semibold text-primary">{r.chat}</span>
                  <span className="block font-mono text-[10px] text-text-muted truncate max-w-[220px]" title={`contextId: ${r.context_id}`}>{r.context_id}</span></td>
                <td className="px-3 py-1.5 text-xs"><span className="font-mono">{r.ci}</span>
                  <span className="block text-text-muted truncate max-w-[180px]" title={r.name}>{r.name}</span></td>
                <td className="px-3 py-1.5 font-mono text-xs">{r.inc || "—"}</td>
                <td className="px-3 py-1.5 text-xs">{status(r.chat_offset, r.chat_error)}</td>
                <td className="px-3 py-1.5 text-xs">{r.inc ? status(r.process_offset, r.process_error) : <span className="text-text-muted">не передавали</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/**
 * Генератор чата по инциденту (ноутбук test_agent_incident_request, шаги 0 и 1): на каждую выбранную услугу —
 * чат ассистента с номером INC_NUM_FOR_CHAT, затем, после паузы, инцидент с номером из поля — канальному агенту на
 * обработку в тот же чат (общий contextId). Номер чата выдаёт счётчик генератора, номер на обработку вводит человек.
 */
export default function IncidentChatSection() {
  const split = useSplitView();
  const [cat, setCat] = useState<IncCatalog | null>(null);
  const [st, setSt] = useState<ChatState | null>(null);
  const [form, setFormState] = useState<Form>(EMPTY_FORM);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState<string | null>(null);
  const [run, setRun] = useState<ChatRun | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<ChatRun[] | null>(null);
  const [openRun, setOpenRun] = useState<string | null>(null);
  const [svcOpen, setSvcOpen] = useState(false);
  const [basket, setBasket] = useState<{ editing: ChatBasket | null } | null>(null);

  const setForm = (p: Partial<Form>) => setFormState(prev => {
    const v = { ...prev, ...p };
    try { localStorage.setItem(FORM_KEY, JSON.stringify(v)); } catch { /* приватный режим */ }
    return v;
  });
  const reloadState = useCallback(() => getChatState().then(setSt, e => setErr((e as Error).message)), []);
  useEffect(() => {
    void reloadState();
    getIncCatalog().then(c => {
      setCat(c);
      let saved: Partial<Form> = {};
      try { saved = JSON.parse(localStorage.getItem(FORM_KEY) || "{}"); } catch { /* черновика нет */ }
      const known = new Set(c.services.map(s => s.ci));
      setFormState({ ...EMPTY_FORM, ...saved, cis: (saved.cis ?? []).filter(ci => known.has(ci)) });
    }, e => setErr((e as Error).message));
  }, [reloadState]);
  useEffect(() => { if (historyOpen) getChatHistory().then(r => setHistory(r.history), e => setErr((e as Error).message)); }, [historyOpen]);

  if (!cat || !st) return (
    <div className="flex items-center justify-center h-full">
      {err ? <p className="text-sm text-red-600">{err}</p> : <Loader2 className="w-6 h-6 animate-spin text-primary" />}
    </div>
  );

  const inc = form.inc.trim();
  const incBad = !!inc && !INC_RE.test(inc);
  const needInc = form.process && !inc;
  const canSend = form.cis.length > 0 && !needInc && !incBad && !busy && !sending;
  const toggle = (ci: string) => setForm({ cis: form.cis.includes(ci) ? form.cis.filter(x => x !== ci) : [...form.cis, ci] });

  const finish = (r: ChatRun, title: string) => {
    const ok = r.results.filter(x => !x.chat_error).length;
    notify({ kind: ok === r.results.length ? "success" : "error", title: `${title}: чатов ${ok} из ${r.results.length}`,
      text: r.results.filter(x => !x.chat_error).map(x => x.chat).join(", "), silent: onPage("/event-generators") });
    setRun(r);
    void reloadState();
  };
  const doSend = async () => {
    const what = form.process ? ` и передать агенту инцидент ${inc}` : "";
    if (!confirm(`Создать ${form.cis.length} ${plural(form.cis.length, "чат", "чата", "чатов")}${what} через топик ${st.settings.topic}?`)) return;
    setBusy(true); setErr(""); setRun(null);
    try { finish(await sendChat({ cis: form.cis, inc, description: form.description, process: form.process }), "Чаты по инциденту"); }
    catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const doBasket = async (b: ChatBasket) => {
    setSending(b.id); setErr(""); setRun(null);
    try { finish(await sendChatBasket(b.id, inc), `Корзина «${b.name}»`); }
    catch (e) {
      const m = (e as Error).message;
      notify({ kind: "error", title: `Корзина «${b.name}» не отправлена`, text: m, silent: onPage("/event-generators") });
      setErr(m);
    }
    setSending(null);
  };
  const removeBasket = async (b: ChatBasket) => {
    if (!confirm(`Удалить корзину «${b.name}»? Чаты в Sber911 останутся.`)) return;
    try { const r = await deleteChatBasket(b.id); setSt({ ...st, baskets: r.baskets }); } catch (e) { setErr((e as Error).message); }
  };

  return (
    <div className="h-full overflow-y-auto scrollbar-thin">
      <div className="p-6 space-y-4">
        <div className="flex items-center gap-2">
          <p className="text-sm text-text-muted">На каждую услугу создаётся чат ИИ-помощника, затем инцидент с вашим номером уходит канальному агенту
            на обработку в этот чат (топик <code className="font-mono">{st.settings.topic}</code>). Следующий номер чата —{" "}
            <code className="font-mono text-text-main">{st.next_chat_number}</code>.</p>
          <span className="flex-1" />
          <button type="button" className={BTN} onClick={() => setHistoryOpen(true)}><History className="w-4 h-4" /> История</button>
          <button type="button" className={BTN} onClick={() => setSettingsOpen(true)}><Settings2 className="w-4 h-4" /> Настройки</button>
        </div>
        {err && <p className="flex items-start gap-2 text-sm text-red-600 dark:text-red-400"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /> {err}</p>}

        <div className={run && !split ? "grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] items-start gap-4" : "space-y-4"}>
          <div className="space-y-4">
            <section className="rounded-xl border border-border-main bg-bg-card p-4" aria-labelledby="chat-baskets">
              <h3 id="chat-baskets" className={STEP}>Корзины
                <span className="font-normal normal-case tracking-normal">· готовые наборы услуг — клик создаёт чаты сразу; без своего номера берётся номер из поля ниже</span></h3>
              <div className="mt-3 grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-2">
                {st.baskets.map(b => {
                  const now = sending === b.id;
                  const blocked = b.process && !b.inc && (!inc || incBad);
                  return (
                    <div key={b.id} className="group relative">
                      <button type="button" onClick={() => void doBasket(b)} disabled={!!sending || busy || blocked}
                        title={blocked ? "Вставьте номер инцидента в поле ниже — у корзины своего нет" : `Создать ${b.cis.length} ${plural(b.cis.length, "чат", "чата", "чатов")}`}
                        className="flex w-full items-start gap-2.5 rounded-lg border border-border-main p-2.5 pr-14 text-left transition-colors
                          hover:border-primary/40 hover:bg-bg-subtle disabled:cursor-not-allowed disabled:opacity-60
                          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
                        {now ? <span className="inline-flex h-8 w-8 flex-none items-center justify-center rounded-lg bg-primary text-white">
                          <Loader2 className="h-4 w-4 animate-spin" /></span> : <ScenarioIcon name={b.icon} />}
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-medium leading-tight text-text-main">{b.name}</span>
                          <span className="mt-0.5 block truncate text-[11px] leading-snug text-text-muted" title={b.cis.join(", ")}>
                            {now ? "Отправляю…" : <>{b.inc || (b.process ? "номер из поля" : "только чат")} · {b.cis.join(", ")}</>}</span>
                        </span>
                      </button>
                      <span className="absolute right-1.5 top-1.5 flex gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                        <button type="button" title="Изменить" aria-label={`Изменить корзину ${b.name}`} onClick={() => setBasket({ editing: b })}
                          className="rounded p-1.5 text-text-muted hover:bg-bg-subtle hover:text-text-main"><Pencil className="h-3.5 w-3.5" /></button>
                        <button type="button" title="Удалить" aria-label={`Удалить корзину ${b.name}`} onClick={() => void removeBasket(b)}
                          className="rounded p-1.5 text-text-muted hover:bg-red-50 hover:text-red-500 dark:hover:bg-red-950/40"><Trash2 className="h-3.5 w-3.5" /></button>
                      </span>
                    </div>
                  );
                })}
                <button type="button" onClick={() => setBasket({ editing: null })} aria-label="Новая корзина"
                  className="flex items-center justify-center gap-2 rounded-lg border border-dashed border-border-main p-2.5 text-sm text-text-muted
                    transition-colors hover:border-primary/40 hover:bg-bg-subtle hover:text-primary min-h-[58px]
                    focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
                  <Plus className="h-4 w-4" /> {st.baskets.length ? "Корзина" : "Собрать первую корзину"}</button>
              </div>
            </section>

            <section className="rounded-xl border border-border-main bg-bg-card p-4 space-y-3" aria-labelledby="chat-step-1">
              <h3 id="chat-step-1" className={STEP}><span className={NUM}>1</span> Инцидент на обработку агенту</h3>
              <div className="flex flex-wrap items-end gap-4">
                <label className="block w-64"><span className="block text-xs font-medium text-text-muted mb-1">Номер инцидента</span>
                  <input value={form.inc} onChange={e => setForm({ inc: e.target.value })} disabled={!form.process}
                    placeholder="IM0284587308" aria-invalid={incBad || (form.process && needInc)}
                    className={`${INPUT} font-mono ${incBad ? "border-red-300" : ""} disabled:opacity-50`} /></label>
                <label className="flex items-center gap-2 pb-2 text-sm text-text-main">
                  <input type="checkbox" checked={form.process} onChange={e => setForm({ process: e.target.checked })} className="h-4 w-4 accent-[var(--color-primary)]" />
                  Передать агенту на обработку</label>
              </div>
              {incBad && <p className="text-xs text-red-600 dark:text-red-400">Номер — буквы и цифры, например IM0284587308 или INC0000905570</p>}
              <label className="block"><span className="block text-xs font-medium text-text-muted mb-1">Описание инцидента для агента · необязательно</span>
                <textarea rows={3} value={form.description} onChange={e => setForm({ description: e.target.value })} disabled={!form.process}
                  placeholder="Например: CI00150574.ASBS_Ошибки https запросов 4хх: [SERVICE] pvlaw-bs0000011…" className={`${INPUT} disabled:opacity-50`} /></label>
            </section>

            <section className="rounded-xl border border-border-main bg-bg-card p-4" aria-labelledby="chat-step-2">
              <div className="flex items-center gap-2">
                <h3 id="chat-step-2" className={STEP}><span className={NUM}>2</span> Услуги
                  <span className="font-normal normal-case tracking-normal">· на каждую — свой чат; список общий с генератором инцидентов</span></h3>
                <span className="flex-1" />
                <button type="button" className={BTN} onClick={() => setSvcOpen(true)}><Plus className="w-4 h-4" /> Своя КЭ</button>
              </div>
              <div className="mt-3 overflow-x-auto rounded-lg border border-border-main">
                <table className="w-full text-sm">
                  <thead className="bg-bg-subtle text-[11px] uppercase tracking-wide text-text-muted">
                    <tr>
                      <th className="w-10 px-3 py-2 text-left">
                        <input type="checkbox" aria-label="Все услуги" checked={form.cis.length === cat.services.length && cat.services.length > 0}
                          onChange={() => setForm({ cis: form.cis.length === cat.services.length ? [] : cat.services.map(s => s.ci) })}
                          className="h-4 w-4 accent-[var(--color-primary)]" /></th>
                      <th className="px-3 py-2 text-left font-semibold">КЭ</th>
                      <th className="px-3 py-2 text-left font-semibold">Услуга</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cat.services.map(s => {
                      const on = form.cis.includes(s.ci);
                      return (
                        <tr key={s.ci} className={`border-t border-border-main cursor-pointer ${on ? "bg-primary/5" : "hover:bg-bg-subtle"}`} onClick={() => toggle(s.ci)}>
                          <td className="px-3 py-1.5"><input type="checkbox" checked={on} onChange={() => toggle(s.ci)} onClick={e => e.stopPropagation()}
                            aria-label={`Чат по ${s.ci}`} className="h-4 w-4 accent-[var(--color-primary)]" /></td>
                          <td className="px-3 py-1.5 font-mono text-xs text-primary whitespace-nowrap">{s.ci}</td>
                          <td className="px-3 py-1.5"><span className={on ? "text-text-main" : "text-text-muted"}>{s.name}</span>
                            {s.custom && <span className="ml-2 rounded bg-bg-subtle px-1.5 py-0.5 text-[10px] text-text-muted">своя</span>}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            <div className="sticky bottom-0 flex flex-wrap items-center gap-3 rounded-xl border border-border-main bg-bg-card px-4 py-3 shadow-sm">
              <div className="min-w-0 flex-1 basis-[280px] text-sm">
                <p className="font-medium text-text-main">
                  {form.cis.length ? `${form.cis.length} ${plural(form.cis.length, "чат", "чата", "чатов")} · номера с ${st.next_chat_number}` : "Выберите хотя бы одну услугу"}</p>
                <p className="text-xs text-text-muted">
                  {!form.process ? "Только чат, без передачи агенту"
                    : needInc ? "Вставьте номер инцидента для обработки агентом"
                    : `Через ${st.settings.wait_sec} с после создания чатов агент получит ${inc}`}</p>
              </div>
              <button type="button" className={BTN} disabled={!form.cis.length} onClick={() => setBasket({ editing: null })}>
                <Plus className="w-4 h-4" /> В корзину</button>
              <button type="button" className={BTN_PRIMARY} disabled={!canSend} onClick={() => void doSend()}>
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                {busy ? "Отправляю…" : "Создать чаты"}</button>
            </div>
          </div>

          {run && (
            <section className="rounded-xl border border-border-main bg-bg-card p-4">
              <h3 className="text-sm font-semibold text-text-main mb-3">Результат{run.name ? ` · ${run.name}` : ""}</h3>
              <ResultTable results={run.results} />
            </section>
          )}
        </div>
      </div>

      <ServiceDialog open={svcOpen} editing={null} crits={cat.crits} onClose={() => setSvcOpen(false)}
        onSaved={(services, ci) => { setCat({ ...cat, services }); setForm({ cis: [...form.cis, ci] }); setSvcOpen(false); }} />
      {basket && (
        <ChatBasketDialog open editing={basket.editing} services={cat.services}
          draft={{ cis: form.cis, description: form.description, process: form.process }}
          onClose={() => setBasket(null)} onSaved={baskets => { setSt({ ...st, baskets }); setBasket(null); }} />
      )}
      <Modal open={settingsOpen} onClose={() => setSettingsOpen(false)} title="Генератор чата по инциденту — настройки" size="max-w-3xl">
        <div className="max-h-[75vh] overflow-y-auto scrollbar-thin pr-1">
          <IncidentChatSettings initial={{ ...st.settings }} onSaved={setSt} />
        </div>
      </Modal>
      <Modal open={historyOpen} onClose={() => setHistoryOpen(false)} title="История чатов" size="max-w-4xl">
        <div className="max-h-[75vh] overflow-y-auto scrollbar-thin space-y-2 pr-1">
          {history === null ? <Loader2 className="w-5 h-5 animate-spin text-primary" /> : !history.length ? <p className="text-sm text-text-muted">Отправок ещё не было.</p> : (
            <>
              <div className="flex justify-end">
                <button type="button" className={`${BTN} text-red-500`}
                  onClick={() => { if (confirm("Очистить историю? Чаты в Sber911 останутся.")) void clearChatHistory().then(r => setHistory(r.history)); }}>
                  <Trash2 className="w-4 h-4" /> Очистить</button>
              </div>
              {history.map(h => (
                <div key={h.id} className="rounded-xl border border-border-main p-3">
                  <button type="button" onClick={() => setOpenRun(o => (o === h.id ? null : h.id))} aria-expanded={openRun === h.id}
                    className="w-full flex items-center gap-3 text-left text-sm">
                    <ChevronRight className={`w-4 h-4 text-text-muted transition-transform ${openRun === h.id ? "rotate-90" : ""}`} />
                    <span>{new Date(h.at).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" })}</span>
                    {h.name && <span className="font-medium text-text-main truncate">{h.name}</span>}
                    <span className="font-mono text-xs text-text-muted truncate">{h.results.map(r => r.chat).join(", ")}</span>
                    <span className="flex-1" />
                    {h.inc && <span className="font-mono text-xs text-text-muted">→ {h.inc}</span>}
                  </button>
                  {openRun === h.id && <div className="mt-3"><ResultTable results={h.results} /></div>}
                </div>
              ))}
            </>
          )}
        </div>
      </Modal>
    </div>
  );
}
