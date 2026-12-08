"use client";

import { useCallback, useEffect, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { BarChart2, Bell, BotMessageSquare, ChevronLeft, CircleCheck, FolderPlus, Globe, Pencil, Play, ShieldAlert, Siren, Trash2, Users, X } from "lucide-react";
import type { ComponentType } from "react";

import MetricsSection from "./MetricsSection";
import TcsGeneratorSection from "./TcsGeneratorSection";
import JobsSection from "./JobsSection";
import IncidentGenSection from "@/components/incidents/IncidentGenSection";
import IncidentChatSection from "@/components/incidents/IncidentChatSection";
import MprGenSection from "@/components/mpr/MprGenSection";
import WebConnectorsSection from "./WebConnectorsSection";
import { WEB_CONNECTORS_ENABLED } from "@/lib/features";
import AlertsSection from "./AlertsSection";
import { useAlertsScheduler } from "@/contexts/AlertsSchedulerContext";
import { useAuth } from "@/contexts/AuthContext";
import { deleteAlertFolder, getHubTiles, getJobs, type JobDef, resetHubTile, saveAlertFolder, saveHubTile, type HubTileStyle } from "@/lib/api";
import type { TileColor } from "@/lib/tileStyle";
import TileGlyph from "@/components/hub/TileGlyph";
import TileEditor, { type TileDefaults } from "@/components/hub/TileEditor";

/* ── Хаб генераторов ─────────────────────────────────────────────────────
   Плитки двух видов:
   - сценарии (Метрики ОД, Генератор инцидентов) — реестр GENERATORS ниже, новый сценарий
     добавляется одной записью;
   - папки алертов — строятся из данных: каждая папка = плитка, внутри неё
     раздел алертов этой папки (скрипты, редактирование, запуск, чат ядра).
   Открытая плитка живёт в адресе (?open=…), если раздел открыт страницей:
   так на неё ведут индикатор активных алертов и старые ссылки /alerts.
   Оформление (название, подсказка, иконка, цвет) суперюзер меняет карандашом
   на плитке; хранится на сервере (data/hub_tiles.json) и одинаково у всей команды.
   Название папки алертов — это имя самой папки, оно меняется в папке. */

type Generator = {
  id:             string;
  title:          string;
  subtitle:       string;
  Icon:           ComponentType<{ className?: string; strokeWidth?: number }>;
  color:          TileColor;
  Component:      ComponentType;
  superuserOnly?: boolean;
};

const GENERATORS: Generator[] = [
  {
    id: "metrics",
    title: "Метрики ОД",
    subtitle: "Системы, метрики и пороги здоровья · отправка в Kafka по расписанию",
    Icon: BarChart2,
    color: "indigo",
    Component: MetricsSection,
    superuserOnly: true,
  },
  // ТКС и Jobs убраны из хаба (решение владельца 04.12.2026): код разделов сохранён, плитки — в HIDDEN_GENERATORS.
  // SQL-джобы создаются в окне скрипта алерта (переключатель «Jupyter Notebook / SQL Jobs»).
  // Веб-коннекторы отключены (lib/features.ts): плитка скрыта, код раздела сохранён.
  ...(WEB_CONNECTORS_ENABLED ? [{
    id: "webconnect",
    title: "Веб-коннекторы",
    subtitle: "Запись действий на сайте под вашей сессией и повтор: выгрузка логов и данных по сервису",
    Icon: Globe,
    color: "pink",
    Component: WebConnectorsSection,
    superuserOnly: true,
  } satisfies Generator] : []),
  {
    id: "incidents",
    title: "Генератор инцидентов",
    subtitle: "Тестовые инциденты в Sber911 через Kafka: по выбранным CI, с описанием и инструкцией",
    Icon: Siren,
    color: "red",
    Component: IncidentGenSection,
    superuserOnly: true,
  },
  {
    id: "incident-chat",
    title: "Генератор чата по инциденту",
    subtitle: "Чат ИИ-помощника по услуге и передача инцидента с вашим номером агенту на обработку",
    Icon: BotMessageSquare,
    color: "purple",
    Component: IncidentChatSection,
    superuserOnly: true,
  },
  {
    id: "mpr",
    title: "Генератор МПР",
    subtitle: "Тестовые мероприятия по риску в Sber911 через топики репликации ПКАП: КЭ серверов, связи, МПР",
    Icon: ShieldAlert,
    color: "orange",
    Component: MprGenSection,
    superuserOnly: true,
  },
];

/** Скрытые плитки: не показываются и не открываются по ?open=…; вернуть — перенести запись в GENERATORS. */
export const HIDDEN_GENERATORS: Generator[] = [
  {
    id: "tks",
    title: "ТКС",
    subtitle: "Участники выбранной ТКС: добавить, убавить, обновить счётчик",
    Icon: Users,
    color: "green",
    Component: TcsGeneratorSection,
    superuserOnly: true,
  },
  {
    id: "jobs",
    title: "Jobs",
    subtitle: "Задачи и скрипты с папками, подключениями к БД и историей запусков",
    Icon: Play,
    color: "blue",
    Component: JobsSection,
  },
];

const ALERTS_PREFIX = "alerts:";
const NO_FOLDER = "none";
const ALERT_DEFAULTS = { Icon: Bell, color: "orange" as TileColor };

function plural(n: number, one: string, few: string, many: string): string {
  const d = n % 10, h = n % 100;
  if (d === 1 && h !== 11) return one;
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return few;
  return many;
}

/** Плитки — одного размера, пропорция 4:3: сетка колонок от 220 px, высота — от ширины. */
const TILE_GRID = "grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4";
const TILE_BOX = "aspect-[4/3] rounded-xl";
/** Описание плитки — не больше двух строк, остальное — многоточие; целиком — в подсказке при наведении. */
const CLAMP2 = "text-xs text-text-muted leading-relaxed line-clamp-2";

function TileShell({ onClick, onEdit, editLabel, onDelete, deleteLabel, delay, children }: {
  onClick: () => void; onEdit?: () => void; editLabel: string; onDelete?: () => void; deleteLabel?: string;
  delay: number; children: React.ReactNode;
}) {
  // Карандаш и корзина — отдельные кнопки поверх плитки: кнопка внутри кнопки недопустима.
  return (
    <div className={`relative group/tile animate-fade-in ${TILE_BOX}`} style={{ animationDelay: `${delay}ms` }}>
      <button
        type="button"
        onClick={onClick}
        className="group flex w-full h-full flex-col overflow-hidden text-left bg-bg-card border border-border-main rounded-xl p-4 transition-all
          hover:border-primary/40 hover:shadow-md hover:-translate-y-0.5 cursor-pointer
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        {children}
        <span className="mt-auto pt-2 inline-flex items-center gap-1 text-xs font-medium text-primary
          opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 transition-opacity">
          Открыть →
        </span>
      </button>
      {onEdit && (
        <button
          type="button"
          onClick={onEdit}
          aria-label={editLabel}
          title="Оформление плитки"
          className="absolute top-3 right-3 p-1.5 rounded-lg text-text-muted bg-bg-card border border-border-main
            opacity-0 group-hover/tile:opacity-100 focus-visible:opacity-100 hover:text-primary transition-opacity
            focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <Pencil className="w-3.5 h-3.5" />
        </button>
      )}
      {onDelete && (
        <button
          type="button"
          onClick={onDelete}
          aria-label={deleteLabel}
          title="Удалить папку (алерты переедут в «Без папки»)"
          className="absolute top-3 right-12 p-1.5 rounded-lg text-text-muted bg-bg-card border border-border-main
            opacity-0 group-hover/tile:opacity-100 focus-visible:opacity-100 hover:text-red-500 hover:border-red-200 transition-opacity
            focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-300"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      )}
    </div>
  );
}

export default function EventGeneratorsSection({ syncUrl = false }: { syncUrl?: boolean }) {
  const { isSuperuser } = useAuth();
  const { scripts, setScripts, folders, setFolders, sessions, loadErr } = useAlertsScheduler();
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // Страница держит открытую плитку в адресе, правая панель — у себя.
  const [localOpen, setLocalOpen] = useState<string | null>(null);
  const openId = syncUrl ? searchParams.get("open") : localOpen;
  const setOpenId = (id: string | null) => {
    if (!syncUrl) { setLocalOpen(id); return; }
    router.replace(id ? `${pathname}?open=${encodeURIComponent(id)}` : pathname);
  };

  const [newFolder, setNewFolder] = useState<string | null>(null);

  // Оформление плиток: общее на команду, правит суперюзер.
  const [tiles, setTiles] = useState<Record<string, HubTileStyle>>({});
  const [editing, setEditing] = useState<{ key: string; defaults: TileDefaults; folderId?: string } | null>(null);
  const loadTiles = useCallback(() => { getHubTiles().then(setTiles).catch(() => { /* стандартные плитки */ }); }, []);
  useEffect(() => { loadTiles(); }, [loadTiles]);
  const tileOf = (key: string): HubTileStyle => tiles[key] ?? {};

  // SQL Jobs живут в папках алертов: считаем их на плитках и показываем папку, где есть только джобы.
  const [jobs, setJobs] = useState<JobDef[]>([]);
  useEffect(() => { getJobs().then(setJobs).catch(() => { /* без джобов — счётчики только алертов */ }); }, [openId]);

  const saveStyle = async (style: HubTileStyle) => {
    if (!editing) return;
    let rest = style;
    if (editing.folderId) {
      // Название папки — имя самой папки: его видно и внутри раздела алертов.
      const name = (style.title ?? "").trim();
      const folder = folders.find(f => f.id === editing.folderId);
      if (folder && name && name !== folder.name) {
        const saved = await saveAlertFolder({ ...folder, name });
        setFolders(prev => prev.map(f => (f.id === saved.id ? saved : f)));
      }
      rest = { ...style, title: "" };
    }
    const saved = await saveHubTile(editing.key, rest);
    setTiles(prev => {
      const next = { ...prev };
      if (Object.keys(saved).length) next[editing.key] = saved; else delete next[editing.key];
      return next;
    });
  };

  const resetStyle = async () => {
    if (!editing) return;
    await resetHubTile(editing.key);
    setTiles(prev => { const next = { ...prev }; delete next[editing.key]; return next; });
  };

  const generators = GENERATORS.filter(g => !g.superuserOnly || isSuperuser);

  // Папки алертов: суперюзер видит все, остальные — только те, где есть
  // доступные им скрипты (бэкенд уже отфильтровал скрипты по роли).
  const countIn = (fid: string | null) => scripts.filter(s => (s.folder_id ?? null) === fid);
  const jobsIn = (fid: string | null) => jobs.filter(j =>
    fid ? j.alert_folder_id === fid : !folders.some(f => f.id === j.alert_folder_id)).length;
  const runningIn = (fid: string | null) =>
    countIn(fid).filter(s => sessions[s.id]?.kernelAlive || sessions[s.id]?.schedActive).length;

  const alertTiles = [
    ...folders
      .map(f => ({ key: f.id, title: f.name, folderId: f.id as string | null, total: countIn(f.id).length, jobs: jobsIn(f.id) }))
      .filter(t => isSuperuser || t.total > 0 || t.jobs > 0),
    ...(countIn(null).length > 0 || jobsIn(null) > 0
      ? [{ key: NO_FOLDER, title: "Без папки", folderId: null as string | null, total: countIn(null).length, jobs: jobsIn(null) }]
      : []),
  ];

  const createFolder = async () => {
    const name = (newFolder ?? "").trim();
    if (!name) return;
    try {
      const saved = await saveAlertFolder({ name });
      setFolders(prev => [...prev, saved]);
      setNewFolder(null);
    } catch (e) { alert(String(e)); }
  };

  // Алерты папки не удаляются, а переезжают в «Без папки» — так же делает бэкенд.
  const removeFolder = async (fid: string, name: string, total: number) => {
    const what = total ? ` ${total} ${plural(total, "алерт переедет", "алерта переедут", "алертов переедут")} в «Без папки».` : "";
    if (!confirm(`Удалить папку «${name}»?${what}`)) return;
    try {
      await deleteAlertFolder(fid);
      setFolders(prev => prev.filter(f => f.id !== fid));
      setScripts(prev => prev.map(s => (s.folder_id === fid ? { ...s, folder_id: null } : s)));
      // Оформление плитки удалённой папки больше не нужно.
      if (tiles[ALERTS_PREFIX + fid]) {
        resetHubTile(ALERTS_PREFIX + fid).catch(() => { /* останется в data/hub_tiles.json, не мешает */ });
        setTiles(prev => { const next = { ...prev }; delete next[ALERTS_PREFIX + fid]; return next; });
      }
    } catch (e) { alert(String(e)); }
  };

  /* ── Открытая плитка ── */
  const openGenerator = generators.find(g => g.id === openId);
  const openKey = openId?.startsWith(ALERTS_PREFIX) ? openId.slice(ALERTS_PREFIX.length) : null;
  const openFolder = openKey && openKey !== NO_FOLDER ? folders.find(f => f.id === openKey) : undefined;
  const openAlerts: { title: string; folderId: string | null } | undefined =
    openKey === NO_FOLDER ? { title: "Без папки", folderId: null }
    : openFolder ? { title: openFolder.name, folderId: openFolder.id }
    : undefined;

  if (openGenerator || openAlerts) {
    const style = tileOf(openGenerator ? openGenerator.id : openId!);
    const title = openGenerator ? (style.title || openGenerator.title) : (openFolder ? openAlerts!.title : style.title || openAlerts!.title);
    const Icon = openGenerator?.Icon ?? Bell;
    return (
      <div className="flex flex-col h-full overflow-hidden">
        <div className="flex items-center gap-3 px-6 py-3 border-b border-border-main bg-[var(--color-chrome)] flex-shrink-0">
          <button
            type="button"
            onClick={() => setOpenId(null)}
            className="flex items-center gap-1.5 text-sm text-text-muted hover:text-text-main transition-colors group"
          >
            <ChevronLeft className="w-4 h-4 transition-transform group-hover:-translate-x-0.5" />
            Генераторы
          </button>
          <span className="text-text-muted/40">·</span>
          <TileGlyph icon={style.icon} fallbackIcon={Icon} fallbackColor="indigo" size="inline" />
          <h1 className="text-lg font-bold text-text-main truncate">{title}</h1>
          {openAlerts && <span className="text-xs text-text-muted flex-shrink-0">папка алертов</span>}
        </div>
        <div className="flex-1 min-h-0 overflow-hidden">
          {openGenerator
            ? <openGenerator.Component />
            : <AlertsSection folderId={openAlerts!.folderId} onFolderDeleted={() => setOpenId(null)} />}
        </div>
      </div>
    );
  }

  /* ── Верхний уровень: плитки ── */
  let delay = 0;
  const nextDelay = () => (delay += 50) - 50;

  return (
    <div className="flex flex-col h-full overflow-hidden">
      <div className="flex-1 overflow-y-auto scrollbar-thin p-6 space-y-8">
        {generators.length > 0 && (
          <section aria-labelledby="gen-scenarios">
            <h2 id="gen-scenarios" className="text-xs font-semibold uppercase tracking-wide text-text-muted mb-3">
              Сценарии
            </h2>
            <div className={TILE_GRID}>
              {generators.map(({ id, title, subtitle, Icon, color }) => {
                const st = tileOf(id);
                return (
                  <TileShell key={id} onClick={() => setOpenId(id)} delay={nextDelay()}
                    editLabel={`Оформление плитки «${st.title || title}»`}
                    onEdit={isSuperuser ? () => setEditing({ key: id, defaults: { title, subtitle, Icon, color } }) : undefined}>
                    <TileGlyph icon={st.icon} color={st.color} fallbackIcon={Icon} fallbackColor={color} />
                    <h3 className="text-sm font-semibold text-text-main mb-1 pr-7 truncate" title={st.title || title}>{st.title || title}</h3>
                    <p className={CLAMP2} title={st.subtitle || subtitle}>{st.subtitle || subtitle}</p>
                  </TileShell>
                );
              })}
            </div>
          </section>
        )}

        <section aria-labelledby="gen-alerts">
          <h2 id="gen-alerts" className="text-xs font-semibold uppercase tracking-wide text-text-muted mb-3">
            Генератор алертов
          </h2>
          {loadErr && (
            <p className="mb-3 text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl p-3">{loadErr}</p>
          )}
          <div className={TILE_GRID}>
            {alertTiles.map(t => {
              const running = runningIn(t.folderId);
              const key = ALERTS_PREFIX + t.key;
              const st = tileOf(key);
              const title = t.folderId ? t.title : st.title || t.title;
              const count = `${t.total} ${plural(t.total, "алерт", "алерта", "алертов")}${t.jobs ? ` · SQL Jobs: ${t.jobs}` : ""}`;
              return (
                <TileShell key={t.key} onClick={() => setOpenId(key)} delay={nextDelay()}
                  editLabel={`Оформление папки «${title}»`}
                  deleteLabel={`Удалить папку «${title}»`}
                  onDelete={isSuperuser && t.folderId ? () => removeFolder(t.folderId!, title, t.total) : undefined}
                  onEdit={isSuperuser ? () => setEditing({
                    key, folderId: t.folderId ?? undefined,
                    defaults: { title: t.title, subtitle: count, ...ALERT_DEFAULTS },
                  }) : undefined}>
                  <TileGlyph icon={st.icon} color={st.color} fallbackIcon={ALERT_DEFAULTS.Icon} fallbackColor={ALERT_DEFAULTS.color} />
                  <div className={`flex items-center gap-2 mb-1 min-w-0 ${isSuperuser && t.folderId ? "pr-16" : "pr-7"}`}>
                    <h3 className="text-sm font-semibold text-text-main truncate" title={title}>{title}</h3>
                    {running > 0 && (
                      <span className="flex-shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold
                        bg-green-100 text-green-700 dark:bg-green-950/50 dark:text-green-300">
                        <span className="w-1.5 h-1.5 rounded-full bg-green-500 animate-pulse" />
                        {running} {plural(running, "работает", "работают", "работают")}
                      </span>
                    )}
                  </div>
                  {st.subtitle && <p className={`${CLAMP2} mb-0.5`} title={st.subtitle}>{st.subtitle}</p>}
                  <p className="text-xs text-text-muted leading-relaxed">{count}</p>
                </TileShell>
              );
            })}

            {isSuperuser && (
              newFolder === null ? (
                <button
                  type="button"
                  onClick={() => setNewFolder("")}
                  className={`flex flex-col items-center justify-center gap-2 ${TILE_BOX} border-2 border-dashed
                    border-border-main text-text-muted hover:text-primary hover:border-primary/40 transition-colors
                    focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40`}
                >
                  <FolderPlus className="w-5 h-5" />
                  <span className="text-xs font-medium">Новая папка алертов</span>
                </button>
              ) : (
                <div className={`flex flex-col justify-center gap-2 ${TILE_BOX} border-2 border-dashed border-primary/40 p-4`}>
                  <label htmlFor="new-alert-folder" className="text-xs font-semibold text-text-muted">Название папки</label>
                  <div className="flex items-center gap-1">
                    <input
                      id="new-alert-folder"
                      autoFocus
                      value={newFolder}
                      onChange={e => setNewFolder(e.target.value)}
                      onKeyDown={e => { if (e.key === "Enter") createFolder(); if (e.key === "Escape") setNewFolder(null); }}
                      placeholder="Например, PKAP"
                      className="flex-1 min-w-0 text-sm border border-border-main rounded-lg px-2.5 py-1.5 bg-[var(--color-input-bg)]
                        text-text-main focus:outline-none focus:ring-2 focus:ring-primary/30"
                    />
                    <button type="button" onClick={createFolder} aria-label="Создать папку"
                      className="p-1.5 text-green-600 hover:bg-green-50 rounded-lg"><CircleCheck className="w-4 h-4" /></button>
                    <button type="button" onClick={() => setNewFolder(null)} aria-label="Отмена"
                      className="p-1.5 text-text-muted hover:bg-bg-subtle rounded-lg"><X className="w-4 h-4" /></button>
                  </div>
                </div>
              )
            )}

            {alertTiles.length === 0 && !isSuperuser && (
              <p className="text-sm text-text-muted col-span-full">Доступных алертов нет — суперюзер ещё не открыл доступ.</p>
            )}
          </div>
        </section>
      </div>

      {editing && (
        <TileEditor
          key={editing.key}
          open
          defaults={editing.defaults}
          style={editing.folderId ? { ...tileOf(editing.key), title: editing.defaults.title } : tileOf(editing.key)}
          titleRequired={!!editing.folderId}
          onSave={saveStyle}
          onReset={resetStyle}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}
