"use client";

import { useState } from "react";
import { CircleAlert, CircleCheck, CircleSlash, Download, Loader2, OctagonX, Square } from "lucide-react";
import { Button, Modal } from "@/components/ui";
import { notify } from "@/lib/notifications";
import { cancelRun, downloadArtifact, runFilePath, type UiProblem, type UiRun, type UiStepResult, type UiVerdict } from "@/lib/uiCheckApi";
import AuthImage from "./AuthImage";

export const VERDICT_STYLE: Record<UiVerdict, { cls: string; icon: React.ReactNode; text: string }> = {
  PASS: { cls: "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-700/60 dark:bg-emerald-900/20 dark:text-emerald-300",
    icon: <CircleCheck className="h-5 w-5" />, text: "Замечаний нет" },
  FAIL: { cls: "border-red-300 bg-red-50 text-red-800 dark:border-red-700/60 dark:bg-red-900/20 dark:text-red-300",
    icon: <OctagonX className="h-5 w-5" />, text: "Есть находки" },
  BLOCKED: { cls: "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-700/60 dark:bg-amber-900/20 dark:text-amber-300",
    icon: <CircleSlash className="h-5 w-5" />, text: "Проверка не выполнена — это не FAIL" },
};
const STEP_STYLE: Record<UiStepResult["status"], string> = {
  ok: "text-emerald-600 dark:text-emerald-400", fail: "text-red-600 dark:text-red-400", error: "text-amber-600 dark:text-amber-400",
  skipped: "text-text-muted", pending: "text-text-muted",
};
const STEP_TEXT: Record<UiStepResult["status"], string> = { ok: "выполнен", fail: "провален", error: "не выполнен", skipped: "пропущен", pending: "—" };
const KIND_TEXT: Record<UiProblem["kind"], string> = {
  network: "Сеть", console: "Консоль", step: "Шаг", assert: "Проверка", dom: "Страница", api: "API", db: "БД",
};

