"use client";

import Link from "next/link";
import { House } from "lucide-react";
import { usePathname } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import BrandWord from "./BrandWord";
import { Zap, BookOpen, LayoutList, BarChart2, Database, ScrollText, GripVertical, Eye, EyeOff, Check, Network, SplitSquareHorizontal, FlaskConical, CalendarDays, Activity, PanelLeftClose, PanelLeftOpen, MonitorCheck } from "lucide-react";
import type { ComponentType } from "react";
import LLMStatusBar from "./LLMStatusBar";
import RunningAlertsIndicator from "./RunningAlertsIndicator";
import { useWorkspace, type SectionId } from "@/contexts/WorkspaceContext";
import { useAuth } from "@/contexts/AuthContext";

const NAV: {
  id: SectionId;
  href: string;
  label: string;
  Icon: ComponentType<{ className?: string; strokeWidth?: number }>;
  ai?: boolean;
  superuserOnly?: boolean;
}[] = [
  { id: "dashboard", href: "/dashboard", label: "Главная", Icon: House },
  { id: "generation",  href: "/generation",  label: "Тестовая модель",        Icon: Zap,          ai: true },
  { id: "test_data",   href: "/test-data",   label: "Тестовые данные",        Icon: Database,    ai: true },
  // Бывшие «Дефекты»: списки задач Jira для планирования и назначения + генератор дефектов.
  { id: "bugs",        href: "/bugs",        label: "Jira tool",               Icon: LayoutList,  ai: true },
  { id: "zephyr",      href: "/zephyr",      label: "Zephyr Tool",             Icon: FlaskConical },
  // Кто какие КЭ когда ставит на Major-Check / Major-GO; оригинал графика — страница Confluence.
  { id: "stands",      href: "/stands",      label: "График стендов",          Icon: CalendarDays },
  { id: "aqa",         href: "/aqa",         label: "Трекинг AQA",             Icon: Activity },
  // Логи — анализатор на сценарии веб-коннектора. Пока коннекторы отключены (lib/features.ts) — скрыт.
  { id: "logs",        href: "/logs",        label: "Логи",                    Icon: ScrollText },
  // Smoke интерфейсов и ошибки API-методов в SberBrowser через MCP sberbro-devtools (рабочее название).
  { id: "ui_check",    href: "/ui-check",    label: "Проверка UI",             Icon: MonitorCheck },
  { id: "kafka",       href: "/kafka",       label: "Просмотр Kafka",          Icon: Network },
  // Хаб генераторов: Метрики ОД, Генератор инцидентов и папки алертов — плитками внутри.
  // Открыт всем: плитки Метрик и инцидентов видит только суперюзер, алерты — по
  // доступу к скриптам (visible_to_monitoring).
  { id: "event_generators", href: "/event-generators", label: "Генераторы событий", Icon: BarChart2 },
  // Автотестирование и Ревизор скрыты: код разделов сохранён, Ревизор ждёт
  // доработки через веб-коннекторы (доступа к API стендов нет).
  { id: "etalons",     href: "/etalons",     label: "Данные",                  Icon: BookOpen,    superuserOnly: true },
  { id: "model_bench", href: "/model-bench", label: "Тестирование моделей LLM", Icon: SplitSquareHorizontal, ai: true },
];

const ORDER_KEY = "st_nav_order";
const HIDDEN_KEY = "st_nav_hidden";
/** Меню свёрнуто в полосу с иконками: рабочие зоны шире на освободившееся место. */
const COLLAPSED_KEY = "st_nav_collapsed";
/** Событие «войти в настройку разделов» — шлёт пункт меню под ФИО. */
export const NAV_EDIT_EVENT = "st-nav-edit";

function loadList(key: string): string[] {
  if (typeof window === "undefined") return [];
  try { return JSON.parse(localStorage.getItem(key) ?? "[]") as string[]; } catch { return []; }
}

function AiBadge() {
  return (
    <sup
      className="inline-block text-[8px] font-bold leading-none px-[3px] py-[1px] rounded bg-[var(--color-badge-ai-bg)] text-[var(--color-badge-ai-text)]"
      style={{ verticalAlign: "super" }}
    >
      AI
    </sup>
  );
}

