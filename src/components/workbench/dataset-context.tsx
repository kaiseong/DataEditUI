"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { createContext, useContext, useEffect, useState } from "react";
import {
  getDataset,
  WorkbenchApiError,
  type DatasetSummary,
} from "@/lib/workbench-api";
import {
  datasetIdFromRoute,
  datasetSiblingPath,
  datasetWorkflowHref,
} from "@/lib/dataset-navigation";
import { UNKNOWN_DATASET_MESSAGE } from "@/lib/request-errors";

type DatasetContextValue = {
  readonly datasetId: string;
  readonly dataset: DatasetSummary | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly selectDataset: (id: string) => void;
  readonly refreshDataset: () => void;
};

const DatasetContext = createContext<DatasetContextValue | null>(null);

export function useDatasetContext() {
  const value = useContext(DatasetContext);
  if (!value) throw new Error("DatasetContextProvider is required");
  return value;
}

/** The context where there may be none (a band rendered alone, in tests). */
export function useOptionalDatasetContext(): DatasetContextValue | null {
  return useContext(DatasetContext);
}

/** Shown when the server does not know the dataset id. */
export { UNKNOWN_DATASET_MESSAGE };

export function datasetLoadError(error: unknown): string {
  if (error instanceof WorkbenchApiError && error.status === 404)
    return UNKNOWN_DATASET_MESSAGE;
  return error instanceof Error
    ? error.message
    : "선택한 데이터셋을 불러오지 못했습니다.";
}

export function DatasetContextProvider({
  children,
}: {
  readonly children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const search = useSearchParams();
  const datasetId = datasetIdFromRoute(pathname, search.toString());
  const [record, setRecord] = useState<{
    id: string;
    dataset: DatasetSummary | null;
    error: string | null;
  } | null>(null);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (!datasetId) return;
    let active = true;
    setRecord(null);
    void getDataset(datasetId).then(
      (dataset) => {
        if (active) setRecord({ id: datasetId, dataset, error: null });
      },
      (error: unknown) => {
        if (active)
          setRecord({
            id: datasetId,
            dataset: null,
            error: datasetLoadError(error),
          });
      },
    );
    return () => {
      active = false;
    };
  }, [datasetId, refresh]);

  const current = record?.id === datasetId ? record : null;
  // A new history entry on every step: Back returns to the dataset
  // left behind, as on the overview and 선별·가공.
  function selectDataset(id: string) {
    if (pathname.startsWith("/datasets/")) {
      // Stay on the same step (overview, curate) for the new dataset.
      router.push(id ? datasetSiblingPath(pathname, id) : "/library");
      return;
    }
    const parameters = new URLSearchParams(search.toString());
    parameters.delete("job");
    // A segmentation batch and camera belong to the dataset left behind.
    parameters.delete("batch");
    parameters.delete("camera");
    router.push(datasetWorkflowHref(`${pathname}?${parameters}`, id), {
      scroll: false,
    });
  }

  return (
    <DatasetContext.Provider
      value={{
        datasetId,
        dataset: current?.dataset ?? null,
        loading: Boolean(datasetId && !current),
        error: current?.error ?? null,
        selectDataset,
        refreshDataset: () => setRefresh((value) => value + 1),
      }}
    >
      {children}
    </DatasetContext.Provider>
  );
}
