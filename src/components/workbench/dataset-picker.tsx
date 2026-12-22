"use client";

import { useEffect, useRef, useState } from "react";
import {
  listDatasets,
  onDatasetsChanged,
  type DatasetSummary,
} from "@/lib/workbench-api";
import { useDatasetContext } from "./dataset-context";

/**
 * Every readable dataset; shared by the page picker and the rail. Loaded on
 * mount and again whenever something announces that the set changed (rename,
 * trash, restore, a finished job), so the rail does not go stale.
 */
export function useReadyDatasets() {
  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const loadedOnce = useRef(false);
  useEffect(
    () => onDatasetsChanged(() => setAttempt((value) => value + 1)),
    [],
  );
  useEffect(() => {
    const controller = new AbortController();
    // A background refresh keeps the current list usable while it loads.
    if (!loadedOnce.current) setLoading(true);
    setError(null);
    async function load() {
      const all: DatasetSummary[] = [];
      try {
        let page: DatasetSummary[];
        do {
          page = await listDatasets({
            readiness: "ready",
            limit: 500,
            offset: all.length,
            signal: controller.signal,
          });
          all.push(...page);
        } while (page.length === 500);
        if (!controller.signal.aborted) {
          loadedOnce.current = true;
          setDatasets(all.filter((item) => item.available));
        }
      } catch (cause) {
        if (!controller.signal.aborted)
          setError(
            cause instanceof Error
              ? cause.message
              : "목록을 불러오지 못했습니다.",
          );
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt]);
  return {
    datasets,
    loading,
    error,
    retry: () => setAttempt((value) => value + 1),
  };
}

export function DatasetPicker({
  disabled = false,
  label = "데이터셋",
}: {
  readonly disabled?: boolean;
  readonly label?: string;
}) {
  const { datasetId, dataset, selectDataset } = useDatasetContext();
  const { datasets, loading, error, retry } = useReadyDatasets();
  return (
    <div className="dataset-picker">
      <label>
        <span>{label}</span>
        <select
          value={datasetId}
          disabled={disabled || loading}
          onChange={(event) => selectDataset(event.target.value)}
        >
          <option value="">
            {loading ? "목록 불러오는 중…" : "데이터셋을 선택하세요"}
          </option>
          {datasetId && !datasets.some((item) => item.id === datasetId) && (
            <option value={datasetId} disabled>
              {dataset?.name ?? datasetId} · 현재 선택 확인 필요
            </option>
          )}
          {datasets.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name} · {item.codebase_version} ·{" "}
              {item.total_episodes ?? "?"} EP
            </option>
          ))}
        </select>
      </label>
      {error && (
        <p role="alert">
          {error}{" "}
          <button type="button" className="workbench-button" onClick={retry}>
            목록 다시 불러오기
          </button>
        </p>
      )}
      {!loading && !error && datasets.length === 0 && (
        <p role="status">
          열람 가능한 데이터셋이 없습니다. 라이브러리에서 파일 상태를
          확인하세요.
        </p>
      )}
    </div>
  );
}