export default function Sidebar() {
  const pathname = usePathname();
  const { setDragging, setActivePane } = useWorkspace();
  const { isSuperuser } = useAuth();

  const [order, setOrder] = useState<string[]>([]);
  const [hidden, setHidden] = useState<string[]>([]);
  const [editMode, setEditMode] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const [mounted, setMounted] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  /** Плавно — только по щелчку: при загрузке страницы меню сразу в запомненной ширине. */
  const [animate, setAnimate] = useState(false);

  useEffect(() => {
    setOrder(loadList(ORDER_KEY));
    setHidden(loadList(HIDDEN_KEY));
    try { setCollapsed(localStorage.getItem(COLLAPSED_KEY) === "1" || (localStorage.getItem(COLLAPSED_KEY) === null && window.innerWidth < 768)); } catch { /* развёрнуто по умолчанию */ }
    setMounted(true);
  }, []);

  const persist = (nextOrder: string[], nextHidden: string[]) => {
    setOrder(nextOrder); setHidden(nextHidden);
    localStorage.setItem(ORDER_KEY, JSON.stringify(nextOrder));
    localStorage.setItem(HIDDEN_KEY, JSON.stringify(nextHidden));
  };

  const baseNav = useMemo(
    () => NAV.filter((item) => !(item.superuserOnly && !isSuperuser)),
    [isSuperuser],
  );

  const orderedNav = useMemo(() => {
    const pos = (id: string) => {
      const i = order.indexOf(id);
      return i === -1 ? Number.MAX_SAFE_INTEGER : i;
    };
    return [...baseNav].sort((a, b) => a.id === b.id ? 0 : a.id === "dashboard" ? -1 : b.id === "dashboard" ? 1 : pos(a.id) - pos(b.id));
  }, [baseNav, order]);

  const hiddenSet = useMemo(() => new Set(hidden), [hidden]);
  const visibleNav = mounted && !editMode ? orderedNav.filter((n) => n.id === "dashboard" || !hiddenSet.has(n.id)) : orderedNav;

  // «Настроить разделы» живёт в меню под ФИО (TopActions) — оно присылает событие, меню слева входит в режим настройки.
  useEffect(() => {
    const start = () => { setAnimate(true); setCollapsed(false); setEditMode(true); };
    window.addEventListener(NAV_EDIT_EVENT, start);
    return () => window.removeEventListener(NAV_EDIT_EVENT, start);
  }, []);

  const setNavCollapsed = (next: boolean) => {
    setAnimate(true);
    setCollapsed(next);
    if (next) setEditMode(false);
    try { localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0"); } catch { /* только до перезагрузки */ }
  };

  const reorder = (drag: string, target: string) => {
    if (drag === target) return;
    const ids: string[] = orderedNav.map((n) => n.id);
    const from = ids.indexOf(drag);
    if (from < 0) return;
    ids.splice(from, 1);
    const to = ids.indexOf(target);
    if (to < 0) return;
    ids.splice(to, 0, drag);  // insert dragged item before the target
    persist(ids, hidden);
  };

  const toggleHidden = (id: string) => {
    if (id === "dashboard") return;
    const fullOrder: string[] = order.length ? order : orderedNav.map((n) => n.id);
    persist(fullOrder, hiddenSet.has(id) ? hidden.filter((x) => x !== id) : [...hidden, id]);
  };

  return (
    <aside className={`${collapsed ? "w-16" : "w-64"} h-screen bg-[var(--color-sidebar-bg)] border-r border-border-main flex flex-col flex-shrink-0
      ${animate ? "transition-[width] duration-200 ease-out motion-reduce:transition-none" : ""}`}>
      {/* Logo */}
      {/* Название — шрифтом экрана входа, без разрядки, на 49% ширины зоны; слева — по краю пунктов меню (px-3, как у nav) */}
      <div className={`border-b border-border-main ${collapsed ? "px-2 py-3" : "pl-3 pr-2 py-2"}`}>
        <div className={`flex items-center gap-[3px] ${collapsed ? "flex-col" : ""}`}>
          {!collapsed && <BrandWord className="flex-1" scale={0.49} spacing={0} />}
          <button type="button" onClick={() => setNavCollapsed(!collapsed)} aria-expanded={!collapsed}
            aria-label={collapsed ? "Развернуть меню" : "Свернуть меню"} title={collapsed ? "Развернуть меню" : "Свернуть меню — рабочие зоны станут шире"}
            className="flex-shrink-0 rounded-lg p-1.5 text-text-muted transition-colors hover:bg-bg-subtle hover:text-primary">
            {collapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
          </button>
        </div>
      </div>

      {/* Navigation */}
      <nav className={`border-b border-border-main flex-1 overflow-y-auto min-h-0 py-3 ${collapsed ? "px-2" : "px-3"}`}>
        {editMode && (
          <p className="px-2 pb-2 text-[11px] text-text-muted">
            Перетащите за <GripVertical className="inline h-3 w-3 align-text-bottom" />, чтобы изменить порядок.
            Глазом — скрыть или показать раздел.
          </p>
        )}
        {visibleNav.map(({ id, href, label, Icon, ai }) => {
          const active = pathname.startsWith(href);
          const isHidden = hiddenSet.has(id);

          if (editMode) {
            return (
              <div
                key={href}
                draggable
                onDragStart={() => setDragId(id)}
                onDragEnd={() => { setDragId(null); setOverId(null); }}
                onDragOver={(e) => { e.preventDefault(); if (overId !== id) setOverId(id); }}
                onDrop={(e) => { e.preventDefault(); if (dragId) reorder(dragId, id); setOverId(null); }}
                className={`relative flex items-center gap-2 px-2 py-2 rounded-lg mb-0.5 text-sm
                  border border-transparent cursor-grab active:cursor-grabbing transition-colors
                  ${overId === id && dragId !== id ? "border-primary/40 bg-primary/5" : "hover:bg-bg-subtle"}
                  ${isHidden ? "opacity-50" : ""}`}
              >
                <GripVertical className="h-4 w-4 flex-shrink-0 text-text-muted/60" />
                <Icon className="w-4 h-4 flex-shrink-0 text-text-muted" strokeWidth={2} />
                <span className="flex-1 min-w-0 truncate text-text-main">{label}</span>
                <button
                  type="button"
                  onClick={() => toggleHidden(id)}
                  aria-label={isHidden ? `Показать ${label}` : `Скрыть ${label}`}
                  title={isHidden ? "Показать раздел" : "Скрыть раздел"}
                  className="p-1 rounded text-text-muted hover:bg-bg-muted hover:text-text-main"
                >
                  {isHidden ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            );
          }

          return (
            <Link
              key={href}
              href={href}
              onClick={event => {
                if (!event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) setActivePane("left");
              }}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData("sectionId", id);
                e.dataTransfer.effectAllowed = "copy";
                setDragging(id);
              }}
              onDragEnd={() => setDragging(null)}
              title={collapsed ? label : undefined}
              aria-label={collapsed ? label : undefined}
              className={`
                relative flex items-center rounded-lg mb-0.5 text-sm font-medium py-2.5
                ${collapsed ? "justify-center" : "gap-2.5 px-3"}
                transition-all duration-200 group cursor-grab active:cursor-grabbing
                focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-inset
                ${active
                  ? "bg-[var(--color-active-bg)] text-primary"
                  : "text-text-muted hover:bg-[var(--color-sidebar-hover)] hover:text-text-main"}
              `}
            >
              {active && (
                <span className="absolute left-0 top-1/2 -translate-y-1/2 w-0.5 h-5 bg-primary rounded-r-full animate-fade-in" />
              )}
              <Icon
                className={`w-4 h-4 flex-shrink-0 transition-transform duration-200 ${
                  active ? "text-primary" : "text-text-muted group-hover:scale-110 group-hover:text-text-main"
                }`}
                strokeWidth={active ? 2.5 : 2}
              />
              {!collapsed && (
                <>
                  <span className="flex-1 min-w-0">{label}</span>
                  {ai && <AiBadge />}
                  <span className="opacity-0 group-hover:opacity-40 transition-opacity text-[10px] text-text-muted select-none">
                    ⠿
                  </span>
                </>
              )}
            </Link>
          );
        })}

        {editMode && (
          <button
            type="button"
            onClick={() => setEditMode(false)}
            className="mt-1 flex w-full items-center gap-2.5 rounded-lg bg-primary/10 px-3 py-2 text-sm font-medium text-primary transition-colors"
          >
            <Check className="w-4 h-4" />
            <span className="flex-1 text-left">Готово</span>
          </button>
        )}
      </nav>

      {/* Активные алерты и статус LLM; пользователь, тема и настройки — вверху справа (TopActions) */}
      <div className="border-t border-border-main flex-shrink-0">
        <RunningAlertsIndicator compact={collapsed} />
        <div className={`max-h-[38vh] overflow-y-auto ${collapsed ? "py-2" : "px-4 py-3"}`}>
          <LLMStatusBar compact={collapsed} />
        </div>
      </div>
    </aside>
  );
}
