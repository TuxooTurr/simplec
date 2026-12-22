"use client";

import { useSplitView } from "@/contexts/WorkspaceContext";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Check, ChevronRight, History, Loader2, MessageSquare, Plus, Send, Settings2, ShoppingBasket, Trash2, X } from "lucide-react";
import Modal from "@/components/ui/Modal";
import ChatBasketDialog from "@/components/incidents/ChatBasketDialog";
import IncidentChatSettings from "@/components/incidents/IncidentChatSettings";
import ServiceDialog from "@/components/incidents/ServiceDialog";
import { plural } from "@/components/incidents/draft";
import { Baskets, CARD, CopyButton, Segmented, SendBar, ServicePicker, TITLE } from "@/components/incidents/kit";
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

const INC_RE = /^[A-Za-z]{2,5}\d{3,15}$/;
const chatNumber = (n: number) => `IM${String(n).padStart(8, "0")}`;

/** Шаг чата: ждёт отправки, выполнен или с ошибкой. */
function Step({ state, children }: { state: "wait" | "ok" | "error"; children: ReactNode }) {
  return (
    <li className="flex items-start gap-2 text-xs">
      <span aria-hidden className={`mt-px flex h-4 w-4 flex-none items-center justify-center rounded-full
        ${state === "ok" ? "bg-green-600 text-white" : state === "error" ? "bg-red-600 text-white" : "border border-border-main"}`}>
        {state === "ok" && <Check className="h-3 w-3" strokeWidth={3} />}{state === "error" && <X className="h-3 w-3" strokeWidth={3} />}</span>
      <span className={`min-w-0 break-words ${state === "error" ? "text-red-600 dark:text-red-400" : "text-text-muted"}`}>{children}</span>
    </li>
  );
}

function ChatCard({ chat, name, ci, title, children }: { chat: string; name: string; ci: string; title?: string; children: ReactNode }) {
  return (
    <li className="flex gap-3 px-4 py-3" title={title}>
      <span aria-hidden className="flex h-8 w-8 flex-none items-center justify-center rounded-lg bg-primary/10 text-primary"><MessageSquare className="h-4 w-4" /></span>
      <div className="min-w-0 flex-1">
        <p className="flex items-baseline gap-2"><span className="min-w-0 flex-1 truncate text-sm font-medium text-text-main" title={name}>{name}</span>
          <span className="flex-none font-mono text-xs font-semibold text-primary">{chat}</span></p>
        <p className="font-mono text-xs text-text-muted">{ci}</p>
        <ul className="mt-2 space-y-1.5">{children}</ul>
      </div>
    </li>
  );
}

