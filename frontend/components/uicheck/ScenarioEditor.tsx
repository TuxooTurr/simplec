"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Braces, Crosshair, Loader2, Play, Plus, Save, Settings2, Trash2, TriangleAlert } from "lucide-react";
import { Button, Modal, Select } from "@/components/ui";
import { notify } from "@/lib/notifications";
import {
  ACTIONS, createScenario, deleteScenario, emptyStep, inspectPage, inspectShotPath, needsBrowser, normalizeScenario, parseScenarioJson,
  startRun, updateScenario, validateScenario, type UiAction, type UiHealth, type UiInspect, type UiScenario,
} from "@/lib/uiCheckApi";
import AuthImage from "./AuthImage";
import StepRow, { FIELD } from "./StepRow";

/** Адрес первой страницы: первый «Открыть адрес» от базового или сам базовый. */
function startUrl(sc: UiScenario): string {
  const go = sc.steps.find(s => s.action === "goto")?.url.trim() ?? "";
  if (/^https?:\/\//.test(go)) return go;
  const base = sc.base_url.trim();
  if (!base) return "";
  try { return new URL(go.replace(/^\//, ""), base.replace(/\/?$/, "/")).toString(); } catch { return base; }
}

/**
 * Редактор сценария: шаги (действие + элемент + значение), базовый адрес, проверки и исключения.
 * Сохранение — новая версия на сервере. «Снять элементы» открывает страницу в SberBrowser и подставляет реальные
 * подписи элементов в подсказки поля «Элемент» — чтобы шаг точно попадал в нужный раздел и кнопку.
 */
export default function ScenarioEditor({ initial, warnings, health, onSaved, onDeleted, onRun, onDirtyChange }: {
  initial: UiScenario; warnings: string[]; health: UiHealth | null;
  onSaved: (sc: UiScenario) => void; onDeleted: () => void; onRun: (runId: string, name: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const [sc, setSc] = useState<UiScenario>(() => normalizeScenario(initial));
  const [dirty, setDirty] = useState(!initial.id);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);
  const [busy, setBusy] = useState<"" | "save" | "run" | "delete">("");
  const [errors, setErrors] = useState<{ save: string[]; run: string[] }>({ save: [], run: [] });
  const [inspect, setInspect] = useState<(UiInspect & { jobId: string }) | null>(null);
  const [inspecting, setInspecting] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  const [jsonText, setJsonText] = useState("");
  const [jsonErr, setJsonErr] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [bigShot, setBigShot] = useState("");
  const inspectAbort = useRef<AbortController | null>(null);
  const listId = `uicheck-el-${initial.id || "new"}`;

  useEffect(() => () => inspectAbort.current?.abort(), []);

  // Проверка формата — на сервере (та же, что при сохранении/запуске), с задержкой после правки.
  useEffect(() => {
    const t = window.setTimeout(() => { validateScenario(sc).then(setErrors, () => undefined); }, 500);
    return () => window.clearTimeout(t);
  }, [sc]);

  const stepErrors = useMemo(() => {
    const out: Record<number, string> = {};
    for (const e of new Set([...errors.save, ...errors.run])) {      // одна проблема мешает и сохранить, и запустить — показать раз
      const m = e.match(/^Шаг (\d+) \([^)]*\): (.*)$/);
      if (m) out[Number(m[1]) - 1] = out[Number(m[1]) - 1] ? `${out[Number(m[1]) - 1]} ${m[2]}` : m[2];
    }
    return out;
  }, [errors]);
  const generalErrors = [...new Set([...errors.save, ...errors.run].filter(e => !/^Шаг \d+/.test(e)))];

  const edit = (patch: Partial<UiScenario>) => { setSc(s => ({ ...s, ...patch })); setDirty(true); };
  const editStep = (i: number, f: (steps: UiScenario["steps"]) => UiScenario["steps"]) => edit({ steps: f([...sc.steps]) });

  const save = async () => {
    setBusy("save");
    try {
      const saved = sc.id ? await updateScenario(sc) : await createScenario(sc);
      setSc(normalizeScenario(saved)); setDirty(false); onSaved(saved);
      notify({ kind: "success", title: `Сценарий «${saved.name}» сохранён`, text: `Версия ${saved.version}`, silent: true });
    } catch (e) {
      notify({ kind: "error", title: "Сценарий не сохранён", text: (e as Error).message });
    } finally { setBusy(""); }
  };

  const run = async () => {
    setBusy("run");
    try {
      const { run_id } = sc.id && !dirty ? await startRun({ scenario_id: sc.id, version: sc.version }) : await startRun({ inline: sc });
      onRun(run_id, sc.name);
    } catch (e) {
      notify({ kind: "error", title: "Прогон не запущен", text: (e as Error).message });
    } finally { setBusy(""); }
  };

  const remove = async () => {
    setBusy("delete");
    try { await deleteScenario(sc.id); onDeleted(); } catch (e) {
      notify({ kind: "error", title: "Сценарий не удалён", text: (e as Error).message });
    } finally { setBusy(""); setConfirmDelete(false); }
  };

  const doInspect = async () => {
    const url = startUrl(sc);
    if (!url) { notify({ kind: "error", title: "Нет адреса", text: "Задайте базовый адрес или первый шаг «Открыть адрес»." }); return; }
    inspectAbort.current?.abort();
    const ctrl = new AbortController();
    inspectAbort.current = ctrl;
    setInspecting("Открываю страницу");
    try {
      setInspect(await inspectPage(url, { signal: ctrl.signal, onProgress: t => setInspecting(t || "Снимаю элементы") }));
    } catch (e) {
      if ((e as Error).name !== "AbortError") notify({ kind: "error", title: "Элементы не сняты", text: (e as Error).message });
    } finally { setInspecting(""); }
  };

  const openJson = () => { setJsonText(JSON.stringify(sc, null, 2)); setJsonErr(""); setJsonOpen(true); };
  const applyJson = () => {
    try {
      const next = parseScenarioJson(jsonText);
      setSc({ ...next, id: sc.id, version: sc.version, source: sc.source }); setDirty(true); setJsonOpen(false);
    } catch (e) { setJsonErr((e as Error).message); }
  };

  const addStep = (a: UiAction) => edit({ steps: [...sc.steps, emptyStep(a)] });
  // Сценарий только из запросов к API/БД браузер не требует — запуск доступен и без SberBrowser.
  const browser = needsBrowser(sc);
  const canRun = (!browser || !!health?.enabled) && errors.run.length === 0 && busy === "";
  const runTitle = browser && !health?.enabled ? (health?.reason || "Проверка UI недоступна")
    : errors.run.length ? errors.run[0] : dirty ? "Запустить текущую (несохранённую) редакцию" : `Запустить версию ${sc.version}`;
  const todo = sc.steps.filter(s => s.action === "todo").length;

  return (
    <div className="space-y-4">
      {/* Шапка */}
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-[18rem] flex-1 space-y-2">
          <input className="w-full rounded-lg border border-transparent bg-transparent px-1 text-lg font-semibold text-text-main hover:border-border-main focus:border-border-main focus:outline-none"
            value={sc.name} onChange={e => edit({ name: e.target.value })} aria-label="Название сценария" />
          <div className="flex flex-wrap gap-2 text-[11px] text-text-muted">
            {sc.id ? <span>v{sc.version}{dirty && " · изменён, не сохранён"}</span> : <span className="text-amber-700 dark:text-amber-400">новый, не сохранён</span>}
            {sc.source.kind !== "manual" && sc.source.ref && <span>· из {sc.source.kind === "zephyr" ? "Zephyr" : sc.source.kind === "requirement" ? "требований" : sc.source.kind === "openapi" ? "OpenAPI" : "импорта"} {sc.source.ref}</span>}
            {sc.author && <span>· {sc.author}</span>}
            {todo > 0 && <span className="text-amber-700 dark:text-amber-400">· заготовок: {todo}</span>}
            {!browser && sc.steps.length > 0 && <span>· без браузера (API/БД)</span>}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" icon={<Braces className="h-3.5 w-3.5" />} onClick={openJson}>JSON</Button>
          {sc.id && <Button variant="danger" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setConfirmDelete(true)}>Удалить</Button>}
          <Button variant="ghost" icon={<Save className="h-3.5 w-3.5" />} loading={busy === "save"} disabled={busy !== "" || errors.save.length > 0 || (!dirty && !!sc.id)}
            onClick={save} title={errors.save[0] ?? (sc.id ? "Сохранить как новую версию" : "Сохранить сценарий")}>Сохранить</Button>
          <Button icon={<Play className="h-3.5 w-3.5" />} loading={busy === "run"} disabled={!canRun} onClick={run} title={runTitle}>Запустить</Button>
        </div>
      </div>

      {warnings.length > 0 && (
        <div className="rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-700/50 dark:bg-amber-900/20 dark:text-amber-300">
          {warnings.map(w => <p key={w}>{w}</p>)}
        </div>
      )}
      {generalErrors.length > 0 && (
        <div className="flex gap-2 rounded-lg border border-amber-300/60 px-3 py-2 text-xs text-amber-800 dark:border-amber-700/50 dark:text-amber-300">
          <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <div>{generalErrors.map(e => <p key={e}>{e}</p>)}</div>
        </div>
      )}

      {/* Базовые параметры */}
      <div className="grid grid-cols-12 gap-3">
        <label className="col-span-6 space-y-1 text-xs text-text-muted">
          Базовый адрес стенда
          <input className={`${FIELD} font-mono`} value={sc.base_url} placeholder="https://stand.example.ru"
            onChange={e => edit({ base_url: e.target.value })} />
        </label>
        <label className="col-span-3 space-y-1 text-xs text-text-muted">
          Папка
          <input className={FIELD} value={sc.folder} placeholder="Сборки, Отчёты…" onChange={e => edit({ folder: e.target.value })} />
        </label>
        <div className="col-span-3 flex items-end gap-2">
          <Button variant="ghost" className="flex-1" icon={inspecting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Crosshair className="h-3.5 w-3.5" />}
            disabled={!health?.enabled || !!inspecting} onClick={doInspect}
            title={health?.enabled ? "Открыть стартовую страницу в браузере и взять реальные подписи элементов" : health?.reason}>
            {inspecting || "Снять элементы"}
          </Button>
          <button type="button" onClick={() => setShowSettings(v => !v)} aria-pressed={showSettings} title="Проверки и исключения"
            className={`rounded-lg border border-border-main p-2 ${showSettings ? "bg-primary/10 text-primary" : "text-text-muted hover:bg-bg-subtle"}`}>
            <Settings2 className="h-4 w-4" />
          </button>
        </div>
        <label className="col-span-12 space-y-1 text-xs text-text-muted">
          Описание
          <input className={FIELD} value={sc.description} placeholder="Что проверяет сценарий" onChange={e => edit({ description: e.target.value })} />
        </label>
      </div>

      {showSettings && <ChecksPanel sc={sc} edit={edit} />}

      {inspect && (
        <div className="flex gap-3 rounded-lg border border-border-main bg-bg-subtle/40 p-3">
          {inspect.screenshot && (
            <AuthImage path={inspectShotPath(inspect.jobId)} alt="Снятая страница" className="h-28 w-44 shrink-0 rounded border border-border-main bg-bg-card"
              onOpen={setBigShot} />
          )}
          <div className="min-w-0 flex-1 text-xs">
            <p className="text-text-main">Снято элементов: <b>{inspect.total}</b> с <span className="font-mono">{inspect.url}</span></p>
            <p className="mt-0.5 text-text-muted">Подписи подставляются в поле «Элемент» при способе поиска «Подпись». Интерактивные — первыми.</p>
            <div className="mt-2 flex max-h-24 flex-wrap gap-1 overflow-y-auto scrollbar-thin">
              {inspect.elements.filter(e => e.interactive).slice(0, 60).map(e => (
                <span key={`${e.role}:${e.name}`} className="rounded border border-border-main bg-bg-card px-1.5 py-0.5 text-[11px] text-text-main">
                  <span className="text-text-muted">{e.role}</span> {e.name}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
      <datalist id={listId}>
        {(inspect?.elements ?? []).map(e => <option key={`${e.role}:${e.name}`} value={e.name}>{e.role}</option>)}
      </datalist>

      {/* Шаги */}
      <div>
        <div className="mb-2 flex items-center gap-2">
          <h3 className="text-sm font-semibold text-text-main">Шаги</h3>
          <span className="text-xs text-text-muted">{sc.steps.length}</span>
        </div>
        <ol className="space-y-2">
          {sc.steps.map((st, i) => (
            <StepRow key={i} step={st} index={i} total={sc.steps.length} elementsListId={listId} error={stepErrors[i]}
              onChange={s => editStep(i, steps => { steps[i] = s; return steps; })}
              onMove={d => editStep(i, steps => { [steps[i], steps[i + d]] = [steps[i + d], steps[i]]; return steps; })}
              onRemove={() => editStep(i, steps => { steps.splice(i, 1); return steps; })}
              onDuplicate={() => editStep(i, steps => { steps.splice(i + 1, 0, structuredClone(steps[i])); return steps; })} />
          ))}
        </ol>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-text-muted"><Plus className="inline h-3.5 w-3.5" /> Шаг:</span>
          {ACTIONS.filter(a => a.id !== "todo").map(a => (
            <button key={a.id} type="button" onClick={() => addStep(a.id)}
              className="rounded-md border border-border-main px-2 py-0.5 text-[11px] text-text-main hover:bg-bg-subtle">{a.label}</button>
          ))}
        </div>
      </div>

      <Modal open={jsonOpen} onClose={() => setJsonOpen(false)} title="Сценарий в JSON" size="max-w-3xl" minimizable={false}
        footer={<div className="flex items-center justify-end gap-2">
          {jsonErr && <span className="mr-auto text-xs text-red-600">{jsonErr}</span>}
          <Button variant="ghost" onClick={() => setJsonOpen(false)}>Отмена</Button>
          <Button onClick={applyJson}>Применить</Button>
        </div>}>
        <textarea className={`${FIELD} h-[60vh] font-mono`} value={jsonText} onChange={e => setJsonText(e.target.value)} spellCheck={false} aria-label="JSON сценария" />
      </Modal>
      <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title="Удалить сценарий?" minimizable={false}
        footer={<div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={() => setConfirmDelete(false)}>Отмена</Button>
          <Button variant="danger" loading={busy === "delete"} onClick={remove}>Удалить</Button>
        </div>}>
        <p className="text-sm text-text-main">«{sc.name}» и все его версии будут удалены. Прошлые прогоны и их отчёты останутся.</p>
      </Modal>
      <Modal open={!!bigShot} onClose={() => setBigShot("")} title="Снятая страница" size="max-w-5xl" minimizable={false}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        {bigShot && <img src={bigShot} alt="Снятая страница" className="w-full rounded border border-border-main" />}
      </Modal>
    </div>
  );
}

function ChecksPanel({ sc, edit }: { sc: UiScenario; edit: (p: Partial<UiScenario>) => void }) {
  const c = sc.checks;
  const setC = (p: Partial<UiScenario["checks"]>) => edit({ checks: { ...c, ...p } });
  const level = (l: string, on: boolean) => setC({ console_levels_fail: on ? [...new Set([...c.console_levels_fail, l])] : c.console_levels_fail.filter(x => x !== l) });
  return (
    <div className="grid grid-cols-12 gap-3 rounded-lg border border-border-main p-3 text-xs text-text-muted">
      <div className="col-span-4 space-y-1.5">
        <p className="font-medium text-text-main">Что считать находкой</p>
        {["error", "warn"].map(l => (
          <label key={l} className="flex items-center gap-1.5">
            <input type="checkbox" checked={c.console_levels_fail.includes(l)} onChange={e => level(l, e.target.checked)} />
            консоль: {l === "error" ? "ошибки" : "предупреждения"}
          </label>
        ))}
        <label className="flex items-center gap-1.5">
          сеть: HTTP-статус от
          <input type="number" min={300} max={600} className={`${FIELD} w-16`} value={c.network_status_fail_min}
            onChange={e => setC({ network_status_fail_min: Math.max(300, Math.min(600, Number(e.target.value) || 400)) })} />
        </label>
        <label className="flex items-center gap-1.5">
          <input type="checkbox" checked={c.network_failed_fail} onChange={e => setC({ network_failed_fail: e.target.checked })} />
          запрос без ответа (сеть, TLS, CORS)
        </label>
        <label className="flex items-center gap-1.5">
          минимум узлов на странице
          <input type="number" min={0} max={10000} className={`${FIELD} w-16`} value={c.dom_min_nodes}
            onChange={e => setC({ dom_min_nodes: Math.max(0, Number(e.target.value) || 0) })} />
        </label>
      </div>
      <label className="col-span-5 space-y-1">
        <span className="font-medium text-text-main">Исключения</span> — по строке; совпадение в тексте или адресе уходит в «Ignored» и вердикт не меняет
        <textarea className={`${FIELD} h-24 font-mono`} value={sc.ignore.join("\n")}
          onChange={e => edit({ ignore: e.target.value.split("\n") })} placeholder={"favicon\nmetrics.example.ru"} />
      </label>
      <div className="col-span-3 space-y-2">
        <p className="font-medium text-text-main">Прогон</p>
        <Select sm value={sc.on_fail} onChange={v => edit({ on_fail: v as UiScenario["on_fail"] })} aria-label="При провале шага">
          <option value="stop">Шаг провален — остановиться</option>
          <option value="continue">Шаг провален — продолжать</option>
        </Select>
        <div className="flex items-center gap-1">
          окно
          <input type="number" className={`${FIELD} w-16`} value={sc.viewport.width} aria-label="Ширина окна"
            onChange={e => edit({ viewport: { ...sc.viewport, width: Number(e.target.value) || 1440 } })} />×
          <input type="number" className={`${FIELD} w-16`} value={sc.viewport.height} aria-label="Высота окна"
            onChange={e => edit({ viewport: { ...sc.viewport, height: Number(e.target.value) || 900 } })} />
        </div>
      </div>
    </div>
  );
}
