"use client";

import { useEffect, useId, useState } from "react";
import { Loader2, Play, Save } from "lucide-react";
import { Badge, Button, FilePathInput, Input, Label, Modal, Select } from "@/components/ui";
import { useAuth } from "@/contexts/AuthContext";
import {
  clearUiConnection, getUiConnection, saveUiConnection, testUiConnection, type UiAuthMethod, type UiConnection,
} from "@/lib/uiCheckApi";

const METHOD_TEXT: Record<UiAuthMethod, string> = {
  browser: "Браузер — сертификат и вход из SberBrowser",
  cert_password: "Сертификат и пароль",
};
const CERT_ACCEPT = ".p12,.pfx,.pem,.crt,.cer";

/**
 * Подключение «Проверки UI»: способ авторизации на стенде. Одно окно на «Настройки → Подключения» и на кнопку
 * «Подключение» в шапке раздела. Пароли шифруются на сервере и обратно не приходят — поле пустое с подсказкой
 * «сохранён»; пустое поле при сохранении пароль не меняет. Файлы сертификатов — общий FilePathInput (как у GigaChat).
 */
function UiCheckForm({ onChanged }: { onChanged?: () => void }) {
  const id = useId();
  const [conn, setConn] = useState<UiConnection | null>(null);
  const [method, setMethod] = useState<UiAuthMethod>("browser");
  const [certPath, setCertPath] = useState("");
  const [keyPath, setKeyPath] = useState("");
  const [caPath, setCaPath] = useState("");
  const [certPassword, setCertPassword] = useState("");
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [basic, setBasic] = useState(false);
  const [testUrl, setTestUrl] = useState("");
  const [pending, setPending] = useState<"load" | "save" | "test" | "clear" | null>("load");
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  function apply(c: UiConnection) {
    setConn(c);
    setMethod(c.method); setCertPath(c.cert_path); setKeyPath(c.key_path); setCaPath(c.ca_path);
    setLogin(c.login); setBasic(c.basic_auth); setCertPassword(""); setPassword("");
  }

  useEffect(() => {
    getUiConnection().then(apply, e => setFeedback({ ok: false, text: (e as Error).message })).finally(() => setPending(null));
  }, []);

  async function action(kind: "save" | "test" | "clear", run: () => Promise<{ ok: boolean; text: string }>) {
    setPending(kind);
    setFeedback(null);
    try { setFeedback(await run()); } catch (e) { setFeedback({ ok: false, text: (e as Error).message }); }
    finally { setPending(null); }
  }

  const changed = !!conn && (method !== conn.method || certPath !== conn.cert_path || keyPath !== conn.key_path
    || caPath !== conn.ca_path || login !== conn.login || basic !== conn.basic_auth || !!certPassword || !!password);
  const cert = method === "cert_password";
  const isPem = /\.(pem|crt|cer)$/i.test(certPath.trim());
  const canSave = !pending && changed && (!cert || !!certPath.trim()) && (!password || !!login.trim());

  const save = () => action("save", async () => {
    const saved = await saveUiConnection({
      method, cert_path: certPath, key_path: keyPath, ca_path: caPath, login: login.trim(), basic_auth: basic,
      cert_password: certPassword || undefined, password: password || undefined,
    });
    apply(saved);
    onChanged?.();
    return { ok: true, text: "Подключение сохранено. Пароли зашифрованы на сервере Shark." };
  });

  return (
    <form className="space-y-4" aria-busy={!!pending} onSubmit={e => { e.preventDefault(); if (canSave) void save(); }}>
      {conn && <>
        <div className="flex flex-wrap items-center gap-2">
          <div className="min-w-[16rem] flex-1">
            <Label htmlFor={`${id}-method`}>Способ авторизации на стенде</Label>
            <Select id={`${id}-method`} value={method} onChange={v => setMethod(v as UiAuthMethod)}>
              {(Object.keys(METHOD_TEXT) as UiAuthMethod[]).map(m => <option key={m} value={m}>{METHOD_TEXT[m]}</option>)}
            </Select>
          </div>
          {conn.demo && <Badge>Демо-режим</Badge>}
        </div>

        {!cert ? (
          <p className="rounded-lg border border-border-main bg-bg-subtle px-3 py-2 text-xs text-text-muted">
            Как раньше: клиентский сертификат и вход берутся из самого SberBrowser (режимы <code>visible</code> или <code>attach</code>).
            Для «Запросов к API» сертификата нет — подойдёт стенд без mTLS.
          </p>
        ) : (
          <div className="space-y-3">
            <FilePathInput label="Клиентский сертификат (.p12/.pfx или .pem/.crt)" value={certPath} onChange={setCertPath}
              purpose="ui_check_client_cert" accept={CERT_ACCEPT} placeholder="Путь на сервере Shark или «Файл»" />
            {isPem && (
              <FilePathInput label="Закрытый ключ (.key/.pem) — если его нет в файле сертификата" value={keyPath} onChange={setKeyPath}
                purpose="ui_check_client_key" accept=".key,.pem,.txt" placeholder="Путь к ключу" />
            )}
            <div>
              <Label htmlFor={`${id}-certpw`}>Пароль сертификата</Label>
              <Input id={`${id}-certpw`} type="password" value={certPassword} maxLength={4096} autoComplete="new-password"
                placeholder={conn.has_cert_password ? "Сохранён · введите новый, чтобы сменить" : "Пароль к .p12/.pfx или зашифрованному ключу"}
                onChange={e => setCertPassword(e.target.value)} disabled={!!pending} />
            </div>
            <FilePathInput label="CA стенда (необязательно) — иначе SSL_CERT_FILE / системный" value={caPath} onChange={setCaPath}
              purpose="ui_check_ca" accept=".pem,.crt,.cer,.txt" placeholder="Цепочка корпоративного CA" />

            <div className="rounded-lg border border-border-main p-3">
              <p className="mb-2 text-xs font-medium text-text-main">Учётная запись стенда (необязательно)</p>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <Label htmlFor={`${id}-login`}>Логин</Label>
                  <Input id={`${id}-login`} value={login} maxLength={200} autoComplete="off" disabled={!!pending}
                    onChange={e => setLogin(e.target.value)} />
                </div>
                <div>
                  <Label htmlFor={`${id}-password`}>Пароль</Label>
                  <Input id={`${id}-password`} type="password" value={password} maxLength={4096} autoComplete="new-password" disabled={!!pending}
                    placeholder={conn.has_password ? "Сохранён · введите новый" : "Пароль учётной записи"}
                    onChange={e => setPassword(e.target.value)} />
                </div>
              </div>
              <label className="mt-2 flex items-center gap-1.5 text-xs text-text-muted">
                <input type="checkbox" checked={basic} onChange={e => setBasic(e.target.checked)} disabled={!login.trim()} />
                Отправлять логин и пароль в «Запросах к API» (HTTP Basic), если в шаге нет своего Authorization
              </label>
              <p className="mt-2 text-[11px] text-text-muted">
                В шагах браузера: «Ввести значение» → <code>{"{{auth.login}}"}</code> и <code>{"{{auth.password}}"}</code>.
                В отчёт пароль не попадает — вместо него ••••.
              </p>
            </div>
            <p className="text-[11px] text-text-muted">
              Сертификат применяется к «Запросам к API» и проверке ниже. Браузер SberBrowser берёт сертификат из своего хранилища —
              в него Shark файл не устанавливает.
            </p>
          </div>
        )}

        <div className="flex flex-wrap items-end gap-2 border-t border-border-main pt-3">
          <div className="min-w-[14rem] flex-1">
            <Label htmlFor={`${id}-url`}>Адрес для проверки (необязательно)</Label>
            <Input id={`${id}-url`} value={testUrl} onChange={e => setTestUrl(e.target.value)} placeholder="https://stand.example.ru/api/health"
              className="font-mono" />
          </div>
          <Button type="button" variant="ghost" icon={<Play className="h-3.5 w-3.5" aria-hidden />} loading={pending === "test"}
            disabled={!!pending || changed} title={changed ? "Сначала сохраните изменения" : "Прочитать сертификат с паролем и запросить адрес"}
            onClick={() => void action("test", async () => {
              const r = await testUiConnection(testUrl.trim());
              return { ok: r.ok, text: r.message };
            })}>
            Проверить подключение
          </Button>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2">
          {conn.source !== "none" && (
            <Button type="button" variant="danger" className="mr-auto" disabled={!!pending} loading={pending === "clear"}
              onClick={() => void action("clear", async () => {
                apply(await clearUiConnection());
                onChanged?.();
                return { ok: true, text: "Подключение удалено: способ — браузер." };
              })}>
              Убрать подключение
            </Button>
          )}
          <Button type="submit" loading={pending === "save"} icon={<Save className="h-3.5 w-3.5" aria-hidden />} disabled={!canSave}>
            Сохранить
          </Button>
        </div>
        {conn.updated_at && <p className="text-[11px] text-text-muted">Изменено {new Date(conn.updated_at).toLocaleString("ru-RU")}{conn.updated_by && ` · ${conn.updated_by}`}</p>}
      </>}
      {pending === "load" && <p role="status" className="flex items-center gap-2 text-sm text-text-muted">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Загрузка подключения…
      </p>}
      {feedback && <p role={feedback.ok ? "status" : "alert"} className={`rounded-lg border px-3 py-2 text-sm ${feedback.ok ? "tone-success" : "tone-danger"}`}>
        {feedback.text}
      </p>}
    </form>
  );
}

export default function UiCheckSettingsModal({ open, onClose, onChanged }: { open: boolean; onClose: () => void; onChanged?: () => void }) {
  const { isSuperuser } = useAuth();
  return (
    <Modal open={open} onClose={onClose} title="Проверка UI · подключение к стенду" size="max-w-2xl" minimizable={false}>
      {open && (isSuperuser ? <UiCheckForm onChanged={onChanged} /> : (
        <p className="text-sm text-text-muted">Подключение общее для сервера Shark — менять его может администратор в «Настройках → Подключения».</p>
      ))}
    </Modal>
  );
}
