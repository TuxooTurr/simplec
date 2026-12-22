"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Copy, History, Loader2, Pencil, Play, Plus, RefreshCw, Send, Square, Trash2, X } from "lucide-react";
import HealthMark from "@/components/metrics/HealthMark";
import MetricForm from "@/components/metrics/MetricForm";
import MetricLog from "@/components/metrics/MetricLog";
import ServiceForm from "@/components/metrics/ServiceForm";
import { fmtAgo, HEALTH, PATTERNS, rangeText, withUnit } from "@/components/metrics/model";
import { BTN, BTN_PRIMARY } from "@/components/incidents/ui";
import KafkaMetricsSettingsModal from "@/components/settings/KafkaMetricsSettingsModal";
import { SectionSettingsButton } from "@/components/ui";
import { usePanelRefresh } from "@/components/ui/RefreshButton";
import { Select } from "@/components/ui/Select";
import { useMetricsUi } from "@/contexts/MetricsUiContext";
import { openForm } from "@/lib/backgroundForms";
import {
  deleteMetric, deleteSystem, getMetricsSettings, getSystemMetrics, getSystems, sendNow, toggleMetric, toggleSystem,
  type Metric, type SendNowResult, type System,
} from "@/lib/metricsApi";

const ICON_BTN = "rounded p-1.5 text-text-muted hover:bg-bg-subtle hover:text-text-main disabled:opacity-40";

/**
 * Метрики ОД: услуга → таблица её метрик. По строке видно, что ушло последним (значение, базовая линия, здоровье) и когда,
 * а если не ушло — почему. Создание и правка — одна форма (MetricForm).
 */
