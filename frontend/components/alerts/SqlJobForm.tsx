"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { Select } from "@/components/ui";
import SqlEditor from "@/components/alerts/SqlEditor";
import { listTestDataConnections, type JobDef, type TestDataConnection } from "@/lib/api";

/** Черновик джоба. Папка — папка алертов, её выбирает общее поле «Папка» окна скрипта. */
export interface SqlJobDraft { name: string; connectionId: string; sql: string }

export const SQL_JOB_TEMPLATE = "UPDATE qrtz_triggers SET next_fire_time = {nextfiretime} WHERE trigger_name = ''";

export const emptySqlJob = (): SqlJobDraft => ({ name: "", connectionId: "", sql: SQL_JOB_TEMPLATE });

export const sqlJobDraft = (j: JobDef): SqlJobDraft => ({ name: j.name, connectionId: j.connection_id, sql: j.update_sql });

/**
 * Форма SQL Job — как создание джоба: имя, база данных, SQL-скрипт. Папку (папку алертов) и сохранение даёт окно
 * скрипта. Без флажка доступности для мониторинга.
 */
export default function SqlJobForm({ value, onChange, inputCls, labelCls }: {
  value: SqlJobDraft;
  onChange: (v: SqlJobDraft) => void;
  inputCls: string;
  labelCls: string;
}) {
  const [connections, setConnections] = useState<TestDataConnection[] | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const set = (p: Partial<SqlJobDraft>) => onChange({ ...value, ...p });

  useEffect(() => {
    let alive = true;
    listTestDataConnections()
      .then(cs => {
        if (!alive) return;
        setConnections(cs);
        // Первая база — по умолчанию, как в прежней форме джоба.
        if (!value.connectionId && cs[0]) onChange({ ...value, connectionId: cs[0].id });
      })
      .catch(e => { if (alive) { setConnections([]); setLoadErr((e as Error).message); } });
    return () => { alive = false; };
    // Списки грузим один раз при открытии формы.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="space-y-5">
      <div>
        <label className={labelCls} htmlFor="sqljob-name">Имя джоба *</label>
        <input id="sqljob-name" value={value.name} onChange={e => set({ name: e.target.value })} className={inputCls}
          placeholder="Например: Запуск отчёта продаж" />
      </div>

      <div>
        <label className={labelCls}>База данных *</label>
        {connections === null ? (
          <p className="flex items-center gap-2 text-xs text-text-muted"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Загружаю подключения…</p>
        ) : (
          <Select value={value.connectionId} onChange={v => set({ connectionId: v })} aria-label="База данных">
            <option value="">— Выберите подключение —</option>
            {connections.map(c => (
              <option key={c.id} value={c.id}>{c.display_name} ({c.driver_name} · {c.host}:{c.port}/{c.db_name})</option>
            ))}
          </Select>
        )}
        {connections?.length === 0 && !loadErr && <p className="mt-1 text-xs text-amber-600">Нет подключений. Добавьте БД в настройках.</p>}
        {loadErr && <p className="mt-1 text-xs text-red-600">Не удалось загрузить подключения: {loadErr}</p>}
      </div>

      <div>
        <label className={labelCls}>SQL-скрипт *</label>
        <SqlEditor value={value.sql} onChange={sql => set({ sql })} rows={10}
          placeholder="UPDATE qrtz_triggers SET next_fire_time = {nextfiretime} WHERE trigger_name = 'myJob'" />
        <p className="mt-1 text-[11px] text-text-muted">
          <code className="rounded bg-bg-muted px-1">{"{nextfiretime}"}</code> заменяется на epoch-мс (время запуска + 30 сек).
        </p>
      </div>

    </div>
  );
}
