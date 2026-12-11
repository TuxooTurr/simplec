"use client";

import { useMemo, useState } from "react";
import { FileSpreadsheet, Loader2, Save, Trash2 } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { Button, Select } from "@/components/ui";
import { authHeaders } from "@/lib/authApi";
import { FIELD_BY_ID } from "@/lib/jiraModel";
import { newId, ROLE_FIELDS, type Participant, type TaskList } from "@/lib/jiraTool";
import {
  buildImport, loadProfiles, mapColumns, norm, parseDateCell, roleLabel, saveProfiles,
  type ExcelItem, type ExcelProfile, type ExcelTarget,
} from "@/lib/excelImport";

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "";
const AUTO = "__auto__";

export type { ExcelTarget };

export interface ExcelImport {
  /** «by-date» — каждая дата своим списком: имя = префикс + подпись даты; список с таким именем дополняется. */
  target: "current" | "new" | "by-date";
  name: string;
  /** Режим «по датам»: префикс имени списка («Релиз» → «Релиз 17.11.2026»). */
  listPrefix: string;
  items: ExcelItem[];
  /** Колонки Jira, которые нужно показать в списке (у задач Jira значения приходят из Jira). */
  jiraCols: string[];
  /** Новые свои поля (текст). */
  newOwn: { id: string; name: string }[];
  skipped: number;
}

type Sheet = { name: string; rows: string[][] };

/**
 * «Импорт из Excel» — задачи из книги .xlsx. Колонки сопоставляются с полями списка; сопоставление можно сохранить
 * профилем (по названиям колонок) — файл поменялся, профиль поправили и сохранили заново.
 * Строка с номером Jira — задача Jira (данные из Jira), без номера — задача Shark. Дата фильтрует строки диапазоном.
 * Люди из справочника — в поля направлений и «Тестировщик», остальное — текстом в своё поле. «Стадия» — ручной «Статус (st)».
 * Режим «Каждая дата — свой список»: одна дата релиза — один список, «Команда» (папка) — папки внутри него;
 * список с тем же именем уже есть — задачи добавляются в него.
 */
