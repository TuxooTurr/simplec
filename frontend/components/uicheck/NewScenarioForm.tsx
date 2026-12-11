"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Circle, Database, FileCode2, FileJson, FlaskConical, Loader2, Minus, PencilLine, ScrollText, Sparkles, Square } from "lucide-react";
import { FORM_DOCK_ID } from "@/components/FormHost";
import { Button, Modal, Select, Tabs } from "@/components/ui";
import { listRequirements, type Requirement } from "@/lib/api";
import type { FormControl } from "@/lib/backgroundForms";
import { notify, onPage } from "@/lib/notifications";
import {
  emptyScenario, emptyStep, inspectOpenApi, inspectPage, makeDraft, makeOpenApiDraft, normalizeScenario, parseScenarioJson,
  ACTIONS, presetScenario, recordActions, stopRecording, type DraftRequest, type UiDraft, type UiHealth, type UiOpenApiInfo, type UiStep,
} from "@/lib/uiCheckApi";
import { UI_CHECK_PATH, pushDraft, scenariosChanged } from "@/lib/uiCheckWatch";
import { FIELD, useDbConnections } from "./StepRow";

type Mode = "manual" | "record" | "openapi" | "zephyr" | "requirement" | "text" | "import";
const TABS = [
  { id: "manual", label: "Вручную", icon: <PencilLine className="h-3.5 w-3.5" /> },
  { id: "record", label: "Запись действий", icon: <Circle className="h-3.5 w-3.5" /> },
  { id: "openapi", label: "Из OpenAPI", icon: <FileCode2 className="h-3.5 w-3.5" /> },
  { id: "zephyr", label: "Из Zephyr", icon: <FlaskConical className="h-3.5 w-3.5" /> },
  { id: "requirement", label: "Из требований", icon: <ScrollText className="h-3.5 w-3.5" /> },
  { id: "text", label: "По описанию", icon: <Sparkles className="h-3.5 w-3.5" /> },
  { id: "import", label: "Импорт JSON", icon: <FileJson className="h-3.5 w-3.5" /> },
];

