"use client";

import { Fragment, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import Modal from "@/components/ui/Modal";
import HealthMark from "@/components/metrics/HealthMark";
import { fmtNum } from "@/components/metrics/model";
import { getMetricLogs, type LogEntry, type Metric } from "@/lib/metricsApi";

/** Последние 50 отправок метрики; строка раскрывается в отправленное сообщение DATA. */
export default function MetricLog({ metric, onClose }: { metric: Metric; onClose: () => void }) {
  const [logs, setLogs] = useState<LogEntry[] | null>(null);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  useEffect(() => { getMetricLogs(metric.id, 50).then(setLogs, e => setErr((e as Error).message)); }, [metric.id]);

  return (
    <Modal open onClose={onClose} title={`Отправки · ${metric.metricName}`} size="max-w-3xl">
      {err ? <p role="alert" className="text-sm text-red-600 dark:text-red-400">{err}</p>
        : !logs ? <Loader2 className="mx-auto h-5 w-5 animate-spin text-text-muted" />
        : !logs.length ? <p className="py-6 text-center text-sm text-text-muted">Ещё ничего не отправлялось</p> : (
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-text-muted"><tr>
            {["Время", "Значение", "Базовая линия", "Здоровье", "Результат"].map(h => <th key={h} className="px-2 py-1.5 font-semibold">{h}</th>)}</tr></thead>
          <tbody>
            {logs.map(l => (
              <Fragment key={l.id}>
                <tr className="border-t border-border-main align-top text-text-main">
                  <td className="whitespace-nowrap px-2 py-1.5 tabular-nums">{l.sentAt ? new Date(l.sentAt).toLocaleString("ru-RU") : "—"}</td>
                  <td className="px-2 py-1.5 tabular-nums">{fmtNum(l.valueSent)}</td>
                  <td className="px-2 py-1.5 tabular-nums">{fmtNum(l.baselineSent)}</td>
                  <td className="px-2 py-1.5"><HealthMark health={l.healthSent} /></td>
                  <td className="px-2 py-1.5">
                    {l.status === "success" ? <span>Доставлено{l.kafkaOffset != null && <span className="text-text-muted"> · offset {l.kafkaOffset}</span>}</span>
                      : <span className="break-words text-red-600 dark:text-red-400">{l.errorMessage || "Ошибка"}</span>}
                    {l.messageJson && <button type="button" aria-expanded={open === l.id} onClick={() => setOpen(o => (o === l.id ? null : l.id))}
                      className="ml-2 text-xs font-medium text-primary hover:underline">Сообщение</button>}
                  </td>
                </tr>
                {open === l.id && l.messageJson && (
                  <tr><td colSpan={5} className="px-2 pb-2"><pre className="overflow-auto rounded-lg bg-[var(--color-code-bg)] p-2 font-mono text-[11px]">{pretty(l.messageJson)}</pre></td></tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
    </Modal>
  );
}

function pretty(s: string) {
  try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s; }
}
