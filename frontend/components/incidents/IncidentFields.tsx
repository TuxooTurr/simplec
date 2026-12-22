"use client";

import { useState, type ReactNode } from "react";
import { Select } from "@/components/ui/Select";
import { INPUT } from "@/components/incidents/ui";
import { PRIORITY_LABEL } from "@/components/incidents/draft";
import type { IncCatalog, IncMessage, IncPriority } from "@/lib/incidentGenApi";

type Kind = "text" | "area" | "bool" | "date" | "enum" | "priority" | "ci";
/** path — поле сообщения, вложенное через точку. nullable — пустое значение уходит как null. */
interface Field { path: string; label: string; kind: Kind; nullable?: boolean }

const GROUPS: { title: string; fields: Field[] }[] = [
  { title: "Основное", fields: [
    { path: "itService.code", label: "Услуга (КЭ)", kind: "ci" },
    { path: "title", label: "Заголовок", kind: "text" },
    { path: "description", label: "Описание", kind: "area" },
    { path: "priorityCode", label: "Приоритет", kind: "priority" },
    { path: "incType", label: "Тип инцидента", kind: "enum" },
    { path: "stateCode", label: "Статус", kind: "enum" },
    { path: "largeScale", label: "Массовый", kind: "bool" },
    { path: "potentialVPI", label: "Потенциальный ВПИ", kind: "bool" },
    { path: "impactCustomService", label: "Влияет на клиентский сервис", kind: "bool" },
  ] },
  { title: "Регистрация", fields: [
    { path: "businessId", label: "Номер инцидента", kind: "text" },
    { path: "creationType", label: "Способ создания", kind: "enum" },
    { path: "priorityMethod", label: "Как определён приоритет", kind: "enum" },
    { path: "systemCreatedBy", label: "Система-источник (КЭ)", kind: "text", nullable: true },
    { path: "standType", label: "Тип стенда", kind: "enum", nullable: true },
    { path: "registeredByEventId", label: "Зарегистрирован по событию", kind: "bool" },
    { path: "isAutoHealing", label: "Автовосстановление", kind: "bool", nullable: true },
    { path: "expired", label: "Просрочен", kind: "bool" },
    { path: "standIn", label: "Stand-in", kind: "bool" },
  ] },
  { title: "Время", fields: [
    { path: "createdAt", label: "Создан", kind: "date", nullable: true },
    { path: "updatedAt", label: "Обновлён", kind: "date", nullable: true },
    { path: "postedBySberESM", label: "Отправлен из Sber ESM", kind: "date", nullable: true },
    { path: "startDate", label: "Начало", kind: "date", nullable: true },
    { path: "factStartDate", label: "Фактическое начало", kind: "date", nullable: true },
    { path: "targetDate", label: "Срок решения", kind: "date", nullable: true },
    { path: "finishDate", label: "Окончание", kind: "date", nullable: true },
    { path: "factFinishDate", label: "Фактическое окончание", kind: "date", nullable: true },
    { path: "closeDate", label: "Закрыт", kind: "date", nullable: true },
  ] },
  { title: "Исполнитель и решение", fields: [
    { path: "workGroup", label: "Рабочая группа", kind: "text", nullable: true },
    { path: "assignee.personalNumber", label: "Исполнитель: табельный", kind: "text", nullable: true },
    { path: "assignee.idBhb", label: "Исполнитель: idBhb", kind: "text", nullable: true },
    { path: "assignee.idEps", label: "Исполнитель: idEps", kind: "text", nullable: true },
    { path: "createdBy.personalNumber", label: "Автор: табельный", kind: "text", nullable: true },
    { path: "createdBy.idBhb", label: "Автор: idBhb", kind: "text", nullable: true },
    { path: "createdBy.idEps", label: "Автор: idEps", kind: "text", nullable: true },
    { path: "reasonINC", label: "Причина", kind: "text", nullable: true },
    { path: "resolutionDescription", label: "Описание решения", kind: "area", nullable: true },
    { path: "configurationElement", label: "Конфигурационный элемент", kind: "text", nullable: true },
  ] },
  { title: "Служебное", fields: [
    { path: "id", label: "id сообщения", kind: "text" },
    { path: "itService.guid", label: "guid услуги", kind: "text", nullable: true },
    { path: "integrationHubId", label: "integrationHubId", kind: "text", nullable: true },
  ] },
];
const KNOWN = new Set(GROUPS.flatMap(g => g.fields.map(f => f.path.split(".")[0])));