/**
 * Новый сценарий: вручную (пустой или пресет «smoke URL»), записью действий (человек кликает и вводит в открывшемся
 * браузере — шаги записываются сами), из документа OpenAPI (шаги «Запрос к API» по методам),
 * из тест-кейса Zephyr, из документа требований («Данные»), по текстовому описанию или импортом JSON.
 * ИИ составляет только черновик — шаги потом правятся в редакторе. OpenAPI разбирается без ИИ: методы описаны точно.
 * К любому сценарию можно подключить базу из «Тестовых данных» — первым шагом встанет «Запрос к БД» с выборкой
 * значения в переменную {{имя}} для следующих шагов.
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
  const [spec, setSpec] = useState("");
  const [specFile, setSpecFile] = useState("");
  const [oa, setOa] = useState<UiOpenApiInfo | null>(null);
  const [oaTags, setOaTags] = useState<string[]>([]);
  const [oaUnsafe, setOaUnsafe] = useState(false);
  const [oaNegative, setOaNegative] = useState(false);
  const [oaSplit, setOaSplit] = useState(false);
  const [dbOn, setDbOn] = useState(false);
  const [dbConn, setDbConn] = useState("");
  const [dbSql, setDbSql] = useState("");
  const [dbVar, setDbVar] = useState("test_data");
  const [busy, setBusy] = useState("");
  const [recId, setRecId] = useState("");
  const [recSteps, setRecSteps] = useState<UiStep[]>([]);
  const [err, setErr] = useState("");
  const abort = useRef<AbortController | null>(null);
  const minimizedRef = useRef(control.minimized);
  minimizedRef.current = control.minimized;

  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    if (mode !== "requirement" || reqs) return;
    listRequirements().then(r => setReqs(r), e => setReqErr((e as Error).message));
  }, [mode, reqs]);

  // Первым шагом — «Запрос к БД» из «Тестовых данных»: проверка, что данные есть, и значение в {{dbVar}}.
  const dbStep = (): UiStep | null => !dbOn || !dbConn ? null : {
    ...emptyStep("db_query"), connection_id: dbConn, sql: dbSql.trim(), expect_rows: dbVar ? ">=1" : "",
    save_as: dbVar.trim(), note: "Тестовые данные из БД",
  };
  const withDb = (d: UiDraft): UiDraft => {
    const step = dbStep();
    const sc = normalizeScenario(d.scenario);
    return step ? { ...d, scenario: { ...sc, steps: [step, ...sc.steps] } } : { ...d, scenario: sc };
  };

  const loadSpec = async (text: string, fileName = "") => {
    setSpec(text); setSpecFile(fileName); setOa(null); setErr("");
    if (!text.trim()) return;
    setBusy("Читаю документ OpenAPI");
    try {
      const info = await inspectOpenApi(text);
      setOa(info);
      setOaTags(info.tags.map(t => t.name));
      if (!baseUrl.trim() && info.servers[0]?.startsWith("http")) setBaseUrl(info.servers[0]);
      if (!name.trim()) setName(info.title);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(""); }
  };

  const deliver = (raw: UiDraft) => {
    const d = withDb(raw);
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
    if (mode === "record") {
      const start = url.trim();
      setRecSteps([]);
      setBusy("Открываю браузер");
      try {
        const rec = await recordActions(start, {
          signal: ctrl.signal, onStart: setRecId,
          onSteps: (r, t) => { setRecSteps(r.steps); setBusy(`Идёт запись · ${t || "действуйте в окне браузера"}`); },
        });
        let origin = "";
        try { origin = new URL(start).origin; } catch { /* адрес проверен сервером */ }
        deliver({ scenario: { ...emptyScenario(name.trim() || "Запись действий"), base_url: origin, steps: rec.steps },
          warnings: rec.steps.length <= 1 ? ["Записан только переход на адрес — действий в браузере не было."] : [] });
      } catch (e) {
        if ((e as Error).name === "AbortError") return;
        setErr((e as Error).message);
        if (minimizedRef.current) notify({ kind: "error", title: "Запись действий не выполнена", text: (e as Error).message });
      } finally { setBusy(""); setRecId(""); }
      return;
    }
    if (mode === "openapi") {
      try {
        setBusy("Составляю сценарии по методам");
        const step = dbStep();
        const res = await makeOpenApiDraft({
          spec, base_url: baseUrl.trim(), name: name.trim(), tags: oa && oaTags.length < oa.tags.length ? oaTags : [],
          include_unsafe: oaUnsafe, negative: oaNegative, split_by_tag: oaSplit, prepend: step ? [step] : [],
        }, { signal: ctrl.signal, onProgress: t => t && setBusy(t) });
        if ("scenario" in res) {
          deliver({ ...res, scenario: normalizeScenario(res.scenario) });       // БД уже первым шагом — с сервера
        } else {
          scenariosChanged();
          notify({ kind: "success", title: `Создано сценариев: ${res.saved.length}`, text: `Папка «${res.folder}». ${res.warnings.join(" ")}`.trim(),
            links: [{ label: "Открыть", href: UI_CHECK_PATH }], silent: onPage(UI_CHECK_PATH) && !minimizedRef.current });
          control.close();
        }
      } catch (e) {
        if ((e as Error).name === "AbortError") return;
        setErr((e as Error).message);
        if (minimizedRef.current) notify({ kind: "error", title: "Сценарии из OpenAPI не составлены", text: (e as Error).message });
      } finally { setBusy(""); }
      return;
    }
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
        project: mode === "zephyr" ? zKey.trim().replace(/-T?\d+$/i, "") : "", text, base_url: baseUrl.trim(),
        hints: dbOn && dbConn && dbVar.trim()
          ? `${hints}\nТестовые данные из БД доступны как {{${dbVar.trim()}}} — подставляй их в значения полей.`.trim() : hints,
        provider, use_ai: mode !== "zephyr" || useAi, elements,
      }, { signal: ctrl.signal, onProgress: t => t && setBusy(t) });
      deliver({ ...d, warnings: [...warnings, ...d.warnings] });
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setErr((e as Error).message);
      if (minimizedRef.current) notify({ kind: "error", title: "Черновик не составлен", text: (e as Error).message });
    } finally { setBusy(""); }
  };

  const ready = mode === "manual" ? true : mode === "record" ? /^https?:\/\/\S+$/.test(url.trim()) && !!health?.enabled : mode === "openapi" ? !!oa && oaTags.length > 0 : mode === "zephyr" ? /^[A-Z][A-Z0-9_]*-T?\d+$/i.test(zKey.trim())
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
    <Modal open onClose={() => { abort.current?.abort(); control.close(); }} title="Новый сценарий проверки UI" size="max-w-5xl" minimizable={false}
      headerExtra={<button type="button" onClick={control.minimize} title="Свернуть — черновик продолжит составляться" aria-label="Свернуть"
        className="rounded-md p-1 text-text-muted hover:bg-bg-subtle hover:text-text-main"><Minus className="h-4 w-4" /></button>}
      footer={<div className="flex items-center justify-end gap-2">
        {err && <span className="mr-auto max-w-md text-xs text-red-600 dark:text-red-400">{err}</span>}
        {busy && <span className="mr-auto flex items-center gap-1.5 text-xs text-text-muted"><Loader2 className="h-3.5 w-3.5 animate-spin" /> {busy}</span>}
        {busy
          ? <Button variant="ghost" onClick={() => abort.current?.abort()}>{recId ? "Отменить запись" : "Остановить"}</Button>
          : <Button variant="ghost" onClick={control.close}>Отмена</Button>}
        {recId
          ? <Button onClick={() => { void stopRecording(recId).catch(e => setErr((e as Error).message)); setBusy("Завершаю запись"); }}
              icon={<Square className="h-3.5 w-3.5" />}>Остановить и создать</Button>
          : <Button disabled={!ready || !!busy} onClick={run}
              icon={aiMode ? <Sparkles className="h-3.5 w-3.5" /> : mode === "record" ? <Circle className="h-3.5 w-3.5" /> : undefined}>
              {aiMode ? "Составить черновик" : mode === "openapi" ? "Составить сценарии" : mode === "record" ? "Начать запись" : "Создать"}
            </Button>}
      </div>}>
      <div className="space-y-4">
        {/* Все способы — в одну строку: подписи не переносятся, окно шире прежнего. */}
        <Tabs tabs={TABS} active={mode} onChange={id => { setMode(id as Mode); setErr(""); }} variant="pills"
          className="[&>button]:flex-shrink-0 [&>button]:whitespace-nowrap" />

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

        {mode === "record" && (
          <div className="space-y-3 text-xs text-text-muted">
            <label className="block space-y-1">Адрес стенда, с которого начать
              <input className={`${FIELD} font-mono`} value={url} onChange={e => setUrl(e.target.value)} disabled={!!recId}
                placeholder="https://stand.example.ru/incidents" />
            </label>
            <label className="block space-y-1">Название
              <input className={FIELD} value={name} onChange={e => setName(e.target.value)} placeholder="Поиск инцидента по номеру" />
            </label>
            {!health?.enabled && <p className="text-amber-700 dark:text-amber-400">Браузер DevTools недоступен: {health?.reason || "проверьте подключение раздела"}.</p>}
            <p>Откроется окно браузера. Кликайте, заполняйте поля и нажимайте Enter как обычно — каждое действие станет шагом.
              Пароль не записывается: в шаг подставится {"{{auth.password}}"} из подключения. Закончив — «Остановить и создать»,
              шаги откроются в редакторе для проверок и правок.</p>
            {recSteps.length > 0 && (
              <ol className="max-h-56 list-decimal space-y-0.5 overflow-y-auto rounded-lg border border-border-main py-2 pl-8 pr-3 text-text-main">
                {recSteps.map((st, i) => <li key={i} className="truncate">{recTitle(st)}</li>)}
              </ol>
            )}
          </div>
        )}

        {mode === "openapi" && (
          <div className="space-y-3 text-xs text-text-muted">
            <label className="block space-y-1">Документ OpenAPI 3.x или Swagger 2.0 (JSON или YAML, до 5 МБ)
              <input type="file" accept=".json,.yaml,.yml,application/json,application/yaml" className="block text-xs"
                onChange={e => { const f = e.target.files?.[0]; if (f) f.text().then(t => loadSpec(t, f.name)); e.target.value = ""; }} />
            </label>
            {!specFile && (
              <textarea className={`${FIELD} h-24 font-mono`} value={spec} spellCheck={false} placeholder="…или вставьте текст документа"
                onChange={e => { setSpec(e.target.value); setOa(null); }} onBlur={() => { if (spec.trim() && !oa) void loadSpec(spec); }} />
            )}
            {oa && (
              <div className="space-y-3 rounded-lg border border-border-main p-3">
                <p className="text-text-main">
                  <b>{oa.title}</b> {oa.version} · {oa.spec} · методов {oa.operations}{oa.unsafe ? `, из них изменяющих ${oa.unsafe}` : ""}
                  {specFile && <span className="text-text-muted"> · {specFile}</span>}
                  {oa.truncated && <span className="text-amber-700 dark:text-amber-400"> · показаны первые {oa.operations}</span>}
                </p>
                <div>
                  <p className="mb-1">Разделы (теги)</p>
                  <div className="flex flex-wrap gap-1.5">
                    {oa.tags.map(t => (
                      <label key={t.name} className="flex items-center gap-1 rounded border border-border-main px-1.5 py-0.5 text-text-main">
                        <input type="checkbox" checked={oaTags.includes(t.name)}
                          onChange={e => setOaTags(v => e.target.checked ? [...v, t.name] : v.filter(x => x !== t.name))} />
                        {t.name} <span className="text-text-muted">{t.operations}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <label className="block space-y-1">Базовый адрес API{oa.servers.length > 0 && ` (в документе: ${oa.servers.join(", ")})`}
                  <input className={`${FIELD} font-mono`} value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="https://stand.example.ru/api/v1" />
                </label>
                <label className="block space-y-1">Название
                  <input className={FIELD} value={name} onChange={e => setName(e.target.value)} />
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={oaUnsafe} onChange={e => setOaUnsafe(e.target.checked)} />
                  Включить изменяющие методы (POST, PUT, PATCH, DELETE) — они меняют данные стенда
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={oaNegative} onChange={e => setOaNegative(e.target.checked)} />
                  Негативные проверки: запрос без обязательных параметров должен вернуть 4xx
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={oaSplit} onChange={e => setOaSplit(e.target.checked)} />
                  Отдельный сценарий на каждый раздел — сохранятся сразу, в папку «{name.trim() || oa.title}»
                </label>
                <p>Шаги строятся по документу без ИИ: адрес с примерами параметров, тело по схеме, ожидаемый статус и обязательные поля
                  ответа. Сертификат и пароль для запросов — из «Подключения» раздела.</p>
              </div>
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

        {mode !== "import" && mode !== "record" && <DbAttach on={dbOn} setOn={setDbOn} conn={dbConn} setConn={setDbConn} sql={dbSql} setSql={setDbSql}
          variable={dbVar} setVariable={setDbVar} />}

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

/** Строка записанного шага: «Нажать «Найти»», «Ввести значение в «Номер» — 123». */
function recTitle(st: UiStep): string {
  const label = ACTIONS.find(a => a.id === st.action)?.label ?? st.action;
  if (st.action === "goto") return `${label} ${st.url}`;
  if (st.action === "press_key") return `${label} ${st.key}`;
  const where = st.target?.value ? ` «${st.target.value}»` : "";
  return st.action === "fill" ? `${label} в${where} — ${st.value}` : `${label}${where}`;
}

/** «Подключить БД из Тестовых данных»: первый шаг сценария — SELECT, значение первой строки — в {{переменную}}. */
function DbAttach({ on, setOn, conn, setConn, sql, setSql, variable, setVariable }: {
  on: boolean; setOn: (v: boolean) => void; conn: string; setConn: (v: string) => void; sql: string; setSql: (v: string) => void;
  variable: string; setVariable: (v: string) => void;
}) {
  const db = useDbConnections();
  return (
    <div className="space-y-2 border-t border-border-main pt-3 text-xs text-text-muted">
      <label className="flex items-center gap-1.5 text-text-main">
        <input type="checkbox" checked={on} onChange={e => setOn(e.target.checked)} />
        <Database className="h-3.5 w-3.5 text-primary" /> Подключить базу из «Тестовых данных»
      </label>
      {on && (
        <div className="space-y-2 pl-5">
          {db.err ? <p className="text-red-600">Подключения не загружены: {db.err}</p> : (
            <Select value={conn} onChange={setConn} searchable aria-label="Подключение к БД"
              placeholder={db.list ? (db.list.length ? "Выберите базу" : "Нет подключений — добавьте их в «Тестовых данных»") : "Загружаю…"}>
              {(db.list ?? []).map(c => <option key={c.id} value={c.id}>{c.display_name || c.db_name}{c.host ? ` · ${c.host}` : ""}</option>)}
            </Select>
          )}
          <textarea className={`${FIELD} h-16 font-mono`} value={sql} onChange={e => setSql(e.target.value)} spellCheck={false}
            placeholder="SELECT id, phone FROM clients WHERE status = 'active'" aria-label="SQL выборки тестовых данных" />
          <label className="flex items-center gap-1.5">Значение первой колонки первой строки — в переменную
            <input className={`${FIELD} w-32 font-mono`} value={variable} onChange={e => setVariable(e.target.value.replace(/[^A-Za-z0-9_]/g, ""))} />
          </label>
          <p>Первым шагом встанет «Запрос к БД»: проверит, что данные есть, и передаст значение в шаги как {variable ? `{{${variable}}}` : "переменную"}.
            Только чтение (SELECT). Другие колонки и проверки — в редакторе шага.</p>
        </div>
      )}
    </div>
  );
}
