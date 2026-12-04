"use client";

/**
 * «Просмотр Kafka» → режим «Агент»: трассировка параметра по нескольким топикам в виде переписки.
 *
 * Слева — шаблоны и набор топиков с правилами агента, справа — чат: запрос справа, найденные
 * сообщения слева облачками с подписью топика (у каждого топика свой цвет), между ними — шаги агента
 * («нашёл contextId … — ищу дальше»). Поиск — фоновая задача бэкенда (agents/kafka_trace.py).
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownToLine, Bot, Check, CheckCheck, ChevronDown, ChevronRight, Copy, CornerDownRight, Link2, Loader2, Pencil, Plus,
  Save, Search, Send, Sparkles, Square, Trash2, TriangleAlert, X,
} from "lucide-react";
import { Toggle } from "@/components/ui";
import { useWorkspace } from "@/contexts/WorkspaceContext";
import {
  createKafkaTraceTemplate, deleteKafkaTraceTemplate, listKafkaTraceTemplates, updateKafkaTraceTemplate,
  DEFAULT_LINK_KEYS, TRACE_DEPTH_MAX, TRACE_DEPTH_MIN, TRACE_HOPS_MAX,
  type KafkaConnection, type KafkaTraceItem, type KafkaTraceStep, type KafkaTraceTemplate,
} from "@/lib/kafkaApi";
import { cancelTrace, clearTraceChat, moreTrace, startTrace, useTraceChat, type TraceExchange } from "@/lib/kafkaTrace";

const INPUT = "w-full rounded-lg border border-border-main bg-[var(--color-input-bg)] px-2.5 py-1.5 text-xs text-text-main " +
  "placeholder:text-text-muted/60 focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary/40";

/* Оттенки топиков по порядку выбора: соседние заметно различаются */
const HUES = [212, 152, 32, 278, 350, 188, 88, 248, 12, 318, 120, 58];
function topicHue(topics: string[], topic: string): number {
  const i = topics.indexOf(topic);
  if (i >= 0) return HUES[i % HUES.length];
  let h = 0;
  for (const ch of topic) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}
const hueStyle = (h: number) => ({ ["--kt-h" as string]: String(h) }) as React.CSSProperties;

const SESSION_KEY = "st_kafka_agent";
interface AgentSettings {
  topics: string[]; depth: number; maxHops: number; linkKeys: string; useLlm: boolean; skill: string; templateId: string;
}
const DEFAULTS: AgentSettings = { topics: [], depth: 500, maxHops: 4, linkKeys: "", useLlm: true, skill: "", templateId: "" };
function readSettings(): AgentSettings {
  if (typeof window === "undefined") return DEFAULTS;
  try { return { ...DEFAULTS, ...JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "{}") }; }
  catch { return DEFAULTS; }
}
const splitKeys = (s: string) => s.split(/[,\s;]+/).map((k) => k.trim()).filter(Boolean);

function fmtTime(ts: number): string {
  if (!ts) return "—";
  const d = new Date(ts);
  return d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) +
    "." + String(d.getMilliseconds()).padStart(3, "0") + " " + d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
}

function pretty(value: string): string {
  try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return value; }
}

/** Подсветка искомого значения в тексте облачка. */
function Highlight({ text, terms }: { text: string; terms: string[] }) {
  const parts = useMemo(() => {
    const ts = terms.filter((t) => t.length >= 3);
    if (!ts.length) return [text];
    const esc = ts.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    return text.split(new RegExp(`(${esc})`, "gi"));
  }, [text, terms]);
  const lower = terms.map((t) => t.toLowerCase());
  return <>{parts.map((p, i) => lower.includes(p.toLowerCase())
    ? <mark key={i} className="rounded bg-amber-200/80 px-0.5 text-inherit dark:bg-amber-500/30">{p}</mark>
    : <Fragment key={i}>{p}</Fragment>)}</>;
}