/** Прогон: ход выполнения (прогресс, текущий шаг, отмена) или отчёт — вердикт, находки, шаги, скриншоты. */
export default function RunView({ run }: { run: UiRun }) {
  const [big, setBig] = useState<{ url: string; title: string } | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const rep = run.report;
  const live = run.status === "running" || run.status === "queued";
  const file = (name: string) => runFilePath(run.run_id, name);

  const cancel = async () => {
    setCancelling(true);
    try { await cancelRun(run.run_id); } catch (e) { notify({ kind: "error", title: "Отмена не удалась", text: (e as Error).message }); }
    finally { setCancelling(false); }
  };

  if (live) {
    return (
      <div className="space-y-3 rounded-lg border border-border-main p-4">
        <div className="flex items-center gap-2">
          <Loader2 className="h-4 w-4 animate-spin text-primary" />
          <span className="text-sm font-medium text-text-main">«{run.scenario_name}» выполняется</span>
          <span className="text-xs text-text-muted">{run.seconds ?? 0} с</span>
          <span className="flex-1" />
          <Button variant="danger" icon={<Square className="h-3.5 w-3.5" />} loading={cancelling} onClick={cancel}>Отменить</Button>
        </div>
        <div className="h-1.5 overflow-hidden rounded-full bg-bg-subtle">
          <div className="h-full rounded-full bg-primary transition-[width] duration-500" style={{ width: `${run.progress ?? 0}%` }} />
        </div>
        <p className="text-xs text-text-muted">{run.text || "Запуск браузера"}</p>
        <p className="text-[11px] text-text-muted">Можно уйти из раздела — прогон продолжится, итог придёт уведомлением.</p>
      </div>
    );
  }

  if (!rep) {
    return <p className="rounded-lg border border-border-main p-4 text-sm text-text-muted">{run.detail || "Отчёт прогона недоступен."}</p>;
  }

  const v = VERDICT_STYLE[rep.status];
  return (
    <div className="space-y-4">
      <div className={`rounded-lg border p-3 ${v.cls}`}>
        <div className="flex items-center gap-2">
          {v.icon}
          <span className="text-base font-semibold">{rep.status}</span>
          <span className="text-sm">{run.status === "cancelled" ? "Прогон отменён" : v.text}</span>
          <span className="flex-1" />
          <Button variant="sm" icon={<Download className="h-3 w-3" />} onClick={() => downloadArtifact(file("verdict.md"), `ui-check-${run.run_id}.md`)}>verdict.md</Button>
          <Button variant="sm" icon={<Download className="h-3 w-3" />} onClick={() => downloadArtifact(file("report.json"), `ui-check-${run.run_id}.json`)}>report.json</Button>
        </div>
        <p className="mt-2 break-all font-mono text-[11px] opacity-90">{rep.verdict}</p>
        {rep.blocked_reason && <p className="mt-1 text-xs">BLOCKED_REASON: {rep.blocked_reason}</p>}
      </div>

      <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-text-muted">
        <span>Сценарий: <b className="text-text-main">{rep.scenario.name}</b>{rep.scenario.id && ` v${rep.scenario.version}`}{run.inline && " (несохранённая редакция)"}</span>
        <span>Запустил: {run.owner || "—"}</span>
        <span>{new Date(rep.started_at).toLocaleString("ru-RU")}</span>
        <span>{rep.duration_s} с</span>
        {rep.checked.map(c => <span key={c}>{c}</span>)}
      </div>

      <section>
        <h3 className="mb-2 text-sm font-semibold text-text-main">Находки <span className="font-normal text-text-muted">{rep.problems.length}</span></h3>
        {rep.problems.length === 0
          ? <p className="text-xs text-text-muted">Нет. Покрытие — только пройденные страницы и шаги сценария.</p>
          : <ul className="space-y-2">{rep.problems.map((p, i) => <ProblemCard key={i} p={p} runId={run.run_id} onOpen={setBig} />)}</ul>}
      </section>

      <section>
        <h3 className="mb-2 text-sm font-semibold text-text-main">Шаги</h3>
        <ol className="divide-y divide-border-main rounded-lg border border-border-main">
          {rep.steps.map(s => (
            <li key={s.index} className="flex items-start gap-3 px-3 py-2 text-xs">
              <span className="w-5 shrink-0 text-right font-mono text-text-muted">{s.index}</span>
              <div className="min-w-0 flex-1">
                <p className="text-text-main">{s.title}</p>
                {s.detail && <p className="mt-0.5 break-words text-text-muted">{s.detail}</p>}
                {s.expected && <p className="mt-0.5 text-text-muted">Ожидание: {s.expected}</p>}
              </div>
              <span className={`shrink-0 ${STEP_STYLE[s.status]}`}>{STEP_TEXT[s.status]}</span>
              <span className="w-14 shrink-0 text-right text-text-muted">{s.ms ? `${(s.ms / 1000).toFixed(1)} с` : ""}</span>
            </li>
          ))}
        </ol>
      </section>

      {(rep.db ?? []).length > 0 && (
        <section>
          <h3 className="mb-2 text-sm font-semibold text-text-main">Выборки из БД</h3>
          <div className="space-y-2">
            {(rep.db ?? []).map((q, i) => (
              <details key={i} className="rounded-lg border border-border-main text-xs">
                <summary className="cursor-pointer px-3 py-2 text-text-main">
                  Шаг {q.step} · {q.db} · строк {q.row_count}{q.rows.length < q.row_count ? ` (показано ${q.rows.length})` : ""}
                </summary>
                <pre className="mx-3 mb-2 whitespace-pre-wrap break-all rounded bg-bg-subtle p-2 font-mono text-[11px] text-text-muted">{q.sql}</pre>
                {q.columns.length > 0 && (
                  <div className="mx-3 mb-3 overflow-x-auto scrollbar-thin">
                    <table className="min-w-full text-[11px]">
                      <thead><tr>{q.columns.map(c => <th key={c} className="border-b border-border-main px-2 py-1 text-left font-medium text-text-main">{c}</th>)}</tr></thead>
                      <tbody>{q.rows.map((r, j) => (
                        <tr key={j}>{r.map((v, k) => <td key={k} className="border-b border-border-main/60 px-2 py-1 text-text-muted">{v === null ? "NULL" : String(v)}</td>)}</tr>
                      ))}</tbody>
                    </table>
                  </div>
                )}
              </details>
            ))}
          </div>
        </section>
      )}

      {rep.shots.length > 0 && (
        <section>
          <h3 className="mb-2 text-sm font-semibold text-text-main">Скриншоты</h3>
          <div className="flex flex-wrap gap-2">
            {rep.shots.map(s => (
              <figure key={s} className="w-48">
                <AuthImage path={file(`shots/${s}`)} alt={s} className="h-28 w-48 rounded border border-border-main bg-bg-subtle"
                  onOpen={url => setBig({ url, title: s })} />
                <figcaption className="mt-0.5 truncate text-[10px] text-text-muted">{s}</figcaption>
              </figure>
            ))}
          </div>
        </section>
      )}

      {(rep.ignored.length > 0 || rep.limitations.length > 0) && (
        <section className="grid grid-cols-2 gap-4 text-xs">
          <div>
            <h3 className="mb-1 text-sm font-semibold text-text-main">Исключено (Ignored)</h3>
            {rep.ignored.length ? <ul className="space-y-0.5 text-text-muted">{rep.ignored.map((x, i) => <li key={i} className="break-all">{x.text} <span className="opacity-70">— по «{x.pattern}»</span></li>)}</ul>
              : <p className="text-text-muted">Нет</p>}
          </div>
          <div>
            <h3 className="mb-1 text-sm font-semibold text-text-main">Ограничения</h3>
            {rep.limitations.length ? <ul className="list-disc space-y-0.5 pl-4 text-text-muted">{rep.limitations.map(x => <li key={x}>{x}</li>)}</ul>
              : <p className="text-text-muted">Нет</p>}
          </div>
        </section>
      )}

      <Modal open={!!big} onClose={() => setBig(null)} title={big?.title} size="max-w-5xl" minimizable={false}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {big && <img src={big.url} alt={big.title} className="w-full rounded border border-border-main" />}
      </Modal>
    </div>
  );
}