/** Понятные подписи известных кодов; кода нет в списке — показывается сам код. */
const CODE_LABEL: Record<string, string> = {
  AVAILABILITY_INC: "Доступность", PERFORMANCE_INC: "Производительность", USER_INC: "Пользовательский", CONFIG_INC: "Конфигурация",
  DATA_QUALITY_INC: "Качество данных", PROD_STAND_INC: "Стенд",
  REGISTERED: "Зарегистрирован", INWORKGROUP_ASSIGNED: "Назначен на группу", IN_WORK: "В работе", WAITING: "Ожидание",
  RESOLVED: "Решён", COMPLETED: "Выполнен", CLOSED: "Закрыт",
  MANUALLY: "Вручную", MONITORING_SYSTEM: "Система мониторинга", ENGINEER_INTERFACE: "Интерфейс инженера", AUTO: "Автоматически", PSI: "ПСИ",
};

const get = (m: IncMessage, path: string): unknown =>
  path.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as IncMessage)[k] : undefined), m);
function set(m: IncMessage, path: string, value: unknown): IncMessage {
  const [k, ...rest] = path.split(".");
  if (!rest.length) return { ...m, [k]: value };
  const inner = m[k] && typeof m[k] === "object" ? (m[k] as IncMessage) : {};
  return { ...m, [k]: set(inner, rest.join("."), value) };
}

/** 2026-12-04T13:45:41.165981000Z ↔ поле «дата и время» (местное время браузера). */
function toLocal(v: unknown): string {
  if (typeof v !== "string" || !v) return "";
  const d = new Date(v.replace(/(\.\d{3})\d*Z$/, "$1Z"));
  return Number.isNaN(d.getTime()) ? "" : new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}
const fromLocal = (v: string) => new Date(v).toISOString().replace(/(\.\d{3})Z$/, "$1000000Z");

const CUSTOM = "__custom__", NULL = "__null__";

/** Список известных значений + «Своё значение…»: полного справочника Sber ESM в проекте нет. */
function EnumInput({ value, options, nullable, label, onChange }: {
  value: unknown; options: string[]; nullable?: boolean; label: string; onChange: (v: string | null) => void;
}) {
  const [custom, setCustom] = useState(false);
  const cur = value == null ? "" : String(value);
  if (custom) return (
    <input autoFocus defaultValue={cur} aria-label={label} placeholder="Код значения" className={`${INPUT} font-mono text-xs`}
      onBlur={e => { const v = e.target.value.trim(); if (v || nullable) onChange(v || null); setCustom(false); }}
      onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
  );
  const all = cur && !options.includes(cur) ? [cur, ...options] : options;
  return (
    <Select value={cur || NULL} aria-label={label} onChange={v => (v === CUSTOM ? setCustom(true) : onChange(v === NULL ? null : v))}>
      {(nullable || !cur) && <option value={NULL}>— не задано —</option>}
      {all.map(o => <option key={o} value={o}>{CODE_LABEL[o] ? `${CODE_LABEL[o]} · ${o}` : o}</option>)}
      <option value={CUSTOM}>Своё значение…</option>
    </Select>
  );
}

/**
 * Поля инцидента таблицей: слева название (и имя поля в сообщении), справа значение — выпадающий список, дата или текст.
 * onChange — готовое новое сообщение и поле, которое изменилось; смена КЭ отдаётся отдельно: с ней меняется и описание.
 */
