"use client";

import { Select } from "@/components/ui/Select";
import { INPUT } from "@/components/incidents/ui";
import { MPR_SCENARIOS, parseCis, type MprExample, type MprParams, type MprScenario } from "@/lib/mprGenApi";

/** Черновик параметров цепочки: связанные CI — текстом (как их вставляют из таблицы), в запрос — списком. */
export interface MprDraft { example_id: string; service_ci: string; ir_ci: string; server_prefix: string; cis: string }

export const toParams = (d: MprDraft): MprParams => ({
  example_id: d.example_id, service_ci: d.service_ci.trim(), ir_ci: d.ir_ci.trim(), server_prefix: d.server_prefix.trim(),
  related_cis: parseCis(d.cis),
});
export const toDraft = (p: MprParams): MprDraft => ({
  example_id: p.example_id, service_ci: p.service_ci, ir_ci: p.ir_ci, server_prefix: p.server_prefix, cis: p.related_cis.join("\n"),
});

/** Почему цепочку нельзя отправить; пусто — можно. */
export function draftProblem(d: MprDraft): string {
  if (!d.example_id) return "Выберите пример МПР";
  if (!d.service_ci.trim()) return "Укажите CI услуги";
  if (!d.ir_ci.trim()) return "Укажите CI ИР";
  if (!d.server_prefix.trim()) return "Укажите префикс сервера";
  if (!parseCis(d.cis).length) return "Укажите связанные CI";
  return "";
}

const LABEL = "mb-1 block text-xs font-semibold text-text-muted";
const CUSTOM = "__custom__";

/**
 * Параметры цепочки МПР — общие для формы раздела, корзины и значений по умолчанию в настройках:
 * услуга (sb_service), ИР, префикс имени сервера и связанные CI (КЭ серверов).
 */
export default function MprParamsFields({ draft, onChange, prefixes, idPrefix }: {
  draft: MprDraft;
  onChange: (patch: Partial<MprDraft>) => void;
  prefixes: { value: string; label: string }[];
  idPrefix: string;
}) {
  const known = prefixes.some(p => p.value === draft.server_prefix);
  const count = parseCis(draft.cis).length;
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
      <label className="block">
        <span className={LABEL}>CI тестируемой услуги (sb_service)</span>
        <input value={draft.service_ci} onChange={e => onChange({ service_ci: e.target.value })} placeholder="CI00641491"
          className={`${INPUT} font-mono text-xs`} />
      </label>
      <label className="block">
        <span className={LABEL}>CI ИР (к нему привязываются серверы)</span>
        <input value={draft.ir_ci} onChange={e => onChange({ ir_ci: e.target.value })} placeholder="CI06332747"
          className={`${INPUT} font-mono text-xs`} />
      </label>
      <div className="md:col-span-2 grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_200px]">
        <label className="block">
          <span className={LABEL}>Тип услуги → префикс имени сервера (tps_name)</span>
          <Select value={known ? draft.server_prefix : CUSTOM} aria-label="Префикс сервера"
            onChange={v => onChange({ server_prefix: v === CUSTOM ? "" : v })}>
            {prefixes.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
            <option value={CUSTOM}>Свой префикс…</option>
          </Select>
        </label>
        <label className="block">
          <span className={LABEL}>Префикс</span>
          <input id={`${idPrefix}-prefix`} value={draft.server_prefix} onChange={e => onChange({ server_prefix: e.target.value })}
            placeholder="tvlds-pprb" className={`${INPUT} font-mono text-xs`} />
        </label>
      </div>
      <label className="block md:col-span-2">
        <span className={LABEL}>Связанные CI (КЭ серверов) · {count}</span>
        <textarea value={draft.cis} onChange={e => onChange({ cis: e.target.value })} rows={5} spellCheck={false}
          placeholder="По одному в строке, через запятую или пробел"
          className={`${INPUT} resize-y font-mono text-[11px] leading-relaxed`} />
      </label>
    </div>
  );
}

/**
 * Переключатель сценария МПР Change | Run с числом примеров в каждом — в разделе и в окне корзины.
 * Сценарий задаёт сам пример МПР, переключатель отбирает примеры.
 */
export function MprScenarioSwitch({ value, onChange, examples, size = "md" }: {
  value: MprScenario;
  onChange: (s: MprScenario) => void;
  examples: MprExample[];
  size?: "sm" | "md";
}) {
  return (
    <div role="radiogroup" aria-label="Сценарий МПР" className="inline-flex flex-none rounded-lg border border-border-main bg-bg-subtle p-0.5">
      {MPR_SCENARIOS.map(sc => {
        const on = sc.value === value;
        const n = examples.filter(e => e.scenario === sc.value).length;
        return (
          <button key={sc.value} type="button" role="radio" aria-checked={on} title={`Примеры ${sc.label}`} onClick={() => onChange(sc.value)}
            className={`whitespace-nowrap rounded-md font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40
              ${size === "sm" ? "px-2.5 py-1 text-xs" : "px-3 py-1.5 text-sm"}
              ${on ? "bg-bg-card text-text-main shadow-sm" : "text-text-muted hover:text-text-main"}`}>
            {sc.label} <span className="text-text-muted font-normal">{n}</span>
          </button>
        );
      })}
    </div>
  );
}
