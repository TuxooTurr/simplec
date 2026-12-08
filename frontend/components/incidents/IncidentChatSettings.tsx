"use client";

import { useEffect, useState } from "react";
import { Check, Loader2, Plug, Save } from "lucide-react";
import { BTN, BTN_PRIMARY, INPUT } from "@/components/incidents/ui";
import { listKafkaConnections, testKafkaConnection, type KafkaConnection } from "@/lib/kafkaApi";
import { saveChatSettings, type ChatSettings, type ChatState } from "@/lib/incidentChatApi";

const LABEL = "block text-xs font-medium text-text-muted mb-1";

/**
 * Настройки генератора чата: куда слать (подключение из «Просмотра Kafka», топик agent-in), имена агентов, заголовок чата
 * и пауза между созданием чата и передачей инцидента, следующий номер чата. Ключ подписи JWT — A2A_JWT_SECRET из окружения.
 */
export default function IncidentChatSettings({ initial, onSaved }: { initial: ChatSettings; onSaved: (s: ChatState) => void }) {
  const [s, setS] = useState(initial);
  const [kafka, setKafka] = useState<KafkaConnection[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);
  useEffect(() => { listKafkaConnections().then(setKafka, () => undefined); }, []);
  const set = (p: Partial<ChatSettings>) => { setS(x => ({ ...x, ...p })); setMsg(null); };

  const save = async () => {
    setBusy(true); setMsg(null);
    try { onSaved(await saveChatSettings(s)); setMsg({ ok: true, text: "Сохранено" }); }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
    setBusy(false);
  };
  const test = async () => {
    setTesting(true); setMsg(null);
    try { const r = await testKafkaConnection(s.kafka_connection_id); setMsg({ ok: true, text: `Kafka отвечает · топиков: ${r.topics_count}` }); }
    catch (e) { setMsg({ ok: false, text: (e as Error).message }); }
    setTesting(false);
  };
  const text = (key: keyof ChatSettings, label: string, mono = true) => (
    <label className="block"><span className={LABEL}>{label}</span>
      <input value={String(s[key] ?? "")} onChange={e => set({ [key]: e.target.value } as Partial<ChatSettings>)}
        className={`${INPUT} ${mono ? "font-mono text-xs" : ""}`} /></label>
  );

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-border-main bg-bg-card p-4 space-y-3">
        <h3 className="text-sm font-semibold text-text-main">Куда отправлять</h3>
        <div className="grid grid-cols-[1fr_1fr_110px] gap-3">
          <label className="block"><span className={LABEL}>Подключение Kafka (из «Просмотра Kafka»)</span>
            <select value={s.kafka_connection_id} onChange={e => set({ kafka_connection_id: e.target.value })} className={INPUT}>
              <option value="">— не выбрано —</option>
              {kafka.map(k => <option key={k.id} value={k.id}>{k.name}</option>)}
            </select></label>
          {text("topic", "Топик")}
          <label className="block"><span className={LABEL}>Партиция</span>
            <input type="number" min={0} value={s.partition ?? ""} placeholder="авто"
              onChange={e => set({ partition: e.target.value === "" ? null : Math.max(0, Number(e.target.value)) })} className={INPUT} /></label>
        </div>
        <button type="button" className={BTN} disabled={!s.kafka_connection_id || testing} onClick={() => void test()}>
          {testing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plug className="w-4 h-4" />} Проверить подключение</button>
      </section>

      <section className="rounded-xl border border-border-main bg-bg-card p-4 space-y-3">
        <h3 className="text-sm font-semibold text-text-main">Агенты <span className="font-normal text-text-muted">· JWT подписывается ключом A2A_JWT_SECRET из окружения</span></h3>
        <div className="grid grid-cols-2 gap-3">
          {text("sender", "Отправитель")}
          {text("sender_id_aef", "senderIdAEF")}
          {text("assistant_agent", "Создаёт чат (ассистент)")}
          {text("channel_agent", "Принимает инцидент (канальный агент)")}
        </div>
      </section>

      <section className="rounded-xl border border-border-main bg-bg-card p-4 space-y-3">
        <h3 className="text-sm font-semibold text-text-main">Чат <span className="font-normal text-text-muted">· подстановки {"{chat}"} — номер чата, {"{inc}"} — номер на обработку, {"{ci}"} — КЭ</span></h3>
        {text("chat_title", "Заголовок чата", false)}
        <label className="block"><span className={LABEL}>Описание чата</span>
          <textarea rows={2} value={s.chat_description} onChange={e => set({ chat_description: e.target.value })} className={`${INPUT} font-mono text-xs`} /></label>
        <div className="grid grid-cols-3 gap-3">
          <label className="block"><span className={LABEL}>Следующий номер чата</span>
            <input type="number" min={1} value={s.next_chat} onChange={e => set({ next_chat: Math.max(1, Number(e.target.value) || 1) })} className={INPUT} />
            <span className="mt-1 block text-[11px] text-text-muted font-mono">IM{String(s.next_chat).padStart(8, "0")}</span></label>
          <label className="block"><span className={LABEL}>Пауза перед обработкой, сек</span>
            <input type="number" min={0} max={300} value={s.wait_sec} onChange={e => set({ wait_sec: Math.min(300, Math.max(0, Number(e.target.value) || 0)) })} className={INPUT} />
            <span className="mt-1 block text-[11px] text-text-muted">чат должен успеть появиться</span></label>
          <label className="block"><span className={LABEL}>eventObjectId</span>
            <input type="number" min={0} value={s.event_object_id} onChange={e => set({ event_object_id: Math.max(0, Number(e.target.value) || 0) })} className={INPUT} />
            <span className="mt-1 block text-[11px] text-text-muted">как в ноутбуке; назначение не проверено</span></label>
        </div>
      </section>

      <div className="flex items-center gap-3">
        <button type="button" className={BTN_PRIMARY} disabled={busy} onClick={() => void save()}>
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />} Сохранить</button>
        {msg && <span className={`text-sm ${msg.ok ? "text-green-700 dark:text-green-400" : "text-red-600 dark:text-red-400"}`}>
          {msg.ok && <Check className="mr-1 inline w-4 h-4" />}{msg.text}</span>}
      </div>
    </div>
  );
}
