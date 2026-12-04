"use client";

import { useEffect, useState } from "react";
import { ChevronRight, CircleCheck, CircleX, Database, History, Loader2, Pencil, Play, Trash2 } from "lucide-react";
import { deleteJob, executeJob, getJobHistory, type JobDef, type JobHistoryEntry } from "@/lib/api";
import { notify, onPage } from "@/lib/notifications";

type RunState = { busy?: boolean; ok?: boolean; text?: string };

const fmtTime = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
};

/**
 * SQL Jobs папки алертов: список джобов с запуском (UPDATE с {nextfiretime} = сейчас + 30 с), результатом последнего
 * запуска и историей. Править и удалять может суперюзер; запускать — все, кто видит папку (как прежняя плитка Jobs).
 */
export default function SqlJobsPanel({ jobs, connName, isSuperuser, onEdit, onDeleted }: {
  jobs: JobDef[];
  connName: (id: string) => string;
  isSuperuser: boolean;
  onEdit: (j: JobDef) => void;
  onDeleted: (id: string) => void;
}) {
  const [runs, setRuns] = useState<Record<string, RunState>>({});
  const [open, setOpen] = useState(true);
  const [showHistory, setShowHistory] = useState(false);
  const [history, setHistory] = useState<JobHistoryEntry[] | null>(null);

  const ids = new Set(jobs.map(j => j.id));
  const loadHistory = () => getJobHistory(100).then(h => setHistory(h.filter(e => ids.has(e.job_id)))).catch(() => setHistory([]));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (showHistory) void loadHistory(); }, [showHistory, jobs.length]);

  const run = async (j: JobDef) => {
    setRuns(r => ({ ...r, [j.id]: { busy: true } }));
    try {
      const res = await executeJob(j.id);
      const text = `Строк изменено: ${res.rows_affected} · nextfiretime ${res.nextfiretime}`;
      setRuns(r => ({ ...r, [j.id]: { ok: true, text } }));
      notify({ kind: "success", title: `SQL Job «${j.name}» выполнен`, text, silent: onPage("/event-generators") });
    } catch (e) {
      const text = (e as Error).message;
      setRuns(r => ({ ...r, [j.id]: { ok: false, text } }));
      notify({ kind: "error", title: `SQL Job «${j.name}» не выполнен`, text, silent: onPage("/event-generators") });
    }
    if (showHistory) void loadHistory();
  };

  const remove = async (j: JobDef) => {
    if (!confirm(`Удалить SQL Job «${j.name}»?`)) return;
    try { await deleteJob(j.id); onDeleted(j.id); } catch (e) { alert((e as Error).message); }
  };

  return (
    <section aria-labelledby="sql-jobs-h" className="flex-shrink-0 rounded-xl border border-border-main bg-bg-card">
      <div className="flex items-center gap-2 px-3 py-2">
        <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-2 text-left">
          <ChevronRight className={`h-4 w-4 flex-none text-text-muted transition-transform ${open ? "rotate-90" : ""}`} />
          <Database className="h-4 w-4 flex-none text-primary" />
          <h2 id="sql-jobs-h" className="text-sm font-semibold text-text-main">SQL Jobs</h2>
          <span className="text-xs text-text-muted">· {jobs.length}</span>
        </button>
        <button type="button" onClick={() => { setShowHistory(h => !h); setOpen(true); }} aria-pressed={showHistory}
          className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs ${showHistory ? "bg-[var(--color-active-bg)] text-primary" : "text-text-muted hover:text-text-main hover:bg-bg-subtle"}`}>
          <History className="h-3.5 w-3.5" /> История
        </button>
      </div>
      {open && (
        <div className="max-h-72 overflow-y-auto scrollbar-thin border-t border-border-main">
          <ul className="divide-y divide-border-main">
            {jobs.map(j => {
              const st = runs[j.id];
              return (
                <li key={j.id} className="group flex items-start gap-3 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-text-main" title={j.name}>{j.name}</p>
                    <p className="truncate font-mono text-[11px] text-text-muted" title={j.update_sql}>{connName(j.connection_id)} · {j.update_sql}</p>
                    {st?.text && (
                      <p role={st.ok ? "status" : "alert"} className={`mt-0.5 flex items-start gap-1 text-[11px] ${st.ok ? "text-green-600 dark:text-green-400" : "text-red-600 dark:text-red-400"}`}>
                        {st.ok ? <CircleCheck className="mt-px h-3 w-3 flex-none" /> : <CircleX className="mt-px h-3 w-3 flex-none" />}{st.text}
                      </p>
                    )}
                  </div>
                  {isSuperuser && (
                    <div className="hidden flex-none items-center gap-0.5 group-hover:flex group-focus-within:flex">
                      <button type="button" onClick={() => onEdit(j)} title="Редактировать" aria-label={`Редактировать SQL Job ${j.name}`}
                        className="rounded p-1 text-text-muted hover:bg-[var(--color-active-bg)] hover:text-primary"><Pencil className="h-3 w-3" /></button>
                      <button type="button" onClick={() => void remove(j)} title="Удалить" aria-label={`Удалить SQL Job ${j.name}`}
                        className="rounded p-1 text-text-muted hover:bg-red-50 hover:text-red-500"><Trash2 className="h-3 w-3" /></button>
                    </div>
                  )}
                  <button type="button" onClick={() => void run(j)} disabled={st?.busy} aria-label={`Запустить SQL Job ${j.name}`}
                    className="flex flex-none items-center gap-1.5 rounded-lg border border-green-200 px-2.5 py-1 text-xs font-medium text-green-700 hover:bg-green-50 disabled:opacity-50 dark:border-green-900 dark:text-green-400 dark:hover:bg-green-950/40">
                    {st?.busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />} Запустить
                  </button>
                </li>
              );
            })}
          </ul>
          {showHistory && (
            <div className="border-t border-border-main bg-bg-subtle/40 px-3 py-2">
              <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-text-muted">История запусков</p>
              {history === null ? <p className="flex items-center gap-1.5 text-xs text-text-muted"><Loader2 className="h-3 w-3 animate-spin" /> Загружаю…</p>
                : !history.length ? <p className="text-xs text-text-muted">Запусков ещё не было</p>
                : (
                  <ul className="space-y-0.5">
                    {history.map((h, i) => (
                      <li key={`${h.ts}-${i}`} className="flex items-start gap-2 text-[11px]">
                        <span className="flex-none text-text-muted">{fmtTime(h.ts)}</span>
                        {h.status === "ok" ? <CircleCheck className="mt-px h-3 w-3 flex-none text-green-600" /> : <CircleX className="mt-px h-3 w-3 flex-none text-red-500" />}
                        <span className="min-w-0 truncate text-text-main" title={h.error || h.sql}>
                          {h.job_name} · {h.status === "ok" ? `строк: ${h.rows_affected ?? 0}` : h.error}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
