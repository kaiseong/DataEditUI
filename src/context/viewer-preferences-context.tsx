"use client";

import React, {
  createContext,
  useContext,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";

type HiddenList = [string[], Dispatch<SetStateAction<string[]>>];

const ViewerPreferencesContext = createContext<{
  series: HiddenList;
  cameras: HiddenList;
} | null>(null);

/**
 * Chart series and cameras hidden in the viewer, kept for the whole dataset:
 * they stay hidden while the viewer moves between episodes.
 */
export function ViewerPreferencesProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [hiddenSeries, setHiddenSeries] = useState<string[]>([]);
  const [hiddenCameras, setHiddenCameras] = useState<string[]>([]);
  const value = useMemo(
    () => ({
      series: [hiddenSeries, setHiddenSeries] as HiddenList,
      cameras: [hiddenCameras, setHiddenCameras] as HiddenList,
    }),
    [hiddenSeries, hiddenCameras],
  );
  return (
    <ViewerPreferencesContext.Provider value={value}>
      {children}
    </ViewerPreferencesContext.Provider>
  );
}

/** The dataset-wide hidden list, or this component's own list outside it. */
export function useHiddenList(kind: "series" | "cameras"): HiddenList {
  const shared = useContext(ViewerPreferencesContext);
  const own = useState<string[]>([]);
  return shared ? shared[kind] : own;
}