/* ── Облачко найденного сообщения ─────────────────────────────── */
function MessageBubble({ item, hue, terms }: { item: KafkaTraceItem; hue: number; terms: string[] }) {
  const [open, setOpen] = useState(false);
  const [meta, setMeta] = useState(false);
  const [copied, setCopied] = useState(false);
  const text = useMemo(() => pretty(item.value), [item.value]);
  const long = text.split("\n").length > 12 || text.length > 900;

  const copy = async () => {
    await navigator.clipboard.writeText(item.value);
    setCopied(true); setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="flex max-w-[78%] flex-col items-start" style={hueStyle(hue)}>
      <div className="mb-0.5 flex flex-wrap items-center gap-1.5 pl-1 text-[11px]">
        <span className="kt-dot h-2 w-2 shrink-0 rounded-full" />
        <span className="kt-label font-semibold">{item.topic}</span>
        <span className="tabular-nums text-text-muted">{fmtTime(item.timestamp)}</span>
        {item.hop > 0 && (
          <span className="flex items-center gap-0.5 text-text-muted" title="Найдено по ключу связи, а не по исходному параметру">
            <Link2 className="h-3 w-3" />{item.via_field} = <span className="font-mono">{item.via.length > 14 ? `${item.via.slice(0, 13)}…` : item.via}</span>
          </span>
        )}
      </div>
      <div className="kt-bubble w-full rounded-2xl rounded-tl-sm border px-3 py-2">
        <pre className={`whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-text-main ${long && !open ? "max-h-56 overflow-hidden" : ""}`}>
          <Highlight text={text} terms={terms} />
        </pre>
        {meta && (
          <div className="mt-2 grid grid-cols-[auto,1fr] gap-x-3 gap-y-0.5 border-t border-border-main/60 pt-2 text-[11px] text-text-muted">
            <span>Ключ</span><span className="break-all font-mono text-text-main">{item.key ?? "—"}</span>
            <span>Партиция / offset</span><span className="font-mono text-text-main">{item.partition} / {item.offset}</span>
            {item.headers.map(([k, v], i) => (
              <Fragment key={`${k}-${i}`}><span className="font-mono">{k}</span><span className="break-all font-mono text-text-main">{v ?? "—"}</span></Fragment>
            ))}
          </div>
        )}
        <div className="mt-1 flex items-center gap-1 text-[11px]">
          {long && (
            <button type="button" onClick={() => setOpen((o) => !o)} className="rounded px-1.5 py-0.5 text-text-muted hover:bg-bg-subtle hover:text-text-main">
              {open ? "Свернуть" : "Развернуть"}
            </button>
          )}
          <button type="button" onClick={() => setMeta((m) => !m)} className="rounded px-1.5 py-0.5 text-text-muted hover:bg-bg-subtle hover:text-text-main">
            {meta ? "Скрыть заголовки" : "Ключ и заголовки"}
          </button>
          <button type="button" onClick={copy} title="Копировать value" aria-label="Копировать value"
            className="ml-auto rounded p-1 text-text-muted hover:bg-bg-subtle hover:text-text-main">
            {copied ? <CheckCheck className="h-3.5 w-3.5 tone-success-text" /> : <Copy className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── Связь сообщения с предыдущим: запрос ушёл в …-in, ответ пришёл в …-out ── */
/** Роль топика по имени: …-in / request — запрос, …-out / response — ответ; иначе — просто топик. */
function topicRole(topic: string): string {
  if (/(^|[-_.])(in|input|req|request|requests)$/i.test(topic)) return "запрос";
  if (/(^|[-_.])(out|output|resp|response|responses|reply)$/i.test(topic)) return "ответ";
  return "";
}
const roleLabel = (topic: string) => (topicRole(topic) ? `${topicRole(topic)} ${topic}` : topic);

function fmtDelta(ms: number): string {
  if (ms < 1000) return `+${Math.max(0, ms)} мс`;
  if (ms < 60_000) return `+${(ms / 1000).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} с`;
  return `+${Math.round(ms / 60_000)} мин`;
}

function LinkLine({ item, parent }: { item: KafkaTraceItem; parent: KafkaTraceItem | undefined }) {
  if (!parent) return null;
  const v = item.link_value ?? "";
  return (
    <div className="-mb-1.5 flex max-w-[78%] items-center gap-1 pl-2 text-[11px] text-text-muted">
      <CornerDownRight className="h-3 w-3 shrink-0" />
      <span><span className="text-text-main">{roleLabel(parent.topic)}</span> → <span className="text-text-main">{roleLabel(item.topic)}</span></span>
      {v && <span className="truncate" title={`${item.link_field} = ${v}`}>· {item.link_field} = <span className="font-mono">{v.length > 18 ? `${v.slice(0, 17)}…` : v}</span></span>}
      {item.timestamp > 0 && parent.timestamp > 0 && <span className="shrink-0 tabular-nums">· {fmtDelta(item.timestamp - parent.timestamp)}</span>}
    </div>
  );
}

/** Поиск по любому значению сообщения: тело, ключ, заголовки, топик. */
function itemMatches(it: KafkaTraceItem, q: string): boolean {
  if (!q) return true;
  const n = q.toLowerCase();
  return it.value.toLowerCase().includes(n) || String(it.key ?? "").toLowerCase().includes(n) || it.topic.toLowerCase().includes(n) ||
    it.headers.some(([k, v]) => `${k} ${v ?? ""}`.toLowerCase().includes(n));
}

/* ── Шаги агента ──────────────────────────────────────────────── */
function StepIcon({ kind }: { kind: KafkaTraceStep["kind"] }) {
  if (kind === "link") return <Link2 className="h-3 w-3 shrink-0 text-primary" />;
  if (kind === "agent") return <Sparkles className="h-3 w-3 shrink-0 text-primary" />;
  if (kind === "warn") return <TriangleAlert className="h-3 w-3 shrink-0 tone-warning-text" />;
  if (kind === "empty") return <X className="h-3 w-3 shrink-0 text-text-muted" />;
  if (kind === "found") return <Check className="h-3 w-3 shrink-0 tone-success-text" />;
  return <Search className="h-3 w-3 shrink-0 text-text-muted" />;
}

function AgentSteps({ steps, running }: { steps: KafkaTraceStep[]; running: boolean }) {
  const [open, setOpen] = useState(false);
  const shown = running || open;
  const links = steps.filter((s) => s.kind === "link").length;
  return (
    <div className="max-w-[78%] text-[11px] text-text-muted">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex items-center gap-1 hover:text-text-main">
        {shown ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        <Bot className="h-3 w-3" /> Ход поиска · шагов {steps.length}{links ? ` · связей ${links}` : ""}
      </button>
      {shown && (
        <ul className="mt-1 space-y-0.5 border-l border-border-main pl-3">
          {steps.map((s, i) => (
            <li key={i} className={`flex items-start gap-1.5 ${s.kind === "agent" ? "text-text-main" : ""}`}>
              <span className="mt-0.5"><StepIcon kind={s.kind} /></span><span className="break-words">{s.text}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ── Один обмен: запрос → ответы ──────────────────────────────── */
function Exchange({ ex, onCancel, onMore }: { ex: TraceExchange; onCancel: () => void; onMore: () => void }) {
  const v = ex.view;
  const running = !ex.error && (!v || v.status === "running");
  const [search, setSearch] = useState("");
  const [order, setOrder] = useState<"time" | "topic">("time");
  const q = search.trim();
  const terms = useMemo(() => {
    const s = new Set<string>([ex.query]);
    for (const it of v?.items ?? []) s.add(it.via);
    if (q) s.add(q);
    return [...s];
  }, [ex.query, v?.items, q]);
  const all = useMemo(() => v?.items ?? [], [v?.items]);
  const byId = useMemo(() => new Map(all.map((it) => [it.id, it])), [all]);
  // Сверху вниз от самого раннего (так отдаёт бэкенд); «по топику» — по имени топика, внутри — по времени
  const shown = useMemo(() => {
    const list = all.filter((it) => itemMatches(it, q));
    return order === "topic"
      ? [...list].sort((a, b) => a.topic.localeCompare(b.topic) || (a.timestamp - b.timestamp))
      : list;
  }, [all, q, order]);
  const canMore = !!v && !running && v.status !== "error" && !!ex.jobId;

  return (
    <div className="space-y-3">
      {/* Запрос — справа */}
      <div className="flex flex-col items-end">
        <div className="max-w-[70%] rounded-2xl rounded-tr-sm bg-primary px-3.5 py-2 text-sm text-white shadow-sm">
          <span className="break-all font-mono">{ex.query}</span>
        </div>
        <span className="mt-0.5 pr-1 text-[10px] text-text-muted">
          {ex.templateName ? `${ex.templateName} · ` : ""}{ex.topics.length} топик(ов) · {new Date(ex.at).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}
        </span>
      </div>

      {/* Прогресс чтения топиков */}
      {running && (
        <div className="flex max-w-[78%] flex-wrap items-center gap-1.5 text-[11px]">
          <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
          {(v?.topics ?? ex.topics.map((topic) => ({ topic, status: "pending" as const, scanned: 0, matched: 0, error: "" }))).map((t) => (
            <span key={t.topic} style={hueStyle(topicHue(ex.topics, t.topic))}
              className={`kt-bubble flex items-center gap-1 rounded-full border px-2 py-0.5 ${t.status === "error" ? "tone-danger" : ""}`}>
              <span className="kt-dot h-1.5 w-1.5 rounded-full" />{t.topic}
              <span className="text-text-muted">
                {t.status === "pending" ? "в очереди" : t.status === "reading" ? "читаю…" : t.status === "error" ? "ошибка" : `${t.scanned}`}
              </span>
            </span>
          ))}
          <button type="button" onClick={onCancel}
            className="flex items-center gap-1 rounded-full border border-border-main px-2 py-0.5 text-text-muted hover:text-text-main">
            <Square className="h-3 w-3" /> Остановить
          </button>
        </div>
      )}

      {v && v.steps.length > 0 && <AgentSteps steps={v.steps} running={running} />}

      {/* Поиск, порядок, «Дочитать» */}
      {v && (all.length > 0 || canMore) && (
        <div className="flex max-w-[78%] flex-wrap items-center gap-1.5 text-[11px]">
          {all.length > 0 && <>
            <div className="relative w-56">
              <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Поиск по любому значению…"
                aria-label="Поиск по сообщениям" className={`${INPUT} pl-7`} />
            </div>
            <div role="radiogroup" aria-label="Порядок сообщений" className="flex overflow-hidden rounded-lg border border-border-main">
              {(["time", "topic"] as const).map((o) => (
                <button key={o} type="button" role="radio" aria-checked={order === o} onClick={() => setOrder(o)}
                  className={`px-2 py-1 ${order === o ? "bg-[var(--color-active-bg)] font-medium text-primary" : "text-text-muted hover:bg-bg-subtle"}`}>
                  {o === "time" ? "По времени" : "По топику"}</button>
              ))}
            </div>
            <span className="text-text-muted">{q ? `найдено ${shown.length} из ${all.length}` : `${all.length} сообщ.`}</span>
          </>}
          {(canMore || (running && (v.more_rounds ?? 0) > 0)) && (
            <button type="button" onClick={onMore} disabled={running}
              title="Прочитать новые сообщения после выгрузки и следующую порцию более старых — и пройти цепочку заново"
              className="ml-auto flex items-center gap-1 rounded-lg border border-border-main px-2 py-1 text-text-main hover:border-primary/40 hover:text-primary disabled:opacity-50">
              {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowDownToLine className="h-3.5 w-3.5" />} Дочитать
              {v.scanned ? <span className="text-text-muted">· прочитано {v.scanned}</span> : null}
            </button>
          )}
        </div>
      )}

      {shown.map((it, i) => (
        <Fragment key={it.id}>
          {order === "topic" && (i === 0 || shown[i - 1].topic !== it.topic) && (
            <div className="flex items-center gap-1.5 pt-1 text-[11px] font-semibold" style={hueStyle(topicHue(ex.topics, it.topic))}>
              <span className="kt-dot h-2 w-2 rounded-full" /><span className="kt-label">{it.topic}</span>
              <span className="font-normal text-text-muted">· {shown.filter((x) => x.topic === it.topic).length}</span>
            </div>
          )}
          {order === "time" && it.parent && <LinkLine item={it} parent={byId.get(it.parent)} />}
          <MessageBubble item={it} hue={topicHue(ex.topics, it.topic)} terms={terms} />
        </Fragment>
      ))}
      {q && shown.length === 0 && <p className="max-w-[78%] text-xs text-text-muted">По «{q}» среди найденных сообщений ничего нет.</p>}

      {/* Итог агента */}
      {v && !running && (
        <div className="max-w-[78%] rounded-2xl rounded-tl-sm border border-border-main bg-bg-card px-3 py-2 text-xs text-text-main">
          <div className="mb-1 flex items-center gap-1 text-[11px] font-semibold text-text-muted">
            <Bot className="h-3.5 w-3.5" /> Агент
            {v.status === "cancelled" && <span className="tone-warning rounded border px-1 py-px text-[10px] font-medium">остановлено</span>}
            {v.truncated && <span className="tone-warning rounded border px-1 py-px text-[10px] font-medium">неполная выборка</span>}
          </div>
          <p>{v.status === "error" ? `Ошибка: ${v.error}` : v.summary}</p>
          {v.ai_summary && (
            <p className="mt-1.5 flex gap-1.5 border-t border-border-main/60 pt-1.5">
              <Sparkles className="mt-0.5 h-3 w-3 shrink-0 text-primary" /><span className="whitespace-pre-wrap">{v.ai_summary}</span>
            </p>
          )}
          {v.topics.some((t) => t.status === "error") && (
            <ul className="mt-1.5 space-y-0.5 text-[11px] tone-danger-text">
              {v.topics.filter((t) => t.status === "error").map((t) => <li key={t.topic}>{t.topic}: {t.error}</li>)}
            </ul>
          )}
        </div>
      )}
      {ex.error && <div className="tone-danger max-w-[78%] rounded-xl border px-3 py-2 text-xs">{ex.error}</div>}
    </div>
  );
}

/* ── Основной вид ─────────────────────────────────────────────── */
export default function KafkaAgentView({
  connId, connections, onConnection, topics, topicsLoading,
}: {
  connId: string;
  connections: KafkaConnection[];
  onConnection: (id: string) => void;
  topics: string[];
  topicsLoading: boolean;
}) {
  const { provider } = useWorkspace();
  const chat = useTraceChat();
  const [s, setS] = useState<AgentSettings>(readSettings);
  const set = (upd: Partial<AgentSettings>) => setS((p) => ({ ...p, ...upd }));
  useEffect(() => { try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(s)); } catch { /* ignore */ } }, [s]);

  const [templates, setTemplates] = useState<KafkaTraceTemplate[]>([]);
  const [tplErr, setTplErr] = useState("");
  const [saveName, setSaveName] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [topicFilter, setTopicFilter] = useState("");
  const [rulesOpen, setRulesOpen] = useState(false);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const reloadTemplates = useCallback(async () => {
    try { setTemplates(await listKafkaTraceTemplates()); setTplErr(""); }
    catch (e) { setTplErr(e instanceof Error ? e.message : String(e)); }
  }, []);
  useEffect(() => { void reloadTemplates(); }, [reloadTemplates]);

  const active = templates.find((t) => t.id === s.templateId) ?? null;

  // Новые облачка — прокрутка вниз
  const lastLen = chat.reduce((n, ex) => n + (ex.view?.items.length ?? 0) + (ex.view?.steps.length ?? 0) +
    (ex.view && ex.view.status !== "running" ? 1 : 0) + (ex.view?.ai_summary ? 1 : 0) + (ex.error ? 1 : 0), chat.length);
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastLen]);

  const running = chat.find((ex) => !ex.error && (!ex.view || ex.view.status === "running"));
  const missing = s.topics.filter((t) => topics.length > 0 && !topics.includes(t));

  const toggleTopic = (t: string) => set({ topics: s.topics.includes(t) ? s.topics.filter((x) => x !== t) : [...s.topics, t] });

  const applyTemplate = (t: KafkaTraceTemplate) => {
    if (t.connection_id && t.connection_id !== connId && connections.some((c) => c.id === t.connection_id)) onConnection(t.connection_id);
    set({
      templateId: t.id, topics: t.topics, depth: t.depth, maxHops: t.max_hops ?? 4,
      linkKeys: (t.link_keys ?? []).join(", "), useLlm: t.use_llm ?? true, skill: t.skill ?? "",
    });
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  const body = () => ({
    connection_id: connId, topics: s.topics, depth: s.depth, max_hops: s.maxHops,
    link_keys: splitKeys(s.linkKeys), use_llm: s.useLlm, skill: s.skill,
  });

  const saveAsNew = async () => {
    const name = (saveName ?? "").trim();
    if (!name) return;
    setBusy(true);
    try {
      const t = await createKafkaTraceTemplate({ name, ...body() });
      await reloadTemplates(); set({ templateId: t.id }); setSaveName(null);
    } catch (e) { setTplErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  const saveActive = async () => {
    if (!active) return;
    setBusy(true);
    try { await updateKafkaTraceTemplate(active.id, body()); await reloadTemplates(); }
    catch (e) { setTplErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };

  const renameTemplate = async (t: KafkaTraceTemplate) => {
    const name = window.prompt("Имя шаблона", t.name)?.trim();
    if (!name || name === t.name) return;
    try { await updateKafkaTraceTemplate(t.id, { name }); await reloadTemplates(); }
    catch (e) { setTplErr(e instanceof Error ? e.message : String(e)); }
  };

  const removeTemplate = async (t: KafkaTraceTemplate) => {
    if (!window.confirm(`Удалить шаблон «${t.name}»? Он общий — пропадёт у всех.`)) return;
    try {
      await deleteKafkaTraceTemplate(t.id);
      if (s.templateId === t.id) set({ templateId: "" });
      await reloadTemplates();
    } catch (e) { setTplErr(e instanceof Error ? e.message : String(e)); }
  };

  // Набор отличается от сохранённого в шаблоне — показываем «Сохранить изменения»
  const dirty = !!active && JSON.stringify([active.topics, active.depth, active.max_hops, active.link_keys ?? [], active.use_llm, active.skill ?? ""]) !==
    JSON.stringify([s.topics, s.depth, s.maxHops, splitKeys(s.linkKeys), s.useLlm, s.skill]);

  const canSend = !!connId && s.topics.length > 0 && query.trim().length >= 3 && !running;
  const send = () => {
    if (!canSend) return;
    void startTrace({ ...body(), query: query.trim(), provider }, active?.name ?? "");
    setQuery("");
  };

  const visibleTopics = useMemo(() => {
    const q = topicFilter.trim().toLowerCase();
    const list = q ? topics.filter((t) => t.toLowerCase().includes(q)) : topics;
    // выбранные — сверху, в порядке выбора (порядок = цвет)
    return [...s.topics.filter((t) => list.includes(t)), ...list.filter((t) => !s.topics.includes(t))];
  }, [topics, topicFilter, s.topics]);

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[300px,minmax(0,1fr)] gap-3">
      {/* ── Левая колонка: шаблоны, топики, правила ── */}
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto scrollbar-thin">
        <section className="rounded-xl border border-border-main bg-bg-card p-2.5">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-xs font-semibold text-text-main">Шаблоны</span>
            <span className="text-[10px] text-text-muted">общие для всех</span>
          </div>
          {templates.length === 0 && <p className="text-[11px] text-text-muted/70">Выберите топики ниже и сохраните набор шаблоном — дальше достаточно ввести параметр.</p>}
          <div className="space-y-1">
            {templates.map((t) => {
              const on = t.id === s.templateId;
              const conn = connections.find((c) => c.id === t.connection_id);
              return (
                <div key={t.id} className={`group flex items-center gap-1 rounded-lg border px-2 py-1.5 transition-colors ${
                  on ? "border-primary/40 bg-[var(--color-active-bg)]" : "border-border-main hover:bg-bg-subtle/60"}`}>
                  <button type="button" onClick={() => applyTemplate(t)} className="min-w-0 flex-1 text-left"
                    title={`${t.topics.join(", ")}${t.created_by ? ` · автор: ${t.created_by}` : ""}`}>
                    <span className={`block truncate text-xs font-medium ${on ? "text-primary" : "text-text-main"}`}>{t.name}</span>
                    <span className="flex items-center gap-1 truncate text-[10px] text-text-muted">
                      <span className="flex -space-x-0.5">
                        {t.topics.slice(0, 6).map((tp, i) => <span key={tp} className="kt-dot h-1.5 w-1.5 rounded-full ring-1 ring-bg-card" style={hueStyle(HUES[i % HUES.length])} />)}
                      </span>
                      {t.topics.length} топ. · {t.use_llm ? "ИИ" : "правила"}{conn && conn.id !== connId ? ` · ${conn.name}` : ""}
                    </span>
                  </button>
                  <button type="button" onClick={() => renameTemplate(t)} title="Переименовать" aria-label="Переименовать шаблон"
                    className="rounded p-1 text-text-muted opacity-0 hover:text-primary group-hover:opacity-100 focus-visible:opacity-100">
                    <Pencil className="h-3 w-3" />
                  </button>
                  <button type="button" onClick={() => removeTemplate(t)} title="Удалить" aria-label="Удалить шаблон"
                    className="rounded p-1 text-text-muted opacity-0 hover:text-red-500 group-hover:opacity-100 focus-visible:opacity-100">
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>
          {tplErr && <p className="mt-1.5 text-[11px] tone-danger-text">{tplErr}</p>}
          <div className="mt-2 flex flex-wrap gap-1.5">
            {saveName === null ? (
              <button type="button" onClick={() => setSaveName(active ? `${active.name} (копия)` : "")} disabled={s.topics.length === 0}
                className="flex items-center gap-1 rounded-lg border border-dashed border-border-main px-2 py-1 text-[11px] text-text-muted hover:border-primary/40 hover:text-primary disabled:cursor-not-allowed disabled:opacity-40">
                <Plus className="h-3 w-3" /> Новый шаблон из набора
              </button>
            ) : (
              <div className="flex w-full items-center gap-1">
                <input autoFocus value={saveName} onChange={(e) => setSaveName(e.target.value)} placeholder="Имя шаблона"
                  onKeyDown={(e) => { if (e.key === "Enter") void saveAsNew(); if (e.key === "Escape") setSaveName(null); }}
                  className={INPUT} />
                <button type="button" onClick={saveAsNew} disabled={busy || !saveName.trim()} title="Сохранить" aria-label="Сохранить шаблон"
                  className="rounded-lg bg-primary p-1.5 text-white disabled:opacity-40"><Check className="h-3.5 w-3.5" /></button>
                <button type="button" onClick={() => setSaveName(null)} title="Отмена" aria-label="Отмена"
                  className="rounded-lg border border-border-main p-1.5 text-text-muted"><X className="h-3.5 w-3.5" /></button>
              </div>
            )}
            {dirty && saveName === null && (
              <button type="button" onClick={saveActive} disabled={busy || s.topics.length === 0}
                className="flex items-center gap-1 rounded-lg border border-primary/40 px-2 py-1 text-[11px] text-primary hover:bg-[var(--color-active-bg)] disabled:opacity-40">
                {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />} Сохранить в «{active?.name}»
              </button>
            )}
          </div>
        </section>

        <section className="flex min-h-[220px] flex-1 flex-col rounded-xl border border-border-main bg-bg-card p-2.5">
          <div className="mb-1.5 flex items-center justify-between">
            <span className="text-xs font-semibold text-text-main">Топики <span className="font-normal text-text-muted">· выбрано {s.topics.length}</span></span>
            {s.topics.length > 0 && (
              <button type="button" onClick={() => set({ topics: [] })} className="text-[11px] text-text-muted hover:text-text-main">сбросить</button>
            )}
          </div>
          <div className="relative mb-1.5">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
            <input value={topicFilter} onChange={(e) => setTopicFilter(e.target.value)} placeholder="Поиск топика…" className={`${INPUT} pl-7`} />
          </div>
          {missing.length > 0 && (
            <p className="mb-1 text-[11px] tone-warning-text">Нет на брокере: {missing.join(", ")}</p>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
            {topicsLoading && <p className="flex items-center gap-1 p-2 text-[11px] text-text-muted"><Loader2 className="h-3 w-3 animate-spin" /> Загружаю топики…</p>}
            {visibleTopics.map((t) => {
              const idx = s.topics.indexOf(t);
              const on = idx >= 0;
              return (
                <label key={t} className={`flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs ${on ? "text-text-main" : "text-text-muted hover:bg-bg-subtle/60"}`}>
                  <input type="checkbox" checked={on} onChange={() => toggleTopic(t)} className="accent-[var(--color-primary)]" />
                  {on && <span className="kt-dot h-2 w-2 shrink-0 rounded-full" style={hueStyle(HUES[idx % HUES.length])} />}
                  <span className="truncate font-mono">{t}</span>
                </label>
              );
            })}
          </div>
        </section>

        <section className="rounded-xl border border-border-main bg-bg-card p-2.5">
          <button type="button" onClick={() => setRulesOpen((o) => !o)} className="flex w-full items-center gap-1 text-xs font-semibold text-text-main">
            {rulesOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />} Правила агента
            <span className="ml-auto text-[10px] font-normal text-text-muted">{s.depth} сообщ. · {s.maxHops} прыжк. · {s.useLlm ? "ИИ" : "без ИИ"}</span>
          </button>
          {rulesOpen && (
            <div className="mt-2 space-y-2 text-[11px] text-text-muted">
              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-0.5">
                  <span>Глубина, сообщ./топик</span>
                  <input type="number" min={TRACE_DEPTH_MIN} max={TRACE_DEPTH_MAX} value={s.depth} className={INPUT}
                    onChange={(e) => set({ depth: Math.max(TRACE_DEPTH_MIN, Math.min(TRACE_DEPTH_MAX, Number(e.target.value) || 500)) })} />
                </label>
                <label className="space-y-0.5">
                  <span>Прыжков по связям</span>
                  <input type="number" min={0} max={TRACE_HOPS_MAX} value={s.maxHops} className={INPUT}
                    onChange={(e) => set({ maxHops: Math.max(0, Math.min(TRACE_HOPS_MAX, Number(e.target.value) || 0)) })} />
                </label>
              </div>
              <label className="block space-y-0.5">
                <span>Доп. поля связи (через запятую)</span>
                <input value={s.linkKeys} onChange={(e) => set({ linkKeys: e.target.value })} placeholder="mprNumber, orderRef…" className={`${INPUT} font-mono`} />
                <span className="block text-[10px] text-text-muted/70">Всегда: {DEFAULT_LINK_KEYS.join(", ")}</span>
              </label>
              <Toggle label="ИИ-слой (GigaCode)" value={s.useLlm} onChange={(v) => set({ useLlm: v })} className="!text-xs" />
              {s.useLlm && (
                <label className="block space-y-0.5">
                  <span>Навык — как устроена цепочка</span>
                  <textarea value={s.skill} onChange={(e) => set({ skill: e.target.value })} rows={4} className={`${INPUT} resize-y`}
                    placeholder="Номер МПР приходит в mpr-in, один раз попадает в agent-in вместе с contextId, дальше agent-in/agent-out обмениваются по contextId." />
                  <span className="block text-[10px] text-text-muted/70">ИИ только добавляет связи к правилам и описывает путь — цепочка по ключам не обрывается, даже если модель недоступна.</span>
                </label>
              )}
            </div>
          )}
        </section>
      </div>

      {/* ── Правая колонка: переписка ── */}
      <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-border-main bg-bg-card">
        <div className="flex shrink-0 items-center gap-2 border-b border-border-main px-3 py-2">
          <Bot className="h-4 w-4 text-primary" />
          <span className="text-xs font-semibold text-text-main">Трассировка</span>
          {active && <span className="rounded-full bg-[var(--color-active-bg)] px-2 py-0.5 text-[11px] font-medium text-primary">{active.name}</span>}
          <span className="flex flex-wrap items-center gap-1">
            {s.topics.map((t, i) => (
              <span key={t} style={hueStyle(HUES[i % HUES.length])} className="kt-bubble kt-label flex items-center gap-1 rounded-full border px-1.5 py-px text-[10px] font-medium">
                <span className="kt-dot h-1.5 w-1.5 rounded-full" />{t}
              </span>
            ))}
          </span>
          {chat.length > 0 && (
            <button type="button" onClick={clearTraceChat} className="ml-auto text-[11px] text-text-muted hover:text-text-main">Очистить</button>
          )}
        </div>

        <div ref={scrollRef} className="min-h-0 flex-1 space-y-6 overflow-y-auto scrollbar-thin px-4 py-4">
          {chat.length === 0 ? (
            <div className="mx-auto mt-10 max-w-md text-center text-xs text-text-muted">
              <Bot className="mx-auto mb-2 h-8 w-8 text-text-muted/50" />
              <p className="mb-1 font-semibold text-text-main">Отследить путь параметра по топикам</p>
              <p>Выберите топики (или шаблон) и введите параметр — номер МПР, телефон, id. Агент найдёт его, достанет ключи связи
                (contextId и др.) и пройдёт по ним дальше, пока цепочка не закончится.</p>
            </div>
          ) : chat.map((ex) => <Exchange key={ex.id} ex={ex} onCancel={() => void cancelTrace(ex.id)} onMore={() => void moreTrace(ex.id)} />)}
        </div>

        <div className="shrink-0 border-t border-border-main p-2.5">
          <div className="flex items-end gap-2">
            <textarea ref={inputRef} value={query} onChange={(e) => setQuery(e.target.value)} rows={1}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } }}
              placeholder={!connId ? "Сначала выберите подключение" : s.topics.length === 0 ? "Выберите топики или шаблон слева" : "Параметр для поиска: номер МПР, contextId, телефон…"}
              disabled={!connId}
              className="max-h-28 min-h-[38px] flex-1 resize-none rounded-xl border border-border-main bg-[var(--color-input-bg)] px-3 py-2 font-mono text-sm text-text-main placeholder:font-sans placeholder:text-text-muted/60 focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-50" />
            <button type="button" onClick={send} disabled={!canSend} title="Найти путь (Enter)" aria-label="Найти путь"
              className="flex h-[38px] w-[38px] shrink-0 items-center justify-center rounded-xl bg-primary text-white hover:bg-primary-dark disabled:cursor-not-allowed disabled:opacity-40">
              {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            </button>
          </div>
          <p className="mt-1 px-1 text-[10px] text-text-muted/70">
            {running ? "Идёт поиск — можно уйти из раздела, результат сохранится." :
              `Читаю последние ${s.depth} сообщений каждого топика (не realtime). Enter — найти, Shift+Enter — новая строка.`}
          </p>
        </div>
      </div>
    </div>
  );
}