function ProblemCard({ p, runId, onOpen }: { p: UiProblem; runId: string; onOpen: (x: { url: string; title: string }) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="rounded-lg border border-border-main p-2.5 text-xs">
      <div className="flex items-start gap-2">
        <CircleAlert className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${p.severity === "high" ? "text-red-600 dark:text-red-400" : "text-amber-600 dark:text-amber-400"}`} />
        <div className="min-w-0 flex-1">
          <p className="break-all text-text-main">
            <span className="mr-1.5 rounded bg-bg-subtle px-1 py-0.5 text-[10px] uppercase text-text-muted">{KIND_TEXT[p.kind]}</span>
            {p.title}
          </p>
          <p className="mt-0.5 text-text-muted">
            {p.severity === "high" ? "Высокая" : "Средняя"}{p.step ? ` · шаг ${p.step}` : " · итоговая проверка"}
            {p.evidence.length > 0 && ` · ${p.evidence.join(" · ")}`}
          </p>
          {p.next_action && <p className="mt-0.5 text-text-muted">Что дальше: {p.next_action}</p>}
          {p.detail && (
            <>
              <button type="button" onClick={() => setOpen(v => !v)} className="mt-1 text-primary hover:underline">{open ? "Скрыть детали" : "Детали"}</button>
              {open && <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded bg-bg-subtle p-2 font-mono text-[11px] text-text-main scrollbar-thin">{p.detail}</pre>}
            </>
          )}
        </div>
        {p.screenshot && (
          <AuthImage path={runFilePath(runId, `shots/${p.screenshot}`)} alt={p.screenshot}
            className="h-16 w-28 shrink-0 rounded border border-border-main bg-bg-subtle" onOpen={url => onOpen({ url, title: p.screenshot })} />
        )}
      </div>
    </li>
  );
}
