"use client";

import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, FileText, Folder, FolderOpen, Loader2, Search } from "lucide-react";
import { listReqFolders, listRequirements, type ReqFolder, type Requirement } from "@/lib/api";
import { liveLists, loadState, projectKeyOfIssue, type Issue, type ToolState } from "@/lib/jiraTool";
import { issuesByKeys } from "@/lib/jiraToolApi";
import { issueCache } from "@/lib/jiraToolCache";
import { dataFolderPath, type TaskDoc, type TaskPick } from "@/lib/taskModel";

const LAST_LIST_KEY = "st_jira_last_list";

/**
 * Вкладка «Из списка задач»: слева списки Jira tool как папки, справа задачи выбранной папки в том же порядке,
 * что в Jira tool, с поиском и галочками. Отметка сразу меняет набор задач формы (`onPick`), отмеченные в разных
 * папках копятся вместе. У задачи видно привязанные требования; нет требований — генерация пойдёт по описанию.
 */
export default function TaskPicker({ picked, feature, onPick }: {
  picked: TaskPick[];
  /** Общая фича формы — показывается в подвале как фича имён кейсов. */
  feature: string;
  onPick: (tasks: TaskPick[]) => void;
}) {
  const [state, setState] = useState<ToolState | null>(null);
  const [listId, setListId] = useState("");
  const [docs, setDocs] = useState<Requirement[]>([]);
  const [folders, setFolders] = useState<ReqFolder[]>([]);
  const [issues, setIssues] = useState<Record<string, Issue>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");

  useEffect(() => {
    const s = loadState();
    setState(s);
    setIssues({ ...issueCache().issues, ...Object.fromEntries(s.created.map(i => [i.key, i])) });
    let last: string | null = null;
    try { last = localStorage.getItem(LAST_LIST_KEY); } catch { /* приватный режим */ }
    const live = liveLists(s);
    setListId(live.find(l => l.id === last)?.id ?? live[0]?.id ?? "");
    Promise.all([listRequirements(), listReqFolders()]).then(([d, f]) => { setDocs(d); setFolders(f); }, e => setErr((e as Error).message));
  }, []);

  const lists = useMemo(() => (state ? liveLists(state) : []), [state]);
  const list = lists.find(l => l.id === listId);
  const drafts = useMemo(() => new Set(state?.created.map(i => i.key) ?? []), [state]);
  const sel = useMemo(() => new Set(picked.map(t => t.key)), [picked]);

  // Задач нет в кэше Jira tool (раздел не открывали) — подгружаем темы и описания.
  useEffect(() => {
    if (!list) return;
    const need = list.keys.filter(k => !issues[k] && !drafts.has(k));
    if (!need.length) return;
    setBusy(true);
    issuesByKeys(need)
      .then(r => { setIssues(cur => ({ ...cur, ...Object.fromEntries(r.issues.map(i => [i.key, i])) })); setErr(""); },
        e => setErr(`Jira не ответила — темы задач не подтянулись: ${(e as Error).message}`))
      .finally(() => setBusy(false));
  }, [listId, list?.keys.length]);   // eslint-disable-line react-hooks/exhaustive-deps

  const pathOf = (r: Requirement) => dataFolderPath(folders, r.folder_id);
  const docsOf = (key: string): Requirement[] => (state?.reqLinks[key] ?? []).map(id => docs.find(d => d.id === id)).filter((d): d is Requirement => !!d);

  // Порядок — как в списке Jira tool; номер строки — место задачи в списке, поиск его не сбивает.
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (list?.keys ?? []).filter(k => !drafts.has(k)).map((k, i) => ({ k, n: i + 1 })).filter(({ k }) => {
      const summary = String(issues[k]?.fields.summary ?? "");
      return !needle || k.toLowerCase().includes(needle) || summary.toLowerCase().includes(needle);
    });
  }, [list, issues, q, drafts]);

  const pick = (key: string): TaskPick => {
    const f = issues[key]?.fields ?? {};
    const linked: TaskDoc[] = docsOf(key).map(d => ({ id: d.id, name: d.name, feature: d.feature, text: d.text || d.qa_doc, dataPath: pathOf(d), version: d.version ?? 1, versions: d.versions, releases: d.release_pages }));
    return {
      key, summary: String(f.summary ?? ""), type: String(f.issuetype ?? ""), project: projectKeyOfIssue(key),
      description: String(f.description ?? ""), docs: linked, microservices: state?.msLinks[key], dataPath: linked.find(d => d.dataPath.length)?.dataPath ?? [],
    };
  };
  const setKeys = (keys: string[], on: boolean) => {
    const keep = picked.filter(t => on || !keys.includes(t.key));
    onPick(on ? [...keep, ...keys.filter(k => !sel.has(k)).map(pick)] : keep);
  };
  const allOn = rows.length > 0 && rows.every(r => sel.has(r.k));
  const chooseList = (id: string) => {
    setListId(id);
    try { localStorage.setItem(LAST_LIST_KEY, id); } catch { /* приватный режим */ }
  };

  if (!state) return null;
  if (!lists.length) return <p className="text-sm text-text-muted">В Jira tool нет списков в работе — создайте список и добавьте задачи.</p>;

  return (
    <div className="overflow-hidden rounded-lg border border-border-main">
      <div className="grid grid-cols-[150px_minmax(0,1fr)]">
        <nav aria-label="Списки Jira tool" className="border-r border-border-main bg-bg-subtle/60 p-2">
          <p className="mb-1.5 px-1.5 text-[10px] font-semibold uppercase tracking-wide text-text-muted">Списки Jira tool</p>
          <ul className="space-y-0.5">
            {lists.map(l => {
              const on = l.id === listId;
              const count = l.keys.filter(k => !drafts.has(k)).length;
              const chosen = l.keys.filter(k => sel.has(k)).length;
              return (
                <li key={l.id}>
                  <button type="button" onClick={() => chooseList(l.id)} aria-current={on ? "true" : undefined}
                    className={`flex w-full items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-sm ${on ? "bg-bg-card font-medium text-primary shadow-sm" : "text-text-main hover:bg-bg-card/70"}`}>
                    {on ? <FolderOpen className="h-4 w-4 flex-shrink-0" /> : <Folder className="h-4 w-4 flex-shrink-0 text-text-muted" />}
                    <span className="min-w-0 flex-1 truncate" title={l.name}>{l.name}</span>
                    <span className={`flex-shrink-0 text-[11px] ${chosen ? "text-primary" : "text-text-muted"}`} title={chosen ? `Отмечено ${chosen} из ${count}` : undefined}>
                      {chosen ? `${chosen}/${count}` : count}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="min-w-0 p-2.5">
          <p className="mb-2 truncate text-sm">
            <b className="font-semibold text-text-main">{list?.name}</b>
            <span className="text-xs text-text-muted"> · {rows.length} задач, порядок как в Jira tool</span>
          </p>
          <div className="mb-2 flex items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
              <input value={q} onChange={e => setQ(e.target.value)} placeholder="Номер или тема" aria-label="Поиск задачи"
                className="w-full rounded-lg border border-border-main bg-[var(--color-input-bg)] py-1.5 pl-8 pr-2 text-sm text-text-main focus:outline-none focus:ring-2 focus:ring-primary/30" />
            </div>
            <label className="inline-flex flex-shrink-0 cursor-pointer select-none items-center gap-1.5 text-xs text-text-main">
              <input type="checkbox" checked={allOn} disabled={!rows.length} onChange={() => setKeys(rows.map(r => r.k), !allOn)} /> Все
            </label>
            {busy && <Loader2 className="h-3.5 w-3.5 flex-shrink-0 animate-spin text-text-muted" aria-label="Загружаю задачи" />}
          </div>
          {err && <p className="mb-2 text-xs text-amber-700 dark:text-amber-400">{err}</p>}
          <div className="max-h-[340px] overflow-y-auto scrollbar-thin">
            {!rows.length ? <p className="p-4 text-center text-sm text-text-muted">{busy ? "Загружаю задачи…" : q.trim() ? "Ничего не найдено" : "В списке нет задач"}</p> : (
              <ul className="divide-y divide-border-main">
                {rows.map(({ k, n }) => {
                  const f = issues[k]?.fields, linked = docsOf(k);
                  return (
                    <li key={k}>
                      <label className={`flex cursor-pointer items-start gap-2 rounded-md px-1.5 py-1.5 text-sm hover:bg-bg-subtle ${sel.has(k) ? "bg-primary/5" : ""}`}>
                        <input type="checkbox" className="mt-1" checked={sel.has(k)} onChange={() => setKeys([k], !sel.has(k))} aria-label={`Выбрать ${k}`} />
                        <span className="mt-px w-5 flex-shrink-0 text-right text-[11px] tabular-nums text-text-muted">{n}</span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-baseline gap-2">
                            <span className="flex-shrink-0 font-mono text-xs text-primary">{k}</span>
                            <span className="truncate text-text-main" title={String(f?.summary ?? "")}>{String(f?.summary ?? "")}</span>
                          </span>
                          {linked.length ? (
                            <span className="mt-0.5 flex min-w-0 items-center gap-1 text-[11px] text-text-muted">
                              <FileText className="h-3 w-3 flex-shrink-0" />
                              <span className="truncate">{linked.map(d => d.name).join(", ")}</span>
                            </span>
                          ) : (
                            <span className="mt-0.5 flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-400">
                              <AlertTriangle className="h-3 w-3 flex-shrink-0" />
                              {String(f?.description ?? "").trim() ? "Нет требований — генерация пойдёт по описанию задачи" : "Нет ни требований, ни описания — генерировать не из чего"}
                            </span>
                          )}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border-main bg-bg-subtle/40 px-3 py-2 text-xs text-text-muted">
        <span>Выбрано: <b className="font-semibold text-text-main">{picked.length}</b></span>
        <span className="min-w-0">Фича в именах кейсов: {feature.trim()
          ? <b className="font-medium text-text-main">{feature.trim()}</b>
          : <span className="text-amber-700 dark:text-amber-400">впишите в поле «Фича» или у задачи ниже</span>}</span>
      </div>
    </div>
  );
}
