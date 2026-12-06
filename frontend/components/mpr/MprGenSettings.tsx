"use client";

import { useEffect, useState } from "react";
import { Loader2, Plug, Save } from "lucide-react";
import { BTN, BTN_PRIMARY, INPUT } from "@/components/incidents/ui";
import { Select } from "@/components/ui/Select";
import MprParamsFields, { type MprDraft } from "@/components/mpr/MprParamsFields";
import { listKafkaConnections, testKafkaConnection, type KafkaConnection } from "@/lib/kafkaApi";
import { parseCis, saveMprSettings, type MprSettings } from "@/lib/mprGenApi";

const LABEL = "block text-xs font-medium text-text-muted mb-1";
const pretty = (v: unknown) => JSON.stringify(v, null, 2);

/**
 * Настройки генератора МПР: куда слать (подключение из «Просмотра Kafka» — там адреса брокеров, топики CMDB и МПР, партиция),
 * префикс номера МПР, значения по умолчанию для формы и новых корзин, шаблон КЭ сервера (пусто — встроенный).
 */
export default function MprGenSettings({ initial, serverTemplate, prefixes, onSaved }: {
  initial: MprSettings;
  serverTemplate: Record<string, unknown>;
  prefixes: { value: string; label: string }[];
  onSaved: (s: MprSettings) => void;
}) {
  const [s, setS] = useState(initial);
  const [defaults, setDefaults] = useState<MprDraft>({ example_id: "-", service_ci: initial.service_ci, ir_ci: initial.ir_ci,
    server_prefix: initial.server_prefix, cis: initial.related_cis.join("\n") });
  const [tpl, setTpl] = useState(Object.keys(initial.server_template ?? {}).length ? pretty(initial.server_template) : "");
  const [kafka, setKafka] = useState<KafkaConnection[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => { listKafkaConnections().then(setKafka, () => undefined); }, []);
  const set = (p: Partial<MprSettings>) => { setS(x => ({ ...x, ...p })); setMsg(null); if ("kafka_connection_id" in p) setTestMsg(null); };

  const save = async () => {
    let template: Record<string, unknown> = {};
    if (tpl.trim()) {
      try {
        const v = JSON.parse(tpl) as unknown;
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("нужен JSON-объект");
        template = v as Record<string, unknown>;
      } catch (e) { setMsg({ ok: false, text: `Шаблон КЭ сервера: ${(e as Error).message}` }); return; }
    }
    setBusy(true); setMsg(null);
    try {
      const r = await saveMprSettings({ ...s, service_ci: defaults.service_ci, ir_ci: defaults.ir_ci, server_prefix: defaults.server_prefix,
        related_cis: parseCis(defaults.cis), server_template: template });
      onSaved(r.settings); setMsg({ ok: true, text: "Сохранено" });
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
    setBusy(false);
  };
  const test = async () => {
    setTesting(true); setTestMsg(null);
    try { const r = await testKafkaConnection(s.kafka_connection_id); setTestMsg({ ok: true, text: `Kafka отвечает · топиков: ${r.topics_count}` }); }
    catch (e) { setTestMsg({ ok: false, text: (e as Error).message }); }
    setTesting(false);
  };

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-border-main bg-bg-card p-4 space-y-3">
        <h3 className="text-sm font-semibold text-text-main">Куда отправлять</h3>
        <div className="grid grid-cols-[1fr_110px_160px] gap-3">
          <label className="block"><span className={LABEL}>Подключение Kafka (брокеры — в «Просмотре Kafka»)</span>
            <Select value={s.kafka_connection_id} onChange={v => set({ kafka_connection_id: v })} aria-label="Подключение Kafka" placeholder="— не выбрано —">
              {kafka.map(k => <option key={k.id} value={k.id}>{k.name}</option>)}
            </Select></label>
          <label className="block"><span className={LABEL}>Партиция</span>
            <input type="number" min={0} value={s.partition ?? ""} placeholder="авто"
              onChange={e => set({ partition: e.target.value === "" ? null : Math.max(0, Number(e.target.value)) })} className={INPUT} /></label>
          <label className="block"><span className={LABEL}>Префикс номера МПР</span>
            <input value={s.number_prefix} onChange={e => set({ number_prefix: e.target.value })} className={`${INPUT} font-mono text-xs`} /></label>
          <label className="block col-span-3 md:col-span-1"><span className={LABEL}>Топик CMDB (шаги 1–2: КЭ серверов, связи с ИР)</span>
            <input value={s.cmdb_topic} onChange={e => set({ cmdb_topic: e.target.value })} className={`${INPUT} font-mono text-xs`} /></label>
          <label className="block col-span-3 md:col-span-2"><span className={LABEL}>Топик МПР (шаги 3–4: МПР, связи МПР–КЭ)</span>
            <input value={s.mpr_topic} onChange={e => set({ mpr_topic: e.target.value })} className={`${INPUT} font-mono text-xs`} /></label>
        </div>
        <div className="flex items-center gap-3">
          <button type="button" className={BTN} disabled={!s.kafka_connection_id || testing} onClick={() => void test()}>
            {testing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plug className="w-4 h-4" />} {testing ? "Проверяю…" : "Проверить подключение"}</button>
          {testMsg && <span className={`text-sm ${testMsg.ok ? "text-green-700 dark:text-green-400" : "text-red-600 dark:text-red-400"}`}>{testMsg.text}</span>}
        </div>
      </section>

      <section className="rounded-xl border border-border-main bg-bg-card p-4 space-y-3">
        <h3 className="text-sm font-semibold text-text-main">По умолчанию для формы и новых корзин</h3>
        <MprParamsFields draft={defaults} onChange={p => { setDefaults(d => ({ ...d, ...p })); setMsg(null); }} prefixes={prefixes} idPrefix="mpr-defaults" />
      </section>

      <section className="rounded-xl border border-border-main bg-bg-card p-4 space-y-3">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-text-main">Шаблон КЭ сервера (device2m1_911)</h3>
          <span className="flex-1" />
          {!tpl.trim() && <button type="button" className={BTN} onClick={() => setTpl(pretty(serverTemplate))}>Править встроенный</button>}
          {tpl.trim() && <button type="button" className={BTN} onClick={() => { setTpl(""); setMsg(null); }}>Вернуть встроенный</button>}
        </div>
        <p className="text-xs text-text-muted">Пусто — встроенный шаблон. <code className="font-mono">logical_name</code>, <code className="font-mono">tps_name</code>,
          {" "}<code className="font-mono">display_name</code> и <code className="font-mono">ctl_validfrom</code> подставляются при отправке.</p>
        {tpl.trim() && <textarea value={tpl} onChange={e => { setTpl(e.target.value); setMsg(null); }} rows={12} spellCheck={false}
          aria-label="Шаблон КЭ сервера" className={`${INPUT} resize-y font-mono text-[11px] leading-relaxed`} />}
      </section>

      <div className="flex items-center justify-end gap-3">
        {msg && <span className={`text-sm ${msg.ok ? "text-green-700 dark:text-green-400" : "text-red-600 dark:text-red-400"}`}>{msg.text}</span>}
        <button type="button" className={BTN_PRIMARY} disabled={busy} onClick={() => void save()}>
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Сохранить</button>
      </div>
    </div>
  );
}