export default function ExcelImportModal({ list, initialName = "", lists, participants, stages, onImport, onClose }: {
  /** Открытый список — режим «в текущий список»; при создании списков — null. */
  list: TaskList | null;
  /** Название, введённое в «Новый список», — имя для режима «один новый список». */
  initialName?: string;
  /** Списки в работе — чтобы показать, какие дополнятся, а какие создадутся. */
  lists: { id: string; name: string }[];
  participants: Participant[];
  /** Статусы (st) Shark для сопоставления «Стадии». */
  stages: { id: string; label: string }[];
  onImport: (r: ExcelImport) => void;
  onClose: () => void;
}) {
  const [file, setFile] = useState("");
  const [sheets, setSheets] = useState<Sheet[] | null>(null);
  const [sheetIdx, setSheetIdx] = useState(0);
  const [map, setMap] = useState<ExcelTarget[]>([]);
  const [target, setTarget] = useState<ExcelImport["target"]>(list ? "current" : "new");
  const [prefix, setPrefix] = useState("Релиз");
  const [name, setName] = useState(initialName);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [profiles, setProfiles] = useState<ExcelProfile[]>(() => loadProfiles());
  const [profileId, setProfileId] = useState(AUTO);
  const [profileName, setProfileName] = useState("");
  const [stageMap, setStageMap] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState(true);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [noDate, setNoDate] = useState(false);
  const [refDate, setRefDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [note, setNote] = useState("");

  const sheet = sheets?.[sheetIdx];
  const header = sheet?.rows[0] ?? [];
  const body = useMemo(() => (sheet?.rows.slice(1) ?? []).filter(r => r.some(v => v.trim())), [sheet]);
  const forList = target === "current" ? list : null;
  const listName = (label: string) => `${prefix.trim()} ${label}`.trim();
  const profile = profiles.find(p => p.id === profileId);

  const applyMapping = (rows: string[][], p: ExcelProfile | undefined) => {
    const m = mapColumns(rows[0] ?? [], rows, forList, p);
    setMap(m);
    if (p) { setStageMap(p.stageMap); setDrafts(p.drafts); if (p.listPrefix !== undefined) setPrefix(p.listPrefix); }
    // Дата — это список: колонка даты найдена — по умолчанию каждая дата своим списком (профиль может сказать иначе).
    setTarget(p?.byDate === false ? (list ? "current" : "new") : m.includes("date") ? "by-date" : list ? "current" : "new");
  };
  const pickSheet = (all: Sheet[], i: number) => { setSheetIdx(i); applyMapping(all[i]?.rows ?? [], profile); };
  const pickProfile = (id: string) => {
    setProfileId(id);
    const p = profiles.find(x => x.id === id);
    setProfileName(p?.name ?? "");
    if (sheet) applyMapping(sheet.rows, p);
  };

  const load = async (f: File) => {
    setBusy(true); setErr(""); setSheets(null);
    try {
      const fd = new FormData();
      fd.append("file", f);
      const res = await fetch(`${API_BASE}/api/import/xlsx`, { method: "POST", headers: authHeaders(), body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data?.detail === "string" ? data.detail : `Ошибка ${res.status}`);
      setFile(f.name); setName(n => n || f.name.replace(/\.xlsx?$/i, ""));
      const all: Sheet[] = data.sheets;
      // Профиль, у которого больше всего колонок совпадает с файлом, — выбирается сам.
      const first = Math.max(0, all.findIndex(s => s.rows.length > 1));
      const heads = new Set((all[first]?.rows[0] ?? []).map(norm));
      const best = profiles.map(p => ({ p, n: Object.keys(p.map).filter(h => heads.has(h)).length }))
        .sort((a, b) => b.n - a.n)[0];
      const chosen = best && best.n >= 2 ? best.p : undefined;
      setProfileId(chosen?.id ?? AUTO); setProfileName(chosen?.name ?? "");
      setSheets(all); setSheetIdx(first); applyMapping(all[first]?.rows ?? [], chosen);
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };

  const stageCol = map.indexOf("stage");
  const dateCol = map.indexOf("date");
  const stageValues = useMemo(() => stageCol < 0 ? [] : Array.from(new Set(body.map(r => (r[stageCol] ?? "").trim()).filter(Boolean))), [body, stageCol]);
  const stageOf = (v: string) => {
    const k = norm(v);
    if (k in stageMap) return stageMap[k];
    return stages.find(s => norm(s.label) === k)?.id ?? "";
  };
  const unparsedDates = dateCol < 0 ? 0 : body.filter(r => (r[dateCol] ?? "").trim() && !parseDateCell(r[dateCol], refDate)).length;

  const result = useMemo(() => sheet ? buildImport({
    header, rows: body, map, people: participants,
    stageMap: Object.fromEntries(stageValues.map(v => [norm(v), stageOf(v)])),
    dateFrom, dateTo, noDate, refDate: refDate || new Date().toISOString().slice(0, 10), drafts, newId: () => newId("own"),
    byDate: target === "by-date",
  }) : null, [sheet, body, map, participants, stageValues, stageMap, dateFrom, dateTo, noDate, refDate, drafts, target]); // eslint-disable-line react-hooks/exhaustive-deps

  // Режим «по датам»: какие списки получатся и сколько в них задач.
  const plan = useMemo(() => {
    if (target !== "by-date" || !result) return [];
    const by = new Map<string, number>();
    for (const i of result.items) by.set(i.list ?? "", (by.get(i.list ?? "") ?? 0) + 1);
    return [...by].map(([label, n]) => ({ name: listName(label), n, exists: lists.some(l => l.name === listName(label)) }));
  }, [result, target, prefix, lists]); // eslint-disable-line react-hooks/exhaustive-deps
  const ready = !!result && result.items.length > 0
    && (target === "current" ? !!list : target === "new" ? !!name.trim() : dateCol >= 0);

  /** Имя профиля по файлу: «Бэклог команды 911 (10.12.2026) (1).xlsx» → «Бэклог команды 911». */
  const profileTitle = () => profileName.trim()
    || file.replace(/\.xlsx?$/i, "").replace(/\([^)]*\)/g, " ").replace(/\d{1,2}\.\d{1,2}\.\d{2,4}/g, " ").replace(/\s+/g, " ").trim() || "Профиль";

  const run = () => {
    if (!ready || !result) return;
    // Сопоставление запоминается само: выбранный профиль обновляется, иначе создаётся по имени файла.
    // В следующий раз файл с теми же колонками подхватит его без настройки.
    saveProfile(false, true);
    onImport({ target, name: name.trim(), listPrefix: prefix.trim(), items: result.items, jiraCols: result.jiraCols, newOwn: result.newOwn, skipped: result.stats.skipped });
  };

  const saveProfile = (asNew: boolean, silent = false) => {
    const title = profileTitle();
    // Без выбранного профиля «обновить» значит: профиль с тем же именем (повторная загрузка того же файла).
    const same = asNew ? undefined : profile ?? profiles.find(p => p.name === title);
    const data: ExcelProfile = {
      id: same?.id ?? newId("xlp"), name: title,
      map: Object.fromEntries(header.map((h, c) => [norm(h), map[c] ?? "skip"]).filter(([h]) => h)),
      stageMap: Object.fromEntries(stageValues.map(v => [norm(v), stageOf(v)])), drafts,
      byDate: target === "by-date", listPrefix: prefix.trim(),
    };
    const next = same ? profiles.map(p => (p.id === data.id ? data : p)) : [...profiles, data];
    setProfiles(next); saveProfiles(next); setProfileId(data.id); setProfileName(title);
    if (!silent) { setNote(`Профиль «${title}» сохранён`); setTimeout(() => setNote(""), 3000); }
  };
  const deleteProfile = () => {
    if (!profile) return;
    const next = profiles.filter(p => p.id !== profile.id);
    setProfiles(next); saveProfiles(next); setProfileId(AUTO); setProfileName("");
  };

  const targetOptions = (c: number) => [
    <option key="skip" value="skip">Не загружать</option>,
    <option key="key" value="key">Номер задачи Jira (может быть несколько)</option>,
    <option key="date" value="date">Дата — фильтр строк</option>,
    <option key="stage" value="stage">Статус (st) вручную</option>,
    <option key="folder" value="folder">Папка списка</option>,
    <option key="tester" value="tester">Тестировщик (st)</option>,
    ...ROLE_FIELDS.map(f => <option key={f.id} value={`role:${f.id}`}>Направление: {f.label}</option>),
    <option key="new-own" value="new-own">Новое своё поле «{header[c] || `Колонка ${c + 1}`}»</option>,
    ...(forList ? forList.ownFields.map(f => <option key={f.id} value={`own:${f.id}`}>Своё поле: {f.name}</option>) : []),
    ...Object.values(FIELD_BY_ID).map(f => <option key={f.id} value={`jira:${f.id}`}>Поле Jira: {f.name}</option>),
  ];
  const hint = (t: ExcelTarget | undefined) => !t ? "" : t === "tester" || t.startsWith("role:")
    ? `найденный в справочнике — в ${t === "tester" ? "«Тестировщик»" : `«${roleLabel(t.slice(5))}»`}, иначе текстом в своё поле`
    : t.startsWith("jira:") ? "у задач Jira — из Jira; у задач без номера — из файла" : "";

  const s = result?.stats;
  return (
    <Modal open onClose={onClose} title="Импорт списка из Excel" size="max-w-5xl"
      footer={<div className="flex items-center justify-end gap-2">
        {s && <span className="mr-auto text-xs text-text-muted">
          Строк {s.rows}{dateCol >= 0 ? ` · по датам ${s.inRange}` : ""} · задач Jira {s.jira} · задач Shark без номера {s.drafts}
          {s.skipped > 0 && ` · пропущено ${s.skipped}`}
        </span>}
        {note && <span className="text-xs text-emerald-700 dark:text-emerald-300" role="status">{note}</span>}
        <Button variant="ghost" onClick={onClose}>Отмена</Button>
        <Button disabled={!ready} onClick={run}>Загрузить</Button>
      </div>}>
      <div className="space-y-4 text-sm">
        <label className="flex items-center gap-3 text-xs text-text-muted">
          <FileSpreadsheet className="h-5 w-5 text-primary" />
          <input type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="text-xs"
            onChange={e => { const f = e.target.files?.[0]; if (f) void load(f); e.target.value = ""; }} />
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}
          {file && !busy && <span className="truncate">{file}</span>}
        </label>
        {err && <p className="text-xs text-red-600 dark:text-red-400">{err}</p>}
        {!sheets && !err && <p className="text-xs text-text-muted">Первая строка листа — заголовки колонок. Строки с номером задачи
          подтянутся из Jira, без номера — станут задачами Shark.</p>}

        {sheets && sheet && (
          <>
            <div className="flex flex-wrap items-center gap-2 rounded-lg bg-bg-subtle p-2.5 text-xs">
              <span className="font-medium text-text-main">Профиль сопоставления</span>
              <Select value={profileId} onChange={pickProfile} aria-label="Профиль сопоставления" className="w-56">
                <option value={AUTO}>Автоматически по названиям</option>
                {profiles.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </Select>
              <input value={profileName} onChange={e => setProfileName(e.target.value)} maxLength={60} placeholder="Название профиля"
                aria-label="Название профиля" className="w-48 rounded-lg border border-border-main bg-[var(--color-input-bg)] px-2 py-1 text-xs text-text-main" />
              <button type="button" onClick={() => saveProfile(!profile)} className="inline-flex items-center gap-1 text-primary hover:underline">
                <Save className="h-3.5 w-3.5" /> {profile ? "Обновить профиль" : "Сохранить профиль"}</button>
              {profile && <button type="button" onClick={() => saveProfile(true)} className="text-primary hover:underline">Сохранить как новый</button>}
              {profile && <button type="button" onClick={deleteProfile} className="inline-flex items-center gap-1 text-red-600 hover:underline">
                <Trash2 className="h-3.5 w-3.5" /> Удалить</button>}
              <span className="basis-full text-text-muted">Сопоставление сохраняется само при загрузке: колонки (по названию), «Стадия», режим списков.
                Следующий файл с теми же колонками подхватит его без настройки. Поменялся формат — поправьте колонки ниже и загрузите.</span>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {sheets.length > 1 && (
                <Select value={String(sheetIdx)} onChange={v => pickSheet(sheets, Number(v))} aria-label="Лист книги" className="w-56">
                  {sheets.map((sh, i) => <option key={i} value={String(i)}>{sh.name} · строк {Math.max(0, sh.rows.length - 1)}</option>)}
                </Select>
              )}
              <label className="flex items-center gap-1.5 text-xs">
                <input type="radio" checked={target === "current"} disabled={!list} onChange={() => setTarget("current")} />
                В текущий список{list ? ` «${list.name}»` : ""}
              </label>
              <label className="flex items-center gap-1.5 text-xs">
                <input type="radio" checked={target === "new"} onChange={() => setTarget("new")} /> Новый список
              </label>
              <label className="flex items-center gap-1.5 text-xs" title={dateCol < 0 ? "Отметьте колонку с датой: «Дата — фильтр строк»" : ""}>
                <input type="radio" checked={target === "by-date"} disabled={dateCol < 0} onChange={() => setTarget("by-date")} />
                Каждая дата — свой список
              </label>
              {target === "by-date" && (
                <label className="flex items-center gap-1 text-xs text-text-muted">префикс имени
                  <input value={prefix} onChange={e => setPrefix(e.target.value)} maxLength={40} aria-label="Префикс имени списка"
                    className="w-28 rounded-lg border border-border-main bg-[var(--color-input-bg)] px-2 py-1 text-xs text-text-main" />
                </label>
              )}
              {target === "new" && (
                <input value={name} onChange={e => setName(e.target.value)} maxLength={80} placeholder="Название списка" aria-label="Название нового списка"
                  className="min-w-0 flex-1 rounded-lg border border-border-main bg-[var(--color-input-bg)] px-2.5 py-1.5 text-sm text-text-main" />
              )}
            </div>

            <div className="flex flex-wrap items-center gap-3 text-xs text-text-muted">
              {dateCol >= 0 ? (
                <>
                  <span className="font-medium text-text-main">Даты «{header[dateCol]}»:</span>
                  <label className="flex items-center gap-1">с <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)}
                    className="rounded border border-border-main bg-[var(--color-input-bg)] px-1.5 py-0.5 text-text-main" /></label>
                  <label className="flex items-center gap-1">по <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)}
                    className="rounded border border-border-main bg-[var(--color-input-bg)] px-1.5 py-0.5 text-text-main" /></label>
                  <label className="flex items-center gap-1" title="Дата без года («29 янв.») получает год, при котором она ближе всего к этой дате">
                    без года — ближе к <input type="date" value={refDate} onChange={e => setRefDate(e.target.value)}
                      className="rounded border border-border-main bg-[var(--color-input-bg)] px-1.5 py-0.5 text-text-main" /></label>
                  <label className="flex items-center gap-1"><input type="checkbox" checked={noDate} onChange={e => setNoDate(e.target.checked)} /> строки без даты</label>
                  {unparsedDates > 0 && <span className="text-amber-700 dark:text-amber-400">дата не распознана в {unparsedDates} строк — они считаются «без даты»</span>}
                </>
              ) : <span>Колонку с датой можно отметить «Дата — фильтр строк», чтобы выбрать диапазон.</span>}
              <label className="ml-auto flex items-center gap-1"><input type="checkbox" checked={drafts} onChange={e => setDrafts(e.target.checked)} />
                строки без номера — задачами Shark</label>
            </div>

            <div className="max-h-[42vh] overflow-auto rounded-lg border border-border-main">
              <table className="w-full text-xs">
                <thead className="sticky top-0 z-10 bg-bg-subtle text-left text-text-muted">
                  <tr><th className="px-3 py-2 font-medium">Колонка файла</th><th className="px-3 py-2 font-medium">Пример</th><th className="px-3 py-2 font-medium">Поле списка</th></tr>
                </thead>
                <tbody>
                  {header.map((h, c) => (
                    <tr key={c} className="border-t border-border-main align-top">
                      <td className="px-3 py-1.5 font-medium text-text-main">{h || `Колонка ${c + 1}`}</td>
                      <td className="max-w-[220px] truncate px-3 py-1.5 text-text-muted" title={body.find(r => r[c])?.[c]}>{body.find(r => r[c])?.[c] ?? ""}</td>
                      <td className="px-3 py-1.5">
                        <Select value={map[c] ?? "skip"} onChange={v => setMap(m => m.map((x, i) => (i === c ? v as ExcelTarget : x)))} searchable
                          aria-label={`Поле для колонки ${h || c + 1}`} className="w-full">
                          {targetOptions(c)}
                        </Select>
                        {hint(map[c]) && <p className="mt-0.5 text-[11px] text-text-muted">{hint(map[c])}</p>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {plan.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-text-main">Списки: {plan.length}
                  {map.includes("folder") && <span className="font-normal text-text-muted"> · папки внутри — по колонке «{header[map.indexOf("folder")]}»</span>}</p>
                <div className="flex flex-wrap gap-1.5">
                  {plan.map(p => (
                    <span key={p.name} className={`rounded-full border px-2 py-0.5 text-xs ${p.exists ? "border-primary/40 bg-primary/5 text-text-main" : "border-border-main text-text-main"}`}
                      title={p.exists ? "Такой список уже есть — задачи добавятся в него" : "Будет создан новый список"}>
                      {p.name} · {p.n}{p.exists ? " · дополнится" : ""}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {stageValues.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-text-main">«{header[stageCol]}» → Статус (st)</p>
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {stageValues.map(v => (
                    <label key={v} className="flex items-center gap-2 text-xs text-text-muted">
                      <span className="w-48 truncate text-text-main" title={v}>{v}</span>
                      <Select value={stageOf(v)} onChange={st => setStageMap(m => ({ ...m, [norm(v)]: st }))} aria-label={`Статус (st) для ${v}`} className="min-w-0 flex-1">
                        <option value="">— не ставить</option>
                        {stages.map(st => <option key={st.id} value={st.id}>{st.label}</option>)}
                      </Select>
                    </label>
                  ))}
                </div>
              </div>
            )}
            {s && (s.peopleMatched + s.peopleText) > 0 && (
              <p className="text-[11px] text-text-muted">Люди: найдено в справочнике {s.peopleMatched}, текстом в свои поля {s.peopleText}
                {" "}(несколько фамилий в ячейке или нет в справочнике).</p>
            )}
            <p className="text-[11px] text-text-muted">
              У задач, уже бывших в списке, значения своих полей из файла заменяют прежние. Ручной «Статус (st)» держится, пока его не снимут.
            </p>
          </>
        )}
      </div>
    </Modal>
  );
}
