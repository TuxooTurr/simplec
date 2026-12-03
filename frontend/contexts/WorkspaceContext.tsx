"use client";

import { createContext, useContext, useState, ReactNode } from "react";

export type SectionId =
  | "dashboard"
  | "generation"
  | "auto_model"
  | "test_data"
  | "bugs"
  | "zephyr"
  | "stands"
  | "aqa"
  | "logs"
  | "alerts"
  | "kafka"
  | "jobs"
  | "metrics"
  | "event_generators"
  | "revisor"
  | "etalons"
  | "model_bench"
  | "ui_check"
  | "settings";

export interface BugPrefill {
  platform: string;
  feature: string;
  description: string;
  source: "log_analyzer" | "manual";
}

interface WorkspaceCtx {
  /** Глобально выбранная LLM-модель */
  provider: string;
  setProvider: (id: string) => void;
  /** Статусы LLM из «Статуса LLM» (null — ещё не проверяли): работает ли выбранная модель. */
  providerStatuses: Record<string, "green" | "yellow" | "red"> | null;
  setProviderStatuses: (s: Record<string, "green" | "yellow" | "red">) => void;
  /** Что показывается в правой панели */
  rightSection: SectionId | null;
  setRightSection: (id: SectionId | null) => void;
  /** Рабочая панель, к которой относятся общие действия шапки. */
  activePane: "left" | "right";
  setActivePane: (side: "left" | "right") => void;
  /** Какая секция сейчас тащится из сайдбара */
  dragging: SectionId | null;
  setDragging: (id: SectionId | null) => void;
  /** Видна ли левая панель */
  leftVisible: boolean;
  setLeftVisible: (v: boolean) => void;
  /** Открыта ли правая панель (независимо от rightSection) */
  rightOpen: boolean;
  setRightOpen: (v: boolean) => void;
  /** Счётчик для принудительного обновления списка провайдеров */
  providersRefreshKey: number;
  bumpProviders: () => void;
  /** Pre-fill данные для BugsSection (от анализатора логов) */
  bugPrefill: BugPrefill | null;
  setBugPrefill: (data: BugPrefill | null) => void;
}

const WorkspaceContext = createContext<WorkspaceCtx>({
  provider: "gigacode",
  setProvider: () => {},
  providerStatuses: null,
  setProviderStatuses: () => {},
  rightSection: null,
  setRightSection: () => {},
  activePane: "left",
  setActivePane: () => {},
  dragging: null,
  setDragging: () => {},
  leftVisible: true,
  setLeftVisible: () => {},
  rightOpen: false,
  setRightOpen: () => {},
  providersRefreshKey: 0,
  bumpProviders: () => {},
  bugPrefill: null,
  setBugPrefill: () => {},
});

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [provider, setProvider] = useState("gigacode");
  const [providerStatuses, setProviderStatuses] = useState<Record<string, "green" | "yellow" | "red"> | null>(null);
  const [rightSection, setRightSection] = useState<SectionId | null>(null);
  const [activePane, setActivePane] = useState<"left" | "right">("left");
  const [dragging, setDragging] = useState<SectionId | null>(null);
  const [leftVisible, setLeftVisible] = useState(true);
  const [rightOpen, setRightOpen] = useState(false);
  const [providersRefreshKey, setProvidersRefreshKey] = useState(0);
  const bumpProviders = () => setProvidersRefreshKey((k) => k + 1);
  const [bugPrefill, setBugPrefill] = useState<BugPrefill | null>(null);

  return (
    <WorkspaceContext.Provider
      value={{
        provider, setProvider,
        providerStatuses, setProviderStatuses,
        rightSection, setRightSection,
        activePane, setActivePane,
        dragging, setDragging,
        leftVisible, setLeftVisible,
        rightOpen, setRightOpen,
        providersRefreshKey, bumpProviders,
        bugPrefill, setBugPrefill,
      }}
    >
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace() {
  return useContext(WorkspaceContext);
}

/**
 * Открыты две рабочие зоны. Правило раскладки разделов с результатом: зона одна — результат сбоку от формы,
 * зон две — места по ширине мало, результат под формой.
 */
export function useSplitView(): boolean {
  const { leftVisible, rightOpen } = useContext(WorkspaceContext);
  return leftVisible && rightOpen;
}