export default function MetricsSection() {
  const { selectedServiceId, setSelectedServiceId } = useMetricsUi();
  const [systems, setSystems] = useState<System[] | null>(null);
  const [metrics, setMetrics] = useState<Metric[] | null>(null);
  const [noKafka, setNoKafka] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState<string>("");       // «id действия» — чтобы крутился нужный значок
  const [sent, setSent] = useState<{ name: string; result: SendNowResult } | null>(null);
  const [kafkaOpen, setKafkaOpen] = useState(false);
  const [service, setService] = useState<{ editing: System | null } | null>(null);
  const [log, setLog] = useState<Metric | null>(null);

  const system = systems?.find(s => s.id === selectedServiceId) ?? systems?.[0] ?? null;
  const systemId = system?.id ?? null;
  const shown = useRef<number | null>(null);
  shown.current = systemId;

  const loadSystems = useCallback(() => getSystems().then(d => { setSystems(d.systems); setErr(""); }, e => setErr((e as Error).message)), []);
  const loadKafka = useCallback(() => getMetricsSettings().then(s => setNoKafka(!s.kafka_bootstrap_servers?.value?.trim()), () => { /* о связи скажет отправка */ }), []);
  const loadMetrics = useCallback((id: number) => getSystemMetrics(id).then(
    list => { if (shown.current === id) setMetrics(list); },       // ответ прежней услуги после переключения не нужен
    e => { if (shown.current === id) setErr((e as Error).message); }), []);
  const reload = useCallback(() => Promise.all([loadSystems(), loadKafka(), shown.current != null ? loadMetrics(shown.current) : null]).then(() => undefined),
    [loadSystems, loadKafka, loadMetrics]);

  useEffect(() => { void loadSystems(); void loadKafka(); }, [loadSystems, loadKafka]);
  useEffect(() => {
    setMetrics(null); setSent(null);
    if (systemId == null) return;
    void loadMetrics(systemId);
    const t = setInterval(() => void loadMetrics(systemId), 10_000);
    return () => clearInterval(t);
  }, [systemId, loadMetrics]);
  usePanelRefresh(() => void reload(), { title: "Обновить метрики" });

  /** Действие со строкой или услугой: крутит свой значок, ошибку показывает сверху, потом перечитывает всё. */
  const act = async (key: string, run: () => Promise<unknown>) => {
    setBusy(key); setErr("");
    let failed = "";
    try { await run(); } catch (e) { failed = (e as Error).message; }
    await reload();
    if (failed) setErr(failed);
    setBusy("");
  };

  if (!systems) return (
    <div className="flex h-full flex-col items-center justify-center gap-3">
      {err ? <><p role="alert" className="text-sm text-red-600 dark:text-red-400">{err}</p>
        <button type="button" className={BTN} onClick={() => void reload()}><RefreshCw className="h-4 w-4" /> Повторить</button></>
        : <Loader2 className="h-6 w-6 animate-spin text-primary" />}
    </div>
  );

  const active = metrics?.filter(m => m.isActive).length ?? 0;
  const total = metrics?.length ?? 0;
  const edit = (source?: Metric, copy = false) => system && openForm(control => (
    <MetricForm control={control} system={system} source={source} copy={copy} onSaved={() => void reload()} />
  ));
  const startAll = () => act("all", async () => { for (const m of metrics ?? []) if (!m.isActive) await toggleMetric(m.id); });
  const send = (m: Metric) => act(`send${m.id}`, async () => setSent({ name: m.metricName, result: await sendNow(m.id) }));

  return (
    <div className="h-full overflow-y-auto p-6">
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          {system && (
            <>
              <div className="w-80"><Select value={String(system.id)} onChange={v => setSelectedServiceId(Number(v))} aria-label="Услуга">
                {systems.map(s => <option key={s.id} value={String(s.id)}>{`${s.name} · ${s.itServiceCi}`}</option>)}
              </Select></div>
              <button type="button" className={ICON_BTN} title="Изменить услугу" aria-label="Изменить услугу" onClick={() => setService({ editing: system })}><Pencil className="h-4 w-4" /></button>
              <button type="button" className={ICON_BTN} title="Удалить услугу" aria-label="Удалить услугу"
                onClick={() => { if (confirm(`Удалить услугу «${system.name}» со всеми метриками (${system.metricsTotal})?`)) void act("system", () => deleteSystem(system.id)); }}><Trash2 className="h-4 w-4" /></button>
            </>
          )}
          <button type="button" className={BTN} onClick={() => setService({ editing: null })}><Plus className="h-4 w-4" /> Услуга</button>
          <span className="flex-1" />
          <SectionSettingsButton label="Kafka" title="Подключение к Kafka" onClick={() => setKafkaOpen(true)} />
          {total > 0 && active < total && (
            <button type="button" className={BTN} disabled={!!busy} onClick={() => void startAll()}>
              {busy === "all" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />} Запустить все</button>
          )}
          {system && active > 0 && (
            <button type="button" className={BTN} disabled={!!busy} onClick={() => void act("stop", () => toggleSystem(system.id))}>
              {busy === "stop" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Square className="h-4 w-4" />} Остановить все</button>
          )}
          {system && <button type="button" className={BTN_PRIMARY} onClick={() => edit()}><Plus className="h-4 w-4" /> Метрика</button>}
        </div>

        {err && <p role="alert" className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />{err}</p>}
        {noKafka && (
          <div className="flex items-center gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            <AlertTriangle className="h-4 w-4 shrink-0" /><span className="flex-1">Не указан адрес Kafka — метрики никуда не уйдут.</span>
            <button type="button" className={BTN} onClick={() => setKafkaOpen(true)}>Указать</button>
          </div>
        )}
        {sent && (
          <div role="status" className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-sm ${sent.result.ok ? "border-border-main bg-bg-card text-text-main"
            : "border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300"}`}>
            {sent.result.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-600" /> : <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />}
            <div className="min-w-0 flex-1">
              <p className="font-medium">{sent.name}: {sent.result.ok ? "доставлено в Kafka" : "не отправлено"}</p>
              {sent.result.error && <p className="break-words">{sent.result.error}</p>}
              {sent.result.sent?.map(x => <p key={x.kind} className="text-xs text-text-muted">{x.kind} → <span className="font-mono">{x.topic}</span> · партиция {x.partition}, offset {x.offset}</p>)}
            </div>
            <button type="button" aria-label="Закрыть" className={ICON_BTN} onClick={() => setSent(null)}><X className="h-4 w-4" /></button>
          </div>
        )}

        {!system ? (
          <div className="rounded-xl border border-dashed border-border-main px-4 py-14 text-center">
            <p className="text-sm text-text-main">Сначала добавьте услугу, от имени которой пойдут метрики</p>
            <button type="button" className={`${BTN_PRIMARY} mt-3`} onClick={() => setService({ editing: null })}><Plus className="h-4 w-4" /> Услуга</button>
          </div>
        ) : !metrics ? <Loader2 className="mx-auto mt-10 h-6 w-6 animate-spin text-primary" /> : !metrics.length ? (
          <div className="rounded-xl border border-dashed border-border-main px-4 py-14 text-center">
            <p className="text-sm text-text-main">У услуги «{system.name}» нет метрик — отправлять нечего</p>
            <button type="button" className={`${BTN_PRIMARY} mt-3`} onClick={() => edit()}><Plus className="h-4 w-4" /> Метрика</button>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-border-main bg-bg-card">
            <table className="w-full text-sm">
              <thead className="bg-bg-subtle text-left text-xs text-text-muted">
                <tr>{["", "Метрика", "Значение", "Базовая линия", "Здоровье", "Пороги", "Последняя отправка", ""].map((h, i) => <th key={i} className="px-3 py-2 font-semibold">{h}</th>)}</tr>
              </thead>
              <tbody>
                {metrics.map(m => {
                  const { last, config } = m;
                  return (
                    <tr key={m.id} className="border-t border-border-main align-middle text-text-main">
                      <td className="w-14 px-3 py-2.5">
                        <button type="button" role="switch" aria-checked={m.isActive} aria-label={`Отправлять ${m.metricName}`} title={m.isActive ? "Остановить" : "Запустить"} disabled={!!busy}
                          onClick={() => void act(`on${m.id}`, () => toggleMetric(m.id))}
                          className={`relative block h-5 w-9 rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${m.isActive ? "bg-primary" : "bg-text-muted/40"}`}>
                          <span className={`absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white shadow transition-transform ${m.isActive ? "translate-x-4" : ""}`} />
                        </button>
                      </td>
                      <td className="max-w-[280px] px-3 py-2.5">
                        <button type="button" onClick={() => edit(m)} className="block max-w-full truncate text-left font-medium hover:text-primary" title={m.metricName}>{m.metricName}</button>
                        <p className="truncate text-xs text-text-muted" title={m.metricDescription}>{PATTERNS.find(p => p.id === config.values.pattern)?.label}{" · "}
                          {rangeText(config.values.value_min, config.values.pattern === "constant" ? config.values.value_min : config.values.value_max)} {m.metricUnit} · раз в {m.metricPeriodSec} с</p>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 tabular-nums">{withUnit(last?.value, m.metricUnit)}</td>
                      <td className="whitespace-nowrap px-3 py-2.5 tabular-nums">{config.baseline.enabled ? withUnit(last?.baseline, m.metricUnit) : <span className="text-text-muted">не передаётся</span>}</td>
                      <td className="px-3 py-2.5">{config.health.enabled && !last ? "—" : <HealthMark health={config.health.enabled ? last?.health : null} />}</td>
                      <td className="px-3 py-2.5 text-xs">
                        {config.thresholds.enabled ? config.thresholds.rows.map((r, i) => (
                          <span key={i} className="mr-2.5 inline-flex items-center gap-1 whitespace-nowrap" title={HEALTH[r.health_type].label}>
                            <span aria-hidden className="h-2 w-2 rounded-full" style={{ background: HEALTH[r.health_type].color }} />{rangeText(r.min_value, r.max_value)}</span>
                        )) : <span className="text-text-muted">нет</span>}
                      </td>
                      <td className="max-w-[260px] px-3 py-2.5 text-xs">
                        {last && !last.ok ? <span className="line-clamp-2 text-red-600 dark:text-red-400" title={last.error ?? ""}>Ошибка {fmtAgo(last.at)}: {last.error}</span>
                          : <span className={last ? "" : "text-text-muted"}>{fmtAgo(last?.at ?? null)}</span>}
                      </td>
                      <td className="px-2 py-2.5">
                        <div className="flex justify-end">
                          <button type="button" className={ICON_BTN} disabled={!!busy} title="Отправить сейчас" aria-label={`Отправить ${m.metricName} сейчас`} onClick={() => void send(m)}>
                            {busy === `send${m.id}` ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}</button>
                          <button type="button" className={ICON_BTN} title="Отправки" aria-label={`Отправки ${m.metricName}`} onClick={() => setLog(m)}><History className="h-4 w-4" /></button>
                          <button type="button" className={ICON_BTN} title="Создать копию" aria-label={`Копия ${m.metricName}`} onClick={() => edit(m, true)}><Copy className="h-4 w-4" /></button>
                          <button type="button" className={ICON_BTN} title="Изменить" aria-label={`Изменить ${m.metricName}`} onClick={() => edit(m)}><Pencil className="h-4 w-4" /></button>
                          <button type="button" className={`${ICON_BTN} hover:text-red-500`} disabled={!!busy} title="Удалить" aria-label={`Удалить ${m.metricName}`}
                            onClick={() => { if (confirm(`Удалить метрику «${m.metricName}»?`)) void act(`del${m.id}`, () => deleteMetric(m.id)); }}><Trash2 className="h-4 w-4" /></button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <KafkaMetricsSettingsModal open={kafkaOpen} onClose={() => setKafkaOpen(false)} onSaved={() => void reload()} />
      {service && <ServiceForm editing={service.editing} first={!systems.length} onClose={() => setService(null)}
        onSaved={s => { setService(null); setSelectedServiceId(s.id); void reload(); }} />}
      {log && <MetricLog metric={log} onClose={() => setLog(null)} />}
    </div>
  );
}
