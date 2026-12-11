"use client";

import { useMemo, useState } from "react";
import { FileSpreadsheet, Loader2 } from "lucide-react";
import Modal from "@/components/ui/Modal";
import { Button, Select } from "@/components/ui";
import { authHeaders } from "@/lib/authApi";
import { FIELD_BY_ID } from "@/lib/jiraModel";
import { type ColRef, type OwnField, type TaskList } from "@/lib/jiraTool";

const API_BASE = process.env.NEXT_PUBLIC_API_URL ?? "";
const KEY_RE = /^[A-Z][A-Z0-9_]+-\d+$/;

/** Куда идёт колонка файла: ключ задачи, папка, колонка Jira, своё поле списка, новое своё поле или никуда. */
export type ExcelTarget = "skip" | "key" | "folder" | "new-own" | `jira:${string}` | `own:${string}`;

export interface ExcelImport {
  target: "current" | "new";
  name: string;
  keys: string[];
  folders: Record<string, string>;
  /** Колонки Jira, которые нужно показать в списке (значения берутся из Jira). */
  jiraCols: ColRef[];
  /** Новые свои поля (текст): id → название. */
  newOwn: OwnField[];
  /** Значения своих полей: ключ → id поля → значение. */
  values: Record<string, Record<string, string>>;
  skipped: number;
}

type Sheet = { name: string; rows: string[][] };

const norm = (s: string) => s.trim().toLowerCase().replace(/ё/g, "е").replace(/\s+/g, " ");

/** Подсказка сопоставления по заголовку: ключ, папка, своё поле или поле Jira с тем же названием. */
function guess(header: string, rows: string[][], col: number, list: TaskList | null): ExcelTarget {
  const h = norm(header);
  if (/^(ключ|key|номер задачи|задача|issue key)$/.test(h) || (h && rows.slice(1, 20).filter(r => KEY_RE.test((r[col] ?? "").trim())).length >= 3)) return "key";
  if (/^(папка|folder|раздел)$/.test(h)) return "folder";
  const own = list?.ownFields.find(f => norm(f.name) === h);
  if (own) return `own:${own.id}`;
  const jira = Object.values(FIELD_BY_ID).find(f => norm(f.name) === h || norm(f.id) === h);
  if (jira) return `jira:${jira.id}`;
  return h ? "new-own" : "skip";
}

/**
 * «Импорт из Excel» — список задач из книги .xlsx: каждая колонка файла сопоставляется с полем списка.
 * Ключ задачи — обязательная колонка (по ней задачи берутся из Jira). Колонка Jira — только показывается
 * в списке: значения приходят из Jira, файл их не перезаписывает. Свои поля и папки заполняются из файла.
 */
