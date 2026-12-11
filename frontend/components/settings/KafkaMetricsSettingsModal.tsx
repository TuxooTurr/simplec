"use client";

import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Download, Loader2, Play, Save, ShieldCheck, XCircle } from "lucide-react";

import { Modal } from "@/components/ui";
import { getSettings, saveSettings } from "@/lib/settingsApi";
import { checkKafka, kafkaCaFromCert, kafkaCertInfo, type KafkaCertInfo, type KafkaStep } from "@/lib/metricsApi";
import { METRICS_KAFKA_FIELDS, renderField, type FieldDef } from "./fields";

const field = (key: string) => METRICS_KAFKA_FIELDS.find(f => f.key === key)!;
const H = "text-[11px] font-semibold uppercase tracking-wide text-text-muted";

/**
 * Подключение «Метрик ОД» к Kafka. Видны только поля выбранного способа:
 *   SSL (КШУ, по умолчанию) — клиентский сертификат и ключ (mTLS) + цепочка CA; SASL-поля скрыты;
 *   SASL_* — логин/пароль; PLAINTEXT — только адреса.
 * Пароль ключа показывается, только если ключ зашифрован. Цепочку CA можно скачать по адресам из сертификата.
 * «Проверить» проверяет то, что сейчас в форме (без сохранения), по шагам: сертификат → DNS/TCP/TLS → топики.
 */
