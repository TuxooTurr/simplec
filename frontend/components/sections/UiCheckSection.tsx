"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Info, KeyRound, ListChecks, Loader2, MonitorCheck, Plus, Search, Trash2, TriangleAlert } from "lucide-react";
import { Button, Modal, Tabs } from "@/components/ui";
import { usePanelRefresh } from "@/components/ui/RefreshButton";
import NewScenarioForm from "@/components/uicheck/NewScenarioForm";
import RunView, { VERDICT_STYLE } from "@/components/uicheck/RunView";
import ScenarioEditor from "@/components/uicheck/ScenarioEditor";
import UiCheckSettingsModal from "@/components/settings/UiCheckSettingsModal";
import { useWorkspace } from "@/contexts/WorkspaceContext";
import { openForm } from "@/lib/backgroundForms";
import { notify } from "@/lib/notifications";
import {
  deleteRun, getHealth, getRun, getScenario, listRuns, listScenarios,
  type UiHealth, type UiRun, type UiScenario, type UiScenarioSummary,
} from "@/lib/uiCheckApi";
import { takeDrafts, useDraftInbox, useScenariosVersion, useUiRuns, watchUiRun } from "@/lib/uiCheckWatch";

type Editing = { scenario: UiScenario; warnings: string[]; key: number };
const fmtWhen = (iso: string) => (iso ? new Date(iso).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—");

/**
 * «Проверка UI» (рабочее название) — smoke-проверки интерфейсов и поиск ошибок API-методов в SberBrowser
 * через локальный MCP sberbro-devtools. Сценарии составляются вручную по шагам или черновиком из Zephyr / требований,
 * прогоны идут на сервере в фоне; итог — вердикт PASS / FAIL / BLOCKED с находками (сеть, консоль, шаги) и скриншотами.
 * Если браузер/MCP недоступен — сценарии всё равно можно составлять; запуск выключен, причина — в плашке.
 */
export default function UiCheckSection() {
  const { provider } = useWorkspace();
  const [tab, setTab] = useState<"scenarios" | "runs">("scenarios");
  const [health, setHealth] = useState<UiHealth | null>(null);
  const [healthErr, setHealthErr] = useState("");
  const [list, setList] = useState<UiScenarioSummary[] | null>(null);
  const [listErr, setListErr] = useState("");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Editing | null>(null);
  const [loadingId, setLoadingId] = useState("");
  const [runs, setRuns] = useState<UiRun[] | null>(null);
  const [runsErr, setRunsErr] = useState("");
  const [runId, setRunId] = useState("");
  const [runDetail, setRunDetail] = useState<UiRun | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<(() => void) | null>(null);
  const [confirmDeleteRun, setConfirmDeleteRun] = useState<UiRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [connOpen, setConnOpen] = useState(false);
  const scenariosVersion = useScenariosVersion();
  const dirtyRef = useRef(false);
  const nonce = useRef(0);
  const live = useUiRuns();
  const inbox = useDraftInbox();

  const loadHealth = useCallback(() => getHealth().then(h => { setHealth(h); setHealthErr(""); }, e => setHealthErr((e as Error).message)), []);
  // Ошибка обновления не стирает последние данные: список остаётся, причина — строкой.
  const loadList = useCallback(() => listScenarios().then(l => { setList(l); setListErr(""); }, e => setListErr((e as Error).message)), []);
  const loadRuns = useCallback(() => listRuns().then(r => { setRuns(r); setRunsErr(""); }, e => setRunsErr((e as Error).message)), []);
  const refresh = useCallback(() => {
    setBusy(true);
    Promise.allSettled([loadHealth(), loadList(), loadRuns()]).finally(() => setBusy(false));
  }, [loadHealth, loadList, loadRuns]);
  usePanelRefresh(refresh, { busy, title: "Обновить сценарии и прогоны" });

  useEffect(() => {
    refresh();
    const q = new URLSearchParams(window.location.search).get("run");
    if (q) { setTab("runs"); setRunId(q); }
  }, [refresh]);

  // Форма «Из OpenAPI» сохранила несколько сценариев — перечитать список.
  useEffect(() => { if (scenariosVersion) loadList(); }, [scenariosVersion, loadList]);

  // Заменить открытый сценарий — с вопросом, если в нём несохранённые правки.
  const guard = useCallback((action: () => void) => {
    if (dirtyRef.current) setPendingSwitch(() => action);
    else action();
  }, []);
  const openEditor = useCallback((scenario: UiScenario, warnings: string[] = []) => {
    nonce.current += 1;
    dirtyRef.current = !scenario.id;
    setEditing({ scenario, warnings, key: nonce.current });
    setTab("scenarios");
  }, []);

  // Готовые черновики из формы «Новый сценарий» (могли прийти, пока раздел был закрыт).
  useEffect(() => {
    if (!inbox.length) return;
    const drafts = takeDrafts();
    const last = drafts[drafts.length - 1];
    if (last) guard(() => openEditor(last.scenario, last.warnings));
  }, [inbox, guard, openEditor]);

  const select = (id: string) => guard(async () => {
    setLoadingId(id);
    try { openEditor(await getScenario(id)); } catch (e) {
      notify({ kind: "error", title: "Сценарий не открыт", text: (e as Error).message });
    } finally { setLoadingId(""); }
  });

  // Выбранный прогон: живой — из слежения, завершённый — с отчётом с сервера.
  useEffect(() => {
    if (!runId) { setRunDetail(null); return; }
    let alive = true;
    getRun(runId).then(r => {
      if (!alive) return;
      setRunDetail(r);
      if (r.status === "running" || r.status === "queued") watchUiRun(r.run_id, r.scenario_name);
    }, e => alive && notify({ kind: "error", title: "Прогон не загружен", text: (e as Error).message }));
    return () => { alive = false; };
  }, [runId]);
  useEffect(() => {
    const r = runId ? live[runId] : undefined;
    if (!r) return;
    setRunDetail(r);
    if (r.status !== "running" && r.status !== "queued") { loadRuns(); loadHealth(); }
  }, [live, runId, loadRuns, loadHealth]);

  const onRun = (id: string, name: string) => {
    watchUiRun(id, name);
    setRunId(id);
    setTab("runs");
    loadRuns();
    loadHealth();
  };

  const newScenario = () => openForm(control => <NewScenarioForm control={control} health={health} provider={provider} />);

  const removeRun = async (r: UiRun) => {
    try {
      await deleteRun(r.run_id);
      if (runId === r.run_id) setRunId("");
      loadRuns();
    } catch (e) { notify({ kind: "error", title: "Прогон не удалён", text: (e as Error).message }); }
    setConfirmDeleteRun(null);
  };

  const folders = useMemo(() => {
    const q = query.trim().toLowerCase();
    const items = (list ?? []).filter(s => !q || `${s.name} ${s.folder} ${s.description} ${s.source?.ref ?? ""}`.toLowerCase().includes(q));
    const map = new Map<string, UiScenarioSummary[]>();
    for (const s of items) map.set(s.folder || "", [...(map.get(s.folder || "") ?? []), s]);
    return [...map.entries()];
  }, [list, query]);

  const runRows = (runs ?? []).map(r => (live[r.run_id] ? { ...r, ...live[r.run_id] } : r));

  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b border-border-main px-6 py-3">
        <Tabs variant="pills" active={tab} onChange={id => setTab(id as "scenarios" | "runs")} tabs={[
          { id: "scenarios", label: "Сценарии", icon: <ListChecks className="h-3.5 w-3.5" /> },
          { id: "runs", label: "Прогоны", icon: <MonitorCheck className="h-3.5 w-3.5" /> },
        ]} />
        {health?.busy && (
          <span className="flex items-center gap-1.5 text-xs text-text-muted">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Браузер занят: {health.busy.label}{health.busy.owner && ` (${health.busy.owner})`}
          </span>
        )}
        <span className="flex-1" />
        <Button variant="ghost" icon={<KeyRound className="h-3.5 w-3.5" />} onClick={() => setConnOpen(true)}
          title="Подключение к стенду: через браузер или по сертификату и паролю">
          Подключение{health?.auth && <span className="ml-1 text-text-muted">· {health.auth.method === "cert_password" ? (health.auth.ready ? "сертификат" : "нет сертификата") : "браузер"}</span>}
        </Button>
        <Button icon={<Plus className="h-3.5 w-3.5" />} onClick={newScenario}>Новый сценарий</Button>
      </div>

      {health && !health.enabled && (
        <div className="mx-6 mt-4 flex gap-2 rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-700/50 dark:bg-amber-900/20 dark:text-amber-300">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <div>
            <p className="font-medium">Запуск недоступен: {health.reason}</p>
            <p>Сценарии можно составлять и сохранять — прогон заработает на машине с SberBrowser и расширением sberbro-devtools.</p>
          </div>
        </div>
      )}
      {health?.demo && (
        <div className="mx-6 mt-4 flex items-center gap-2 rounded-lg border border-border-main px-3 py-2 text-xs text-text-muted">
          <Info className="h-4 w-4 shrink-0" /> {health.reason} Демо-сайт: главная, «Сборки» с поиском и «Отчёты» с ошибкой API.
        </div>
      )}
      {healthErr && !health && <p className="mx-6 mt-4 text-xs text-red-600">Состояние раздела не получено: {healthErr}</p>}

      {/* Обе вкладки смонтированы: переход на «Прогоны» не теряет несохранённые правки редактора. */}
      <div className={tab === "scenarios" ? "flex min-h-0 flex-1" : "hidden"}>
          <aside className="flex w-72 shrink-0 flex-col border-r border-border-main">
            <div className="p-3">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-text-muted" />
                <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Поиск сценария" aria-label="Поиск сценария"
                  className="w-full rounded-lg border border-border-main bg-bg-card py-1.5 pl-7 pr-2 text-xs text-text-main focus:outline-none focus:ring-2 focus:ring-primary/30" />
              </div>
              {listErr && <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-400">Список не обновлён: {listErr}</p>}
            </div>
            <div className="flex-1 overflow-y-auto px-2 pb-3 scrollbar-thin">
              {!list ? <p className="flex items-center gap-1.5 px-2 text-xs text-text-muted"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Загружаю…</p>
                : folders.length === 0 ? <p className="px-2 text-xs text-text-muted">{query ? "Ничего не найдено." : "Сценариев пока нет — создайте первый."}</p>
                : folders.map(([folder, items]) => (
                  <div key={folder} className="mb-2">
                    {folder && <p className="px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wide text-text-muted">{folder}</p>}
                    {items.map(s => {
                      const active = editing?.scenario.id === s.id;
                      return (
                        <button key={s.id} type="button" onClick={() => select(s.id)}
                          className={`mb-0.5 w-full rounded-lg px-2 py-1.5 text-left ${active ? "bg-primary/10" : "hover:bg-bg-subtle"}`}>
                          <span className={`flex items-center gap-1.5 text-xs ${active ? "font-semibold text-primary" : "text-text-main"}`}>
                            {loadingId === s.id && <Loader2 className="h-3 w-3 animate-spin" />}
                            <span className="truncate">{s.name}</span>
                          </span>
                          <span className="block truncate text-[10px] text-text-muted">
                            v{s.version} · шагов {s.steps}{s.todo ? ` · заготовок ${s.todo}` : ""}{s.source?.ref ? ` · ${s.source.ref}` : ""}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))}
            </div>
          </aside>
          <div className="min-w-0 flex-1 overflow-y-auto p-6 scrollbar-thin">
            {editing ? (
              <ScenarioEditor key={editing.key} initial={editing.scenario} warnings={editing.warnings} health={health}
                onDirtyChange={d => { dirtyRef.current = d; }}
                onSaved={sc => { dirtyRef.current = false; setEditing(e => (e ? { ...e, scenario: sc, warnings: [] } : e)); loadList(); }}
                onDeleted={() => { dirtyRef.current = false; setEditing(null); loadList(); }}
                onRun={onRun} />
            ) : (
              <div className="max-w-xl space-y-2 text-sm text-text-muted">
                <p className="font-medium text-text-main">Выберите сценарий слева или создайте новый.</p>
                <p>Сценарий — шаги в браузере: открыть адрес, нажать, ввести, дождаться текста, проверить. Элемент задаётся подписью,
                  data-testid, CSS или XPath; «Снять элементы» подставит реальные подписи со страницы стенда.</p>
                <p>Черновик можно составить из тест-кейса Zephyr, документа требований или описания словами — ИИ только предлагает шаги,
                  прогон всегда исполняет сохранённый сценарий без модели.</p>
              </div>
            )}
          </div>
      </div>
      <div className={tab === "runs" ? "flex min-h-0 flex-1" : "hidden"}>
          <aside className="w-96 shrink-0 overflow-y-auto border-r border-border-main p-3 scrollbar-thin">
            {runsErr && <p className="mb-2 text-[11px] text-amber-700 dark:text-amber-400">История не обновлена: {runsErr}</p>}
            {!runs ? <p className="flex items-center gap-1.5 text-xs text-text-muted"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Загружаю…</p>
              : runRows.length === 0 ? <p className="text-xs text-text-muted">Прогонов пока нет.</p>
              : runRows.map(r => {
                const running = r.status === "running" || r.status === "queued";
                const verdict = (r.report?.status ?? r.verdict) || "";
                const style = verdict ? VERDICT_STYLE[verdict as keyof typeof VERDICT_STYLE] : null;
                return (
                  <div key={r.run_id} className={`group mb-1 flex items-center gap-2 rounded-lg px-2 py-1.5 ${runId === r.run_id ? "bg-primary/10" : "hover:bg-bg-subtle"}`}>
                    <button type="button" onClick={() => setRunId(r.run_id)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
                      {running ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
                        : <span className={`shrink-0 rounded border px-1 py-0.5 text-[10px] font-semibold ${style?.cls ?? "border-border-main text-text-muted"}`}>
                          {r.status === "cancelled" ? "ОТМЕНА" : verdict || "—"}</span>}
                      <span className="min-w-0">
                        <span className="block truncate text-xs text-text-main">{r.scenario_name}</span>
                        <span className="block truncate text-[10px] text-text-muted">
                          {fmtWhen(r.started_at)} · {r.owner || "—"}{running ? ` · ${r.progress ?? 0}%` : r.duration_s != null ? ` · ${r.duration_s} с` : ""}
                          {!running && r.problems ? ` · находок ${r.problems}` : ""}
                        </span>
                      </span>
                    </button>
                    {!running && (
                      <button type="button" onClick={() => setConfirmDeleteRun(r)} title="Удалить прогон" aria-label="Удалить прогон"
                        className="rounded p-1 text-text-muted opacity-0 hover:text-red-600 group-hover:opacity-100 focus:opacity-100"><Trash2 className="h-3.5 w-3.5" /></button>
                    )}
                  </div>
                );
              })}
          </aside>
          <div className="min-w-0 flex-1 overflow-y-auto p-6 scrollbar-thin">
            {runDetail ? <RunView run={runDetail} /> : <p className="text-sm text-text-muted">Выберите прогон слева.</p>}
          </div>
      </div>

      <UiCheckSettingsModal open={connOpen} onClose={() => setConnOpen(false)} onChanged={loadHealth} />
      <Modal open={!!pendingSwitch} onClose={() => setPendingSwitch(null)} title="Несохранённые изменения" minimizable={false}
        footer={<div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setPendingSwitch(null)}>Остаться</Button>
          <Button variant="danger" onClick={() => { const go = pendingSwitch; setPendingSwitch(null); dirtyRef.current = false; go?.(); }}>Не сохранять</Button>
        </div>}>
        <p className="text-sm text-text-main">В открытом сценарии есть несохранённые правки. Открыть другой и потерять их?</p>
      </Modal>
      <Modal open={!!confirmDeleteRun} onClose={() => setConfirmDeleteRun(null)} title="Удалить прогон?" minimizable={false}
        footer={<div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirmDeleteRun(null)}>Отмена</Button>
          <Button variant="danger" onClick={() => confirmDeleteRun && removeRun(confirmDeleteRun)}>Удалить</Button>
        </div>}>
        <p className="text-sm text-text-main">Отчёт, журналы и скриншоты прогона «{confirmDeleteRun?.scenario_name}» будут удалены без возможности восстановления.</p>
      </Modal>
    </div>
  );
}
