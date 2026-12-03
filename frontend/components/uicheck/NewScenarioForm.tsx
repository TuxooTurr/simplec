"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileJson, FlaskConical, Loader2, Minus, PencilLine, ScrollText, Sparkles } from "lucide-react";
import { FORM_DOCK_ID } from "@/components/FormHost";
import { Button, Modal, Select, Tabs } from "@/components/ui";
import { listRequirements, type Requirement } from "@/lib/api";
import type { FormControl } from "@/lib/backgroundForms";
import { notify, onPage } from "@/lib/notifications";
import {
  emptyScenario, inspectPage, makeDraft, parseScenarioJson, presetScenario, type DraftRequest, type UiDraft, type UiHealth,
} from "@/lib/uiCheckApi";
import { UI_CHECK_PATH, pushDraft } from "@/lib/uiCheckWatch";
import { FIELD } from "./StepRow";

type Mode = "manual" | "zephyr" | "requirement" | "text" | "import";
const TABS = [
  { id: "manual", label: "Вручную", icon: <PencilLine className="h-3.5 w-3.5" /> },
  { id: "zephyr", label: "Из Zephyr", icon: <FlaskConical className="h-3.5 w-3.5" /> },
  { id: "requirement", label: "Из требований", icon: <ScrollText className="h-3.5 w-3.5" /> },
  { id: "text", label: "По описанию", icon: <Sparkles className="h-3.5 w-3.5" /> },
  { id: "import", label: "Импорт JSON", icon: <FileJson className="h-3.5 w-3.5" /> },
];

/**
 * Новый сценарий: вручную (пустой или пресет «smoke URL»), из тест-кейса Zephyr, из документа требований («Данные»),
 * по текстовому описанию или импортом JSON. ИИ составляет только черновик — шаги потом правятся в редакторе.
 * Форма открывается через openForm: черновик продолжает составляться, если уйти из раздела; готовый — в pushDraft().
 */