/** Результат по чатам: создан ли чат и передан ли инцидент агенту. */
function ChatResults({ results }: { results: ChatResult[] }) {
  return (
    <ul className="divide-y divide-border-main">
      {results.map((r, i) => (
        <ChatCard key={i} chat={r.chat} name={r.name} ci={r.ci} title={`contextId: ${r.context_id}`}>
          <Step state={r.chat_error ? "error" : "ok"}>{r.chat_error ? `Чат не создан: ${r.chat_error}`
            : <>Запрос на создание чата отправлен{r.chat_offset != null && ` · offset ${r.chat_offset}`}</>}</Step>
          {r.inc && <Step state={r.process_error ? "error" : "ok"}>{r.process_error ? `${r.inc} не передан агенту: ${r.process_error}`
            : <>Агенту отправлен <span className="font-mono">{r.inc}</span>{r.process_offset != null && ` · offset ${r.process_offset}`}</>}</Step>}
        </ChatCard>
      ))}
    </ul>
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

  /** Правка формы: справа снова показывается, что будет создано, а не прошлый результат. */
  const setForm = (p: Partial<Form>) => {
    setRun(null);
    setFormState(prev => {
      const v = { ...prev, ...p };
      try { localStorage.setItem(FORM_KEY, JSON.stringify(v)); } catch { /* приватный режим */ }
      return v;
    });
  };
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
  const n = form.cis.length;
  const chats = (k: number) => `${k} ${plural(k, "чат", "чата", "чатов")}`;
  const basketOf = (id: string) => st.baskets.find(b => b.id === id)!;
  const okRun = run ? run.results.filter(r => !r.chat_error) : [];

  const finish = (r: ChatRun, title: string) => {
    const ok = r.results.filter(x => !x.chat_error).length;
    notify({ kind: ok === r.results.length ? "success" : "error", title: `${title}: чатов ${ok} из ${r.results.length}`,
      text: r.results.filter(x => !x.chat_error).map(x => x.chat).join(", "), silent: onPage("/event-generators") });
    setRun(r);
    void reloadState();
  };
  const doSend = async () => {
    const what = form.process ? ` и передать агенту инцидент ${inc}` : "";
    if (!confirm(`Создать ${chats(n)}${what} через топик ${st.settings.topic}?`)) return;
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
      <div className="p-6 space-y-5">
        <div className="flex items-center gap-2">
          <p className="min-w-0 flex-1 text-sm text-text-muted">Создаёт в Sber911 чат ИИ-помощника по каждой выбранной услуге и передаёт в него инцидент для агента.</p>
          <button type="button" className={BTN} onClick={() => setHistoryOpen(true)}><History className="w-4 h-4" /> История</button>
          <button type="button" className={BTN} onClick={() => setSettingsOpen(true)}><Settings2 className="w-4 h-4" /> Настройки</button>
        </div>
        {err && <p role="alert" className="flex items-start gap-2 text-sm text-red-600 dark:text-red-400"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" /> {err}</p>}

        <Baskets sending={sending} disabled={busy} onAdd={() => setBasket({ editing: null })}
          onSend={id => void doBasket(basketOf(id))} onEdit={id => setBasket({ editing: basketOf(id) })} onRemove={id => void removeBasket(basketOf(id))}
          items={st.baskets.map(b => {
            const blocked = b.process && !b.inc && (!inc || incBad);
            return { id: b.id, name: b.name, icon: b.icon, blocked,
              hint: `${chats(b.cis.length)} · ${!b.process ? "без инцидента" : b.inc || (blocked ? "укажите номер инцидента ниже" : inc.toUpperCase())}`,
              title: blocked ? "У корзины нет своего номера: укажите номер инцидента в форме" : `Создать ${chats(b.cis.length)}: ${b.cis.join(", ")}` };
          })} />

        <div className={split ? "space-y-4" : "grid grid-cols-[minmax(0,1fr)_minmax(340px,400px)] items-start gap-4"}>
          <div className="space-y-4">
            <section className={`${CARD} p-4`} aria-labelledby="chat-services">
              <div className="mb-3 flex items-center gap-2">
                <h3 id="chat-services" className={`${TITLE} flex-1`}>По каким услугам <span className="font-normal text-text-muted">· на каждую свой чат</span></h3>
                {cat.services.length > 1 && <button type="button" className={BTN}
                  onClick={() => setForm({ cis: n === cat.services.length ? [] : cat.services.map(s => s.ci) })}>{n === cat.services.length ? "Снять все" : "Выбрать все"}</button>}
                <button type="button" className={BTN} onClick={() => setSvcOpen(true)}><Plus className="w-4 h-4" /> Своя КЭ</button>
              </div>
              <ServicePicker services={cat.services} value={form.cis} onChange={cis => setForm({ cis })} maxHeight="max-h-[420px]" />
            </section>

            <section className={`${CARD} p-4`} aria-labelledby="chat-inc">
              <div className="flex flex-wrap items-center gap-3">
                <h3 id="chat-inc" className={`${TITLE} flex-1`}>Что передать агенту</h3>
                <Segmented label="Что передать агенту" value={form.process ? "inc" : "chat"} onChange={v => setForm({ process: v === "inc" })}
                  options={[{ value: "inc", label: "Инцидент" }, { value: "chat", label: "Ничего, только чат" }]} />
              </div>
              {form.process && (
                <div className="mt-4 space-y-4">
                  <label className="block"><span className="mb-1 block text-sm text-text-main">Номер инцидента</span>
                    <input value={form.inc} onChange={e => setForm({ inc: e.target.value })} placeholder="IM0284587308" aria-invalid={incBad} aria-describedby="chat-inc-hint"
                      className={`${INPUT} !w-64 font-mono ${incBad ? "!border-red-400" : ""}`} />
                    <span id="chat-inc-hint" className={`mt-1 block text-xs ${incBad ? "text-red-600 dark:text-red-400" : "text-text-muted"}`}>
                      {incBad ? "Нужны буквы и цифры, например IM0284587308 или INC0000905570" : "Один номер уйдёт во все выбранные чаты"}</span></label>
                  <label className="block"><span className="mb-1 block text-sm text-text-main">Описание <span className="text-text-muted">· необязательно</span></span>
                    <textarea rows={3} value={form.description} onChange={e => setForm({ description: e.target.value })}
                      placeholder="Что случилось: этот текст прочитает агент" className={`${INPUT} resize-y leading-relaxed`} /></label>
                </div>
              )}
            </section>
          </div>

          <section className={CARD} aria-labelledby="chat-result" aria-live="polite">
            <div className="flex min-h-[52px] items-center gap-2 border-b border-border-main px-4 py-2">
              <div className="min-w-0 flex-1"><h3 id="chat-result" className={TITLE}>
                {run ? `Отправлено: ${okRun.length} из ${run.results.length}` : "Что будет создано"}</h3>
                {run?.name && <p className="truncate text-xs text-text-muted" title={run.name}>{run.name}</p>}</div>
              {okRun.length > 0 && <CopyButton text={okRun.map(r => r.chat).join("\n")} label="Номера" />}
            </div>
            <div className="max-h-[560px] overflow-y-auto scrollbar-thin">
              {run ? <ChatResults results={run.results} /> : !n ? (
                <p className="px-6 py-10 text-center text-sm text-text-muted">Выберите услуги, и здесь появятся будущие чаты</p>
              ) : (
                <ul className="divide-y divide-border-main">
                  {form.cis.map((ci, i) => (
                    <ChatCard key={ci} ci={ci} name={cat.services.find(s => s.ci === ci)?.name ?? ci} chat={chatNumber(st.settings.next_chat + i)}>
                      <Step state="wait">Создать чат ИИ-помощника</Step>
                      {form.process && <Step state="wait">Через {st.settings.wait_sec} с передать агенту {inc && !incBad
                        ? <span className="font-mono text-text-main">{inc.toUpperCase()}</span> : "инцидент (номер не указан)"}</Step>}
                    </ChatCard>
                  ))}
                </ul>
              )}
            </div>
          </section>
        </div>

        <SendBar title={n ? chats(n) + (form.process && inc && !incBad ? ` с инцидентом ${inc.toUpperCase()}` : "") : "Услуги не выбраны"}
          tone={incBad ? "error" : "muted"}
          hint={busy && form.process ? `Создаём чаты, через ${st.settings.wait_sec} с передадим инцидент агенту` : !n ? "Отметьте хотя бы одну услугу" : incBad ? "Проверьте номер инцидента" : needInc ? "Укажите номер инцидента или выберите «Ничего, только чат»" : `Уйдёт в топик ${st.settings.topic}`}>
          <button type="button" className={BTN} disabled={!n} onClick={() => setBasket({ editing: null })}><ShoppingBasket className="w-4 h-4" /> Сохранить как корзину</button>
          <button type="button" className={BTN_PRIMARY} disabled={!canSend} onClick={() => void doSend()}>
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
            {busy ? "Отправляю…" : n > 1 ? "Создать чаты" : "Создать чат"}</button>
        </SendBar>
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
                  {openRun === h.id && <div className="mt-3 -mx-3 -mb-3 border-t border-border-main"><ChatResults results={h.results} /></div>}
                </div>
              ))}
            </>
          )}
        </div>
      </Modal>
    </div>
  );
}
