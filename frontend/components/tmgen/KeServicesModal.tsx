"use client";

import { useEffect, useMemo, useState } from "react";
import { Pencil, Trash2 } from "lucide-react";
import { Badge, Button, INPUT_CLS, LABEL_CLS, Modal, Textarea } from "@/components/ui";
import { addKeService, deleteKeService, listKeServices, type KeServiceRow, type KeServicesView } from "@/lib/tmApi";

const SOURCE: Record<KeServiceRow["source"], { label: string; variant: "default" | "primary" | "info"; hint: string }> = {
  file: { label: "Файл", variant: "default", hint: "agents/tm_rules/ke-services.md — базовая таблица в репозитории" },
  shark: { label: "Shark", variant: "primary", hint: "Добавлено здесь; с тем же кодом КЭ заменяет строку файла" },
  confluence: { label: "Confluence", variant: "info", hint: "Живая таблица «Сервисы и КЭ» — по ней проставляются КЭ кейсов" },
};

/**
 * Справочник «КЭ — сервисы», который видит модель при генерации ТМ: файл правил, свои строки Shark и живая таблица
 * Confluence. Свои строки добавляются и правятся здесь (DATA_DIR/ke_services.json), файл и Confluence — только чтение.
 */
export default function KeServicesModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [view, setView] = useState<KeServicesView | null>(null);
  const [query, setQuery] = useState("");
  const [title, setTitle] = useState("");
  const [services, setServices] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError("");
    listKeServices().then(setView).catch(e => setError(String(e?.message ?? e)));
  }, [open]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = view?.rows ?? [];
    return q ? all.filter(r => r.title.toLowerCase().includes(q) || r.services.some(s => s.includes(q))) : all;
  }, [view, query]);

  const act = async (fn: () => Promise<KeServicesView>, after?: () => void) => {
    setBusy(true); setError("");
    try { setView(await fn()); after?.(); } catch (e) { setError(String((e as Error)?.message ?? e)); }
    finally { setBusy(false); }
  };
  const save = () => act(() => addKeService(title.trim(), services.split(/[\s,;]+/).filter(Boolean)),
    () => { setTitle(""); setServices(""); });
  const edit = (r: KeServiceRow) => { setTitle(r.title); setServices(r.services.join(", ")); };

  return (
    <Modal open={open} onClose={onClose} title="Справочник КЭ — сервисы" size="max-w-4xl"
      footer={
        <div className="space-y-2">
          <div className="flex items-end gap-2">
            <div className="w-72 flex-shrink-0">
              <label htmlFor="ke-title" className={LABEL_CLS}>КЭ с кодом</label>
              <input id="ke-title" value={title} onChange={e => setTitle(e.target.value)} placeholder="Чат [CI04510531]" className={INPUT_CLS} />
            </div>
            <div className="min-w-0 flex-1">
              <label htmlFor="ke-services" className={LABEL_CLS}>Сервисы через запятую</label>
              <Textarea id="ke-services" rows={1} value={services} onChange={e => setServices(e.target.value)}
                placeholder="chat-message-service, chat-web-gate" />
            </div>
            <Button variant="primary" loading={busy} disabled={!title.trim() || !services.trim()} onClick={save}>Сохранить</Button>
          </div>
          <p className="text-[11px] text-text-muted">КЭ с кодом, который уже есть в файле, заменит его строку в промте. Файл правил не меняется.</p>
          {error && <p className="text-xs text-red-500">{error}</p>}
        </div>
      }>
      <div className="mb-3 flex items-center gap-3">
        <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Поиск по КЭ или сервису" aria-label="Поиск по справочнику КЭ"
          className={`${INPUT_CLS} max-w-xs`} />
        <span className="text-xs text-text-muted">
          {view ? `строк: ${rows.length}${view.confluence ? "" : " · Confluence недоступен — показаны файл и свои строки"}` : "Загрузка…"}
        </span>
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border-main text-left text-xs uppercase tracking-wide text-text-muted">
            <th className="py-2 pr-3 font-semibold">КЭ</th>
            <th className="py-2 pr-3 font-semibold">Сервисы</th>
            <th className="w-28 py-2 pr-3 font-semibold">Источник</th>
            <th className="w-16 py-2" />
          </tr>
        </thead>
        <tbody>
          {rows.map(r => (
            <tr key={r.source + r.title} className={`border-b border-border-main align-top ${r.replaced ? "opacity-50" : ""}`}>
              <td className="py-2 pr-3 font-medium text-text-main">{r.title}</td>
              <td className="py-2 pr-3 text-xs text-text-muted break-words">{r.services.join(", ")}</td>
              <td className="py-2 pr-3" title={r.replaced ? "Заменена строкой Shark" : SOURCE[r.source].hint}>
                <Badge variant={SOURCE[r.source].variant}>{SOURCE[r.source].label}</Badge>
                {r.replaced && <span className="mt-0.5 block text-[11px] text-text-muted">заменена</span>}
              </td>
              <td className="py-2 text-right whitespace-nowrap">
                {r.source !== "confluence" && (
                  <button type="button" onClick={() => edit(r)} aria-label={`Изменить ${r.title}`}
                    title={r.source === "file" ? "Скопировать в форму: сохранение заменит строку файла" : "Изменить"}
                    className="rounded p-1 text-text-muted hover:text-primary"><Pencil className="h-3.5 w-3.5" /></button>
                )}
                {r.source === "shark" && (
                  <button type="button" disabled={busy} onClick={() => act(() => deleteKeService(r.title))} aria-label={`Удалить ${r.title}`}
                    title="Удалить свою строку" className="rounded p-1 text-text-muted hover:text-red-500"><Trash2 className="h-3.5 w-3.5" /></button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Modal>
  );
}