export default function ExcelImportModal({ list, onImport, onClose }: {
  list: TaskList | null;
  onImport: (r: ExcelImport) => void;
  onClose: () => void;
}) {
  const [file, setFile] = useState("");
  const [sheets, setSheets] = useState<Sheet[] | null>(null);
  const [sheetIdx, setSheetIdx] = useState(0);
  const [map, setMap] = useState<ExcelTarget[]>([]);
  const [target, setTarget] = useState<"current" | "new">(list ? "current" : "new");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const sheet = sheets?.[sheetIdx];
  const header = sheet?.rows[0] ?? [];
  const body = useMemo(() => (sheet?.rows.slice(1) ?? []).filter(r => r.some(Boolean)), [sheet]);

  const pickSheet = (all: Sheet[], i: number) => {
    setSheetIdx(i);
    const rows = all[i]?.rows ?? [];
    setMap((rows[0] ?? []).map((h, c) => guess(h, rows, c, target === "current" ? list : null)));
  };

  const load = async (f: File) => {
    setBusy(true); setErr(""); setSheets(null);
    try {
      const fd = new FormData();
      fd.append("file", f);
      const res = await fetch(`${API_BASE}/api/import/xlsx`, { method: "POST", headers: authHeaders(), body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data?.detail === "string" ? data.detail : `Ошибка ${res.status}`);
      setFile(f.name); setName(f.name.replace(/\.xlsx?$/i, ""));
      setSheets(data.sheets); pickSheet(data.sheets, Math.max(0, data.sheets.findIndex((s: Sheet) => s.rows.length > 1)));
    } catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };

  const keyCol = map.indexOf("key");
  const keys = keyCol < 0 ? [] : body.map(r => (r[keyCol] ?? "").trim().toUpperCase());
  const validKeys = Array.from(new Set(keys.filter(k => KEY_RE.test(k))));
  const ready = !!sheet && keyCol >= 0 && validKeys.length > 0 && (target === "current" ? !!list : !!name.trim());

  const run = () => {
    if (!ready) return;
    const newOwn: OwnField[] = [];
    const ownOf = new Map<number, string>();
    map.forEach((t, c) => {
      if (t === "new-own") {
        const id = `xl${Date.now().toString(36)}${c}`;
        newOwn.push({ id, name: (header[c] || `Колонка ${c + 1}`).trim().slice(0, 60), type: "text", options: [] });
        ownOf.set(c, id);
      } else if (t.startsWith("own:")) ownOf.set(c, t.slice(4));
    });
    const folderCol = map.indexOf("folder");
    const folders: Record<string, string> = {};
    const values: Record<string, Record<string, string>> = {};
    for (const r of body) {
      const key = (r[keyCol] ?? "").trim().toUpperCase();
      if (!KEY_RE.test(key)) continue;
      if (folderCol >= 0 && r[folderCol]?.trim()) folders[key] = r[folderCol].trim();
      for (const [c, id] of ownOf) {
        const v = (r[c] ?? "").trim();
        if (v) (values[key] ??= {})[id] = v;
      }
    }
    const jiraCols = Array.from(new Set(map.filter(t => t.startsWith("jira:")) as ColRef[]));
    onImport({ target, name: name.trim(), keys: validKeys, folders, jiraCols, newOwn, values, skipped: body.length - validKeys.length });
  };

  const targetOptions = (c: number) => [
    <option key="skip" value="skip">Не загружать</option>,
    <option key="key" value="key" disabled={keyCol >= 0 && keyCol !== c}>Ключ задачи Jira</option>,
    <option key="folder" value="folder">Папка списка</option>,
    <option key="new-own" value="new-own">Новое своё поле «{header[c] || `Колонка ${c + 1}`}»</option>,
    ...(target === "current" && list ? list.ownFields.map(f => <option key={f.id} value={`own:${f.id}`}>Своё поле: {f.name}</option>) : []),
    ...Object.values(FIELD_BY_ID).map(f => <option key={f.id} value={`jira:${f.id}`}>Колонка Jira: {f.name}</option>),
  ];

  return (
    <Modal open onClose={onClose} title="Импорт списка из Excel" size="max-w-4xl"
      footer={<div className="flex items-center justify-end gap-2">
        {sheet && <span className="mr-auto text-xs text-text-muted">
          {keyCol < 0 ? "Укажите колонку с ключом задачи" : `Задач: ${validKeys.length}${body.length - validKeys.length > 0 ? ` · строк без ключа: ${body.length - validKeys.length}` : ""}`}
        </span>}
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
        {!sheets && !err && <p className="text-xs text-text-muted">Первая строка листа — заголовки колонок. Обязательна колонка с ключами задач Jira (SBER911-123).</p>}

        {sheets && sheet && (
          <>
            <div className="flex flex-wrap items-center gap-3">
              {sheets.length > 1 && (
                <Select value={String(sheetIdx)} onChange={v => pickSheet(sheets, Number(v))} aria-label="Лист книги" className="w-56">
                  {sheets.map((s, i) => <option key={i} value={String(i)}>{s.name} · строк {Math.max(0, s.rows.length - 1)}</option>)}
                </Select>
              )}
              <label className="flex items-center gap-1.5 text-xs">
                <input type="radio" checked={target === "current"} disabled={!list} onChange={() => setTarget("current")} />
                В текущий список{list ? ` «${list.name}»` : ""}
              </label>
              <label className="flex items-center gap-1.5 text-xs">
                <input type="radio" checked={target === "new"} onChange={() => setTarget("new")} /> Новый список
              </label>
              {target === "new" && (
                <input value={name} onChange={e => setName(e.target.value)} maxLength={80} placeholder="Название списка" aria-label="Название нового списка"
                  className="min-w-0 flex-1 rounded-lg border border-border-main bg-[var(--color-input-bg)] px-2.5 py-1.5 text-sm text-text-main" />
              )}
            </div>

            <div className="max-h-[50vh] overflow-auto rounded-lg border border-border-main">
              <table className="w-full text-xs">
                <thead className="sticky top-0 z-10 bg-bg-subtle text-left text-text-muted">
                  <tr><th className="px-3 py-2 font-medium">Колонка файла</th><th className="px-3 py-2 font-medium">Пример</th><th className="px-3 py-2 font-medium">Поле списка</th></tr>
                </thead>
                <tbody>
                  {header.map((h, c) => (
                    <tr key={c} className="border-t border-border-main">
                      <td className="px-3 py-1.5 font-medium text-text-main">{h || `Колонка ${c + 1}`}</td>
                      <td className="max-w-[220px] truncate px-3 py-1.5 text-text-muted" title={body[0]?.[c]}>{body.find(r => r[c])?.[c] ?? ""}</td>
                      <td className="px-3 py-1.5">
                        <Select value={map[c] ?? "skip"} onChange={v => setMap(m => m.map((x, i) => (i === c ? v as ExcelTarget : x)))} searchable
                          aria-label={`Поле для колонки ${h || c + 1}`} className="w-full">
                          {targetOptions(c)}
                        </Select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-[11px] text-text-muted">
              Колонки Jira только добавляются в список — значения приходят из самой Jira. Свои поля и папки заполняются значениями из файла;
              у задач, уже бывших в списке, значения из файла заменяют прежние.
            </p>
          </>
        )}
      </div>
    </Modal>
  );
}