export default function IncidentFields({ message, cat, busy, onChange, onCi, extra }: {
  message: IncMessage;
  cat: IncCatalog;
  busy?: boolean;
  onChange: (m: IncMessage, path: string, isDate: boolean) => void;
  onCi: (ci: string) => void;
  /** Строки после основных полей (инструкция). */
  extra?: ReactNode;
}) {
  const control = (f: Field) => {
    const v = get(message, f.path);
    const put = (x: unknown) => onChange(set(message, f.path, x), f.path, f.kind === "date");
    const text = v == null ? "" : String(v);
    switch (f.kind) {
      case "ci": return (
        <Select value={text} onChange={onCi} disabled={busy} aria-label={f.label} searchable searchPlaceholder="КЭ или название">
          {!cat.services.some(s => s.ci === text) && <option value={text}>{text || "— не выбрана —"}</option>}
          {cat.services.map(s => <option key={s.ci} value={s.ci}>{`${s.name} · ${s.ci}`}</option>)}
        </Select>);
      case "priority": return (
        <Select value={text} onChange={put} aria-label={f.label}>
          {!cat.priorities.includes(text as IncPriority) && <option value={text}>{text || "— не задан —"}</option>}
          {cat.priorities.map(p => <option key={p} value={p}>{PRIORITY_LABEL[p]}</option>)}
        </Select>);
      case "enum": return <EnumInput value={v} options={cat.fieldOptions[f.path] ?? []} nullable={f.nullable} label={f.label} onChange={put} />;
      case "bool": return (
        <Select value={v == null ? NULL : String(v)} aria-label={f.label} onChange={x => put(x === NULL ? null : x === "true")}>
          {(f.nullable || v == null) && <option value={NULL}>— не задано —</option>}
          <option value="false">Нет</option>
          <option value="true">Да</option>
        </Select>);
      case "date": return (
        <input type="datetime-local" step={1} value={toLocal(v)} aria-label={f.label} className={INPUT}
          onChange={e => put(e.target.value ? fromLocal(e.target.value) : null)} />);
      case "area": return (
        <textarea value={text} rows={f.path === "description" ? 9 : 2} aria-label={f.label} className={`${INPUT} resize-y leading-relaxed`}
          onChange={e => put(e.target.value || (f.nullable ? null : ""))} />);
      default: return (
        <input value={text} aria-label={f.label} maxLength={f.path === "title" ? 255 : undefined} placeholder={f.nullable ? "не задано" : undefined}
          className={INPUT} onChange={e => put(e.target.value || (f.nullable ? null : ""))} />);
    }
  };
  const other = Object.entries(message).filter(([k]) => !KNOWN.has(k));

  return (
    <table className="w-full table-fixed text-sm">
      <colgroup><col className="w-[230px]" /><col /></colgroup>
      {GROUPS.map((g, gi) => (
        <tbody key={g.title}>
          <tr><th colSpan={2} scope="colgroup" className="bg-bg-subtle px-3 py-1.5 text-left text-xs font-semibold text-text-muted">{g.title}</th></tr>
          {g.fields.map(f => (
            <tr key={f.path} className="border-t border-border-main align-top">
              <th scope="row" className="px-3 py-2 text-left font-normal text-text-main">{f.label}
                <span className="block truncate font-mono text-[11px] text-text-muted">{f.path}</span></th>
              <td className="px-3 py-1.5">{control(f)}</td>
            </tr>
          ))}
          {gi === 0 && extra}
        </tbody>
      ))}
      {other.length > 0 && (
        <tbody>
          <tr><th colSpan={2} scope="colgroup" className="bg-bg-subtle px-3 py-1.5 text-left text-xs font-semibold text-text-muted">Другие поля сообщения</th></tr>
          {other.map(([k, v]) => (
            <tr key={k} className="border-t border-border-main align-top">
              <th scope="row" className="truncate px-3 py-2 text-left font-mono text-xs font-normal text-text-main">{k}</th>
              <td className="px-3 py-1.5">{v !== null && typeof v === "object"
                ? <code className="block break-all py-1 font-mono text-xs text-text-muted">{JSON.stringify(v)}</code>
                : <input value={v == null ? "" : String(v)} aria-label={k} className={INPUT}
                    onChange={e => {
                      const x = e.target.value;
                      const typed = typeof v === "number" && x.trim() && !Number.isNaN(Number(x)) ? Number(x)
                        : typeof v === "boolean" && /^(true|false)$/.test(x) ? x === "true" : x || null;
                      onChange({ ...message, [k]: typed }, k, false);
                    }} />}</td>
            </tr>
          ))}
        </tbody>
      )}
    </table>
  );
}
