"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, ChevronRight, GitBranch, GitMerge, Loader2, Users } from "lucide-react";
import { Card, Kpi, Problem, ago, fmtWhen } from "@/components/aqa/widgets";
import { Select } from "@/components/ui/Select";
import { INPUT_SM } from "@/components/ui/Input";
import { getAqaEmployeeCommits, getAqaEmployees, type AqaEmployeeCommits, type AqaEmployees } from "@/lib/aqaApi";
import { aqaCache, isFresh, persistAqaCache, putEmployeeCommits, sameSource } from "@/lib/aqaCache";

/**
 * «Коммиты автотестов» в режиме «По сотрудникам»: выбираешь человека и период (сегодня, 7, 30 дней или свои даты)
 * и видишь его изменения в Bitbucket — коммиты, ветки, файлы и строки +/−. Бэкенд: /api/aqa/employee-commits.
 *
 * Выбор сотрудника и периода запоминается в браузере (st_aqa_emp, st_aqa_emp_period). Данные — через кэш сессии,
 * как у остальных виджетов: сбой обновления не стирает показанное, причина — строкой над данными.
 */

type Preset = "today" | "7" | "30" | "custom";
interface Period { p: Preset; from: string; to: string }

const EMP_KEY = "st_aqa_emp";
const PERIOD_KEY = "st_aqa_emp_period";
const MAX_DAYS = 92;                                    // как EMP_MAX_DAYS на бэкенде
const PRESETS: { id: Preset; label: string }[] = [
  { id: "today", label: "Сегодня" }, { id: "7", label: "7 дней" }, { id: "30", label: "30 дней" }, { id: "custom", label: "Период" },
];