export default function KafkaMetricsSettingsModal({ open, onClose, onSaved }: {
  open: boolean; onClose: () => void;
  onSaved?: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [descriptions, setDescriptions] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [steps, setSteps] = useState<KafkaStep[] | null>(null);
  const [cert, setCert] = useState<KafkaCertInfo | null>(null);
  const [caBusy, setCaBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const map = await getSettings();
      const vals: Record<string, string> = {};
      const descs: Record<string, string> = {};
      for (const [k, v] of Object.entries(map)) { vals[k] = v.value; descs[k] = v.description; }
      setValues(vals); setDescriptions(descs);
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally { setLoading(false); }
  }, []);

  useEffect(() => { if (open) { setMsg(null); setSteps(null); load(); } }, [open, load]);

  const form = () => Object.fromEntries(METRICS_KAFKA_FIELDS.map(f => [f.key, values[f.key] ?? ""]));
  const protocol = (values.kafka_security_protocol || "SSL").toUpperCase();
  const tls = protocol === "SSL" || protocol === "SASL_SSL";
  const sasl = protocol.startsWith("SASL");

  // Сведения о сертификате — при открытии и при смене файлов сертификата/ключа.
  const certPath = values.kafka_ssl_certfile ?? "", keyPath = values.kafka_ssl_keyfile ?? "";
  useEffect(() => {
    if (!open || loading || !tls || !certPath) { setCert(null); return; }
    let alive = true;
    kafkaCertInfo(form()).then(c => { if (alive) setCert(c); }, () => { if (alive) setCert(null); });
    return () => { alive = false; };
  }, [open, loading, tls, certPath, keyPath]); // eslint-disable-line react-hooks/exhaustive-deps

  const change = (k: string, v: string) => setValues(prev => ({ ...prev, [k]: v }));
  const show = (f: FieldDef) => renderField(f, values, descriptions, change);

  const save = async () => {
    setSaving(true); setMsg(null);
    try {
      await saveSettings(form());          // только ключи этого окна — чужие настройки не трогаем
      await load();
      setMsg({ ok: true, text: "Сохранено" });
      onSaved?.();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally { setSaving(false); }
  };

  const test = async () => {
    setTesting(true); setSteps(null); setMsg(null);
    try { setSteps((await checkKafka(form())).steps); }
    catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) }); }
    finally { setTesting(false); }
  };

  const fetchCa = async () => {
    setCaBusy(true); setMsg(null);
    try {
      const r = await kafkaCaFromCert(form());
      change("kafka_ssl_cafile", r.path);
      setMsg({ ok: true, text: `Цепочка CA сохранена: ${r.chain.join(" → ")}` });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally { setCaBusy(false); }
  };

  const showKeyPassword = !!cert?.key_encrypted || !!values.kafka_ssl_password;

  return (
    <Modal open={open} onClose={onClose} title="Метрики ОД — подключение к Kafka" size="max-w-xl"
      footer={<div className="flex justify-end gap-2">
        <button type="button" onClick={test} disabled={testing || loading}
          className="flex items-center gap-1.5 rounded-lg border border-border-main px-3 py-2 text-sm text-text-main hover:bg-bg-subtle disabled:opacity-40">
          {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />} Проверить
        </button>
        <button type="button" onClick={save} disabled={saving || loading}
          className="flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-white hover:bg-primary-dark disabled:opacity-40">
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Сохранить
        </button>
      </div>}>
      {loading ? (
        <div className="flex items-center gap-2 py-6 text-sm text-text-muted">
          <Loader2 className="h-4 w-4 animate-spin text-primary" /> Загрузка настроек…
        </div>
      ) : (
        <div className="space-y-4">
          <section className="space-y-3">
            {show(field("kafka_bootstrap_servers"))}
            {show(field("kafka_security_protocol"))}
          </section>

          {sasl && (
            <section className="space-y-3">
              <p className={H}>SASL</p>
              {show(field("kafka_sasl_mechanism"))}
              {show(field("kafka_sasl_username"))}
              {show(field("kafka_sasl_password"))}
            </section>
          )}

          {tls && (
            <section className="space-y-3">
              <p className={H}>Сертификаты (mTLS)</p>
              {show({ ...field("kafka_ssl_certfile"), label: "Клиентский сертификат" })}
              {show({ ...field("kafka_ssl_keyfile"), label: "Закрытый ключ" })}
              {cert && (
                <div className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${cert.ok ? "tone-success" : "tone-danger"}`}>
                  {cert.ok ? <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
                  <span>
                    {cert.subject && <><b>{cert.subject}</b> · выпущен {cert.issuer} · до {cert.not_after}</>}
                    {cert.key_matches && " · ключ подходит"}
                    {cert.key_encrypted === false && " · ключ без пароля"}
                    {cert.error && <span className="block">{cert.error}</span>}
                  </span>
                </div>
              )}
              {showKeyPassword && show({ ...field("kafka_ssl_password"), label: "Пароль ключа" })}
              {show({ ...field("kafka_ssl_cafile"), label: "Цепочка CA (центр, выпустивший сертификаты брокеров)" })}
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-text-muted">
                <button type="button" onClick={fetchCa} disabled={caBusy || !certPath}
                  title={cert?.aia.length ? `Адреса из сертификата: ${cert.aia.join(", ")}` : "В сертификате нет адресов центра"}
                  className="inline-flex items-center gap-1 rounded-md border border-border-main px-2 py-1 text-xs text-text-main hover:bg-bg-subtle disabled:opacity-40">
                  {caBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />} Получить цепочку CA из сертификата
                </button>
                <span>Скачивается с адресов центра, указанных в сертификате (работает в корпоративной сети). Пусто — системные сертификаты.</span>
              </div>
            </section>
          )}

          <section className="space-y-3">
            <p className={H}>Топики</p>
            {show(field("kafka_topic_data"))}
            {show(field("kafka_topic_metadata"))}
            {show(field("kafka_topic_thresholds"))}
          </section>

          {steps && (
            <ol className="space-y-1 rounded-lg border border-border-main p-2 text-xs">
              {steps.map((s, i) => (
                <li key={i} className="flex items-start gap-1.5">
                  {s.ok ? <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-green-600" /> : <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" />}
                  <span className="min-w-0">
                    <b className="text-text-main">{s.name}</b>{s.detail && <span className="text-text-muted"> — {s.detail}</span>}
                    {s.hint && <span className="block text-amber-700 dark:text-amber-400">{s.hint}</span>}
                  </span>
                </li>
              ))}
            </ol>
          )}
          {msg && <p className={`rounded-lg border px-3 py-2 text-xs ${msg.ok ? "tone-success" : "tone-danger"}`}>{msg.text}</p>}
        </div>
      )}
    </Modal>
  );
}