export default function NewScenarioForm({ control, health, provider }: { control: FormControl; health: UiHealth | null; provider: string }) {
  const [mode, setMode] = useState<Mode>("manual");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [zKey, setZKey] = useState("");
  const [useAi, setUseAi] = useState(true);
  const [reqId, setReqId] = useState("");
  const [reqs, setReqs] = useState<Requirement[] | null>(null);
  const [reqErr, setReqErr] = useState("");
  const [text, setText] = useState("");
  const [hints, setHints] = useState("");
  const [withElements, setWithElements] = useState(false);
  const [jsonText, setJsonText] = useState("");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const abort = useRef<AbortController | null>(null);
  const minimizedRef = useRef(control.minimized);
  minimizedRef.current = control.minimized;

  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    if (mode !== "requirement" || reqs) return;
    listRequirements().then(r => setReqs(r), e => setReqErr((e as Error).message));
  }, [mode, reqs]);

  const deliver = (d: UiDraft) => {
    pushDraft(d);
    if (minimizedRef.current || !onPage(UI_CHECK_PATH)) {
      notify({ kind: "success", title: `Черновик «${d.scenario.name}» готов`, text: "Откройте раздел, проверьте шаги и сохраните.",
        links: [{ label: "Открыть", href: UI_CHECK_PATH }] });
    }
    control.close();
  };

  const run = async () => {
    setErr("");
    if (mode === "manual") {
      if (url.trim()) {
        try { deliver({ scenario: await presetScenario(url.trim(), name.trim()), warnings: [] }); } catch (e) { setErr((e as Error).message); }
      } else {
        deliver({ scenario: { ...emptyScenario(name.trim() || "Новый сценарий"), base_url: baseUrl.trim() }, warnings: [] });
      }
      return;
    }
    if (mode === "import") {
      try { deliver({ scenario: parseScenarioJson(jsonText), warnings: [] }); } catch (e) { setErr(`JSON не разобран: ${(e as Error).message}`); }
      return;
    }
    const ctrl = new AbortController();
    abort.current = ctrl;
    try {
      let elements: DraftRequest["elements"] = [];
      const warnings: string[] = [];
      if (withElements && baseUrl.trim()) {
        setBusy("Снимаю элементы стартовой страницы");
        try {
          const ins = await inspectPage(baseUrl.trim(), { signal: ctrl.signal });
          elements = ins.elements.map(e => ({ role: e.role, name: e.name }));
        } catch (e) {
          if ((e as Error).name === "AbortError") throw e;
          warnings.push(`Элементы страницы не сняты (${(e as Error).message}) — подписи в черновике предположительные.`);
        }
      }
      setBusy(mode === "zephyr" && !useAi ? "Читаю кейс из Zephyr" : "Составляю черновик");
      const d = await makeDraft({
        source: mode, ref: mode === "zephyr" ? zKey.trim() : mode === "requirement" ? reqId : "",
        project: mode === "zephyr" ? zKey.trim().replace(/-T?\d+$/i, "") : "", text, base_url: baseUrl.trim(), hints,
        provider, use_ai: mode !== "zephyr" || useAi, elements,
      }, { signal: ctrl.signal, onProgress: t => t && setBusy(t) });
      deliver({ ...d, warnings: [...warnings, ...d.warnings] });
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setErr((e as Error).message);
      if (minimizedRef.current) notify({ kind: "error", title: "Черновик не составлен", text: (e as Error).message });
    } finally { setBusy(""); }
  };

  const ready = mode === "manual" ? true : mode === "zephyr" ? /^[A-Z][A-Z0-9_]*-T?\d+$/i.test(zKey.trim())
    : mode === "requirement" ? !!reqId : mode === "text" ? text.trim().length > 10 : jsonText.trim().length > 2;
  const aiMode = mode === "requirement" || mode === "text" || (mode === "zephyr" && useAi);

  const dock = typeof document !== "undefined" ? document.getElementById(FORM_DOCK_ID) : null;
  if (control.minimized) {
    return dock ? createPortal(
      <button type="button" onClick={control.restore}
        className="flex items-center gap-2 rounded-lg border border-border-main bg-bg-card px-3 py-2 text-xs text-text-main shadow-lg hover:bg-bg-subtle">
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" /> : <Sparkles className="h-3.5 w-3.5 text-primary" />}
        Новый сценарий{busy && ` — ${busy}`}
      </button>, dock) : null;
  }

  return (
    <Modal open onClose={() => { abort.current?.abort(); control.close(); }} title="Новый сценарий проверки UI" size="max-w-2xl" minimizable={false}
      headerExtra={<button type="button" onClick={control.minimize} title="Свернуть — черновик продолжит составляться" aria-label="Свернуть"
        className="rounded-md p-1 text-text-muted hover:bg-bg-subtle hover:text-text-main"><Minus className="h-4 w-4" /></button>}
      footer={<div className="flex items-center justify-end gap-2">
        {err && <span className="mr-auto max-w-md text-xs text-red-600 dark:text-red-400">{err}</span>}
        {busy && <span className="mr-auto flex items-center gap-1.5 text-xs text-text-muted"><Loader2 className="h-3.5 w-3.5 animate-spin" /> {busy}</span>}
        {busy
          ? <Button variant="ghost" onClick={() => abort.current?.abort()}>Остановить</Button>
          : <Button variant="ghost" onClick={control.close}>Отмена</Button>}
        <Button disabled={!ready || !!busy} onClick={run} icon={aiMode ? <Sparkles className="h-3.5 w-3.5" /> : undefined}>
          {aiMode ? "Составить черновик" : "Создать"}
        </Button>
      </div>}>
      <div className="space-y-4">
        <Tabs tabs={TABS} active={mode} onChange={id => { setMode(id as Mode); setErr(""); }} variant="pills" />

        {mode === "manual" && (
          <div className="space-y-3 text-xs text-text-muted">
            <label className="block space-y-1">Название
              <input className={FIELD} value={name} onChange={e => setName(e.target.value)} placeholder="Smoke раздела «Сборки»" />
            </label>
            <label className="block space-y-1">Пресет «smoke URL» — адрес страницы (необязательно)
              <input className={`${FIELD} font-mono`} value={url} onChange={e => setUrl(e.target.value)} placeholder="http://localhost:3000/" />
            </label>
            <p>С адресом — готовый smoke: открыть, скриншот, проверить консоль, сеть и DOM. Без адреса — пустой сценарий, шаги добавите в редакторе.</p>
            {!url.trim() && (
              <label className="block space-y-1">Базовый адрес стенда
                <input className={`${FIELD} font-mono`} value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="https://stand.example.ru" />
              </label>
            )}
          </div>
        )}

        {mode === "zephyr" && (
          <div className="space-y-3 text-xs text-text-muted">
            <label className="block space-y-1">Ключ тест-кейса
              <input className={`${FIELD} font-mono`} value={zKey} onChange={e => setZKey(e.target.value.toUpperCase())} placeholder="SBER911-T1234" />
            </label>
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={useAi} onChange={e => setUseAi(e.target.checked)} />
              ИИ переводит шаги кейса в действия (без ИИ — каждый шаг станет заготовкой с исходным текстом)
            </label>
          </div>
        )}

        {mode === "requirement" && (
          <div className="space-y-1 text-xs text-text-muted">
            Документ требований из «Данных»
            {reqErr ? <p className="text-red-600">{reqErr}</p> : !reqs ? <p className="flex items-center gap-1"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Загружаю…</p> : (
              <Select value={reqId} onChange={setReqId} searchable placeholder="Выберите документ" aria-label="Документ требований">
                {reqs.map(r => <option key={r.id} value={r.id}>{r.name}{r.feature ? ` · ${r.feature}` : ""}</option>)}
              </Select>
            )}
          </div>
        )}

        {mode === "text" && (
          <label className="block space-y-1 text-xs text-text-muted">Что проверить — своими словами
            <textarea className={`${FIELD} h-32`} value={text} onChange={e => setText(e.target.value)}
              placeholder="Открыть раздел «Сборки», найти SimpleTest через поиск, убедиться, что результат появился и нет ошибок API." />
          </label>
        )}

        {mode === "import" && (
          <label className="block space-y-1 text-xs text-text-muted">JSON сценария (формат v1)
            <input type="file" accept=".json,application/json" className="block text-xs"
              onChange={e => { const f = e.target.files?.[0]; if (f) f.text().then(setJsonText); }} />
            <textarea className={`${FIELD} h-40 font-mono`} value={jsonText} onChange={e => setJsonText(e.target.value)} spellCheck={false}
              placeholder='{"name": "…", "steps": [{"action": "goto", "url": "…"}]}' />
          </label>
        )}

        {aiMode && (
          <div className="space-y-3 border-t border-border-main pt-3 text-xs text-text-muted">
            <label className="block space-y-1">Базовый адрес стенда — от него строятся адреса шагов
              <input className={`${FIELD} font-mono`} value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="https://stand.example.ru" />
            </label>
            <label className="block space-y-1">Подсказки модели: разделы, кнопки, что важно (необязательно)
              <textarea className={`${FIELD} h-16`} value={hints} onChange={e => setHints(e.target.value)}
                placeholder="Раздел — /incidents; поиск — поле «Номер инцидента»; кнопка «Найти»" />
            </label>
            <label className="flex items-center gap-1.5" title={health?.enabled ? "" : health?.reason}>
              <input type="checkbox" checked={withElements} disabled={!health?.enabled || !baseUrl.trim()} onChange={e => setWithElements(e.target.checked)} />
              Сначала снять элементы стартовой страницы — модель возьмёт реальные подписи кнопок и полей
            </label>
            <p>Модель: {provider}. Черновик проверьте: подписи элементов — предположение модели, учётные данные она не заполняет.</p>
          </div>
        )}
      </div>
    </Modal>
  );
}