/** Локальная дата ГГГГ-ММ-ДД (не UTC: «сегодня» — по часам пользователя, как и на бэкенде). */
const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const daysAgo = (n: number) => { const d = new Date(); d.setDate(d.getDate() - n); return isoDay(d); };
const dmy = (iso: string) => (iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}` : "");

/** Период → даты запроса; свои даты неверны — причина вместо дат. */
function range(p: Period): { from: string; to: string } | { error: string } {
  if (p.p === "today") return { from: daysAgo(0), to: daysAgo(0) };
  if (p.p === "7") return { from: daysAgo(6), to: daysAgo(0) };
  if (p.p === "30") return { from: daysAgo(29), to: daysAgo(0) };
  if (!p.from || !p.to) return { error: "Укажите обе даты" };
  if (p.to < p.from) return { error: "Дата окончания раньше начала" };
  const days = Math.round((new Date(p.to).getTime() - new Date(p.from).getTime()) / 86_400_000) + 1;
  if (days > MAX_DAYS) return { error: `Период не длиннее ${MAX_DAYS} дней` };
  return { from: p.from, to: p.to };
}

function readPeriod(): Period {
  try {
    const v = JSON.parse(localStorage.getItem(PERIOD_KEY) ?? "") as Partial<Period>;
    if (v && PRESETS.some(x => x.id === v.p)) return { p: v.p as Preset, from: v.from ?? "", to: v.to ?? "" };
  } catch { /* нет или битое — по умолчанию */ }
  return { p: "7", from: daysAgo(6), to: daysAgo(0) };
}
const save = (key: string, v: string) => { try { localStorage.setItem(key, v); } catch { /* приватный режим */ } };

const Lines = ({ added, removed }: { added: number | null; removed: number | null }) =>
  added === null || removed === null ? <span className="text-text-muted" title="Строки не посчитаны">—</span> : (
    <span className="tabular-nums"><span className="text-emerald-600 dark:text-emerald-400">+{added}</span>{" "}
      <span className="text-red-600 dark:text-red-400">−{removed}</span></span>
  );

export default function EmployeeCommits({ ok, repoUrl, modeSwitch, onSettings, onOpen }: {
  ok: boolean; repoUrl: string; modeSwitch: ReactNode; onSettings: () => void; onOpen: (hash: string) => void;
}) {
  const [emp, setEmp] = useState<string | null>(null);
  const [period, setPeriod] = useState<Period | null>(null);
  const [list, setList] = useState<{ data: AqaEmployees | null; err: string; busy: boolean }>({ data: null, err: "", busy: false });
  const [st, setSt] = useState<{ key: string; data: AqaEmployeeCommits | null; err: string; busy: boolean }>({ key: "", data: null, err: "", busy: false });
  const seq = useRef(0);

  useEffect(() => { setEmp(localStorage.getItem(EMP_KEY) ?? ""); setPeriod(readPeriod()); }, []);

  const loadList = useCallback((force = false) => {
    if (!ok) return;
    const hit = sameSource(aqaCache().employees, repoUrl);
    if (hit) setList({ data: hit.data, err: "", busy: false });
    if (!force && isFresh(hit, repoUrl)) return;
    setList(p => ({ ...p, busy: true, err: "" }));
    getAqaEmployees(force).then(
      data => { aqaCache().employees = { key: repoUrl, data, at: Date.now() }; persistAqaCache(); setList({ data, err: "", busy: false }); },
      e => setList(p => ({ ...p, busy: false, err: (e as Error).message })));
  }, [ok, repoUrl]);
  useEffect(() => { loadList(); }, [loadList]);

  const r = period ? range(period) : null;
  const dates = r && "from" in r ? r : null;
  const key = emp && dates ? `${repoUrl}|${emp}|${dates.from}|${dates.to}` : "";

  const load = useCallback((force = false) => {
    if (!ok || !key || !emp || !dates) return;
    const hit = sameSource(aqaCache().byEmployee?.[key], key);
    // Другой сотрудник или период — прежние данные не показываем: они были бы чужими.
    setSt(p => (hit ? { key, data: hit.data, err: "", busy: false } : p.key === key ? p : { key, data: null, err: "", busy: false }));
    if (!force && hit && isFresh(hit, key)) return;
    const n = ++seq.current;
    setSt(p => ({ ...p, busy: true, err: "" }));
    getAqaEmployeeCommits(emp, dates.from, dates.to, force).then(data => {
      if (n !== seq.current) return;
      putEmployeeCommits(key, data);
      setSt({ key, data, err: "", busy: false });
    }, e => { if (n === seq.current) setSt(p => ({ ...p, busy: false, err: (e as Error).message })); });
  }, [ok, key]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);

  const pickEmp = (k: string) => { setEmp(k); save(EMP_KEY, k); };
  const pickPeriod = (p: Period) => { setPeriod(p); save(PERIOD_KEY, JSON.stringify(p)); };
  const refresh = () => { loadList(true); load(true); };

  const d = st.data;
  const employees = list.data?.employees ?? [];
  const known = employees.some(e => e.key === emp);
  const days = list.data?.days ?? 30;

  return (
    <Card icon={<Users className="h-4 w-4 text-primary" />} title="Коммиты по сотрудникам" link={d?.repoUrl} extra={modeSwitch}
      onRefresh={refresh} busy={st.busy || list.busy}>
      {!ok ? <Problem err="Репозиторий Bitbucket не подключён." onSettings={onSettings} /> : (
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Select sm searchable value={known ? emp ?? "" : ""} onChange={pickEmp} className="w-64" aria-label="Сотрудник"
              placeholder={list.busy && !employees.length ? "Загружаю сотрудников…" : "Выберите сотрудника"} searchPlaceholder="ФИО или логин">
              {employees.map(e => (
                <option key={e.key} value={e.key}>
                  {`${e.name}${e.logins.length ? ` · ${e.logins.join(", ")}` : ""}${e.matched ? ` — ${e.commits}` : ` — нет коммитов за ${days} дн.`}`}
                </option>
              ))}
            </Select>
            <div role="group" aria-label="Период" className="inline-flex rounded-md border border-border-main p-0.5">
              {PRESETS.map(x => (
                <button key={x.id} type="button" aria-pressed={period?.p === x.id}
                  onClick={() => pickPeriod(x.id === "custom" && period ? { p: "custom", from: period.from || daysAgo(6), to: period.to || daysAgo(0) }
                    : { ...(period ?? { from: "", to: "" }), p: x.id })}
                  className={`rounded px-2 py-0.5 text-xs transition-colors ${period?.p === x.id ? "bg-primary text-white" : "text-text-muted hover:text-text-main"}`}>
                  {x.label}</button>
              ))}
            </div>
            {period?.p === "custom" && (
              <span className="inline-flex items-center gap-1 text-xs text-text-muted">
                <input type="date" value={period.from} max={daysAgo(0)} aria-label="С даты" className={`${INPUT_SM} w-auto`}
                  onChange={e => pickPeriod({ ...period, from: e.target.value })} />
                —
                <input type="date" value={period.to} max={daysAgo(0)} aria-label="По дату" className={`${INPUT_SM} w-auto`}
                  onChange={e => pickPeriod({ ...period, to: e.target.value })} />
              </span>
            )}
          </div>

          {list.err && !employees.length && <p className="text-xs text-red-600 dark:text-red-400">Сотрудники не загрузились: {list.err}</p>}
          {r && "error" in r && <p className="text-xs text-amber-700 dark:text-amber-400">{r.error}</p>}
          {st.err && d && <p className="truncate text-xs text-amber-700 dark:text-amber-400" title={st.err}>Не обновилось — показаны прежние данные: {st.err}</p>}
          {d?.partial && (
            <div className="flex gap-1.5 rounded-md bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-800 dark:text-amber-300">
              <AlertTriangle className="mt-px h-3.5 w-3.5 flex-shrink-0" />
              <div><b>Неполная выборка.</b> {d.notes.join(". ")}.</div>
            </div>
          )}

          {!emp || !known ? (
            <p className="text-sm text-text-muted">
              {list.busy && !employees.length ? <span className="inline-flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin" /> Собираю авторов за {days} дней по веткам…</span>
                : "Выберите сотрудника: список — справочник людей и авторы Bitbucket за последние 30 дней."}
            </p>
          ) : st.err && !d ? <Problem err={st.err} onSettings={onSettings} />
            : !d ? <p className="flex items-center gap-2 text-sm text-text-muted"><Loader2 className="h-4 w-4 animate-spin" /> Просматриваю ветки за период…</p>
            : (
              <div className={`flex min-h-0 flex-1 flex-col gap-3 transition-opacity ${st.busy ? "opacity-60" : ""}`}>
                <p className="text-[11px] text-text-muted">
                  {d.employee.name}{d.employee.logins.length ? ` (${d.employee.logins.join(", ")})` : ""} · {d.from === d.to ? dmy(d.from) : `${dmy(d.from)} — ${dmy(d.to)}`}
                  {" · "}веток просмотрено {d.scan.branches} · обновлено {ago(d.loadedAt)}
                </p>
                <div className="grid grid-cols-4 gap-2">
                  <Kpi value={d.totals.commits} label="коммитов" tone={d.totals.commits ? "text-primary" : undefined}
                    hint={d.totals.merges ? `из них merge ${d.totals.merges}` : undefined} />
                  <Kpi value={d.branches.length} label="веток" />
                  <Kpi value={d.totals.filesUnique} label="файлов" hint={d.totals.files !== d.totals.filesUnique ? `изменений ${d.totals.files}` : undefined} />
                  <Kpi value={<Lines added={d.totals.added} removed={d.totals.removed} />} label="строк"
                    hint={d.totals.counted < d.totals.countable ? `по ${d.totals.counted} из ${d.totals.countable}` : undefined} />
                </div>

                {d.branches.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 text-[11px]">
                    {d.branches.map(b => (
                      <span key={b.name} title={`${b.name}: коммитов ${b.commits}, строк +${b.added} −${b.removed}, последний ${fmtWhen(b.last)}`}
                        className="inline-flex max-w-full items-center gap-1 rounded-full bg-bg-subtle px-2 py-0.5 text-text-main">
                        <GitBranch className="h-3 w-3 flex-shrink-0 text-text-muted" />
                        <span className="truncate font-mono">{b.name}</span>
                        {b.default && <span className="text-text-muted">(осн.)</span>}
                        <b className="tabular-nums">{b.commits}</b>
                        <Lines added={b.added} removed={b.removed} />
                      </span>
                    ))}
                  </div>
                )}

                <div className="flex min-h-[120px] flex-1 flex-col">
                  {!d.commits.length ? <p className="text-xs text-text-muted">За период коммитов нет</p> : (
                    <ul className="min-h-0 flex-1 divide-y divide-border-main overflow-y-auto rounded-lg border border-border-main scrollbar-thin">
                      {d.commits.map(c => (
                        <li key={c.hash}>
                          <button type="button" onClick={() => onOpen(c.hash || c.id)}
                            title={`${c.message}\n${fmtWhen(c.date)} · ${d.repo}\nВетки: ${c.branches.join(", ")}\nЩелчок — что изменено`}
                            className="group flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-xs hover:bg-bg-subtle">
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-2">
                                <span className="flex-shrink-0 rounded bg-bg-subtle px-1.5 py-px font-mono text-[11px] text-primary">{c.id}</span>
                                {c.merge && <GitMerge className="h-3.5 w-3.5 flex-shrink-0 text-text-muted" aria-label="merge-коммит" />}
                                <span className="min-w-0 flex-1 truncate text-text-main">{c.message || "—"}</span>
                              </span>
                              <span className="mt-0.5 flex items-center gap-2 text-[11px] text-text-muted">
                                <GitBranch className="h-3 w-3 flex-shrink-0" />
                                <span className="min-w-0 truncate font-mono">{c.branches.join(", ")}</span>
                                <span className="flex-shrink-0">{c.merge ? <span title="У merge-коммита строки не считаются">merge</span> : <Lines added={c.added} removed={c.removed} />}</span>
                                {c.files !== null && <span className="flex-shrink-0">файлов {c.files}</span>}
                                <span className="ml-auto flex-shrink-0">{ago(c.date)}</span>
                              </span>
                            </span>
                            <ChevronRight className="h-3.5 w-3.5 flex-shrink-0 text-text-muted group-hover:text-primary" />
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            )}
        </div>
      )}
    </Card>
  );
}
