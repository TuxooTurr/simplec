"use client";

/**
 * MetricsUiContext
 *
 * Выбранная услуга сохраняется при переходе между разделами.
 */

import { createContext, useContext, useState, ReactNode, Dispatch, SetStateAction } from "react";

interface MetricsUiCtx {
  selectedServiceId: number | null;
  setSelectedServiceId: Dispatch<SetStateAction<number | null>>;
}

const MetricsUiContext = createContext<MetricsUiCtx>({
  selectedServiceId: null,
  setSelectedServiceId: () => {},
});

export function MetricsUiProvider({ children }: { children: ReactNode }) {
  const [selectedServiceId, setSelectedServiceId] = useState<number | null>(null);

  return (
    <MetricsUiContext.Provider value={{
      selectedServiceId, setSelectedServiceId,
    }}>
      {children}
    </MetricsUiContext.Provider>
  );
}

export function useMetricsUi() {
  return useContext(MetricsUiContext);
}
