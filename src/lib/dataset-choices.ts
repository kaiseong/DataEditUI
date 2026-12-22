import { datasetPathHint } from "./library-presentation";
import type { DatasetSummary } from "./workbench-api";

/** Datasets this browser worked on most recently (ids, newest first). */
export const RECENT_DATASETS_KEY = "datasetui.v1.recent-datasets";
export const RECENT_DATASET_LIMIT = 5;

type Choice = Pick<
  DatasetSummary,
  "id" | "name" | "storage_area" | "total_episodes" | "relative_path"
>;

type Store = Pick<Storage, "getItem" | "setItem">;

/**
 * One option of the rail's dataset selector: name, 원본/작업본 and episode
 * count, plus the path tail when another dataset has the same name.
 */
export function datasetChoiceLabel(
  dataset: Choice,
  duplicated: ReadonlySet<string>,
): string {
  const parts = [
    dataset.name,
    dataset.storage_area === "raw" ? "원본" : "작업본",
  ];
  if (dataset.total_episodes != null)
    parts.push(`${dataset.total_episodes.toLocaleString("ko-KR")} EP`);
  if (duplicated.has(dataset.name)) parts.push(datasetPathHint(dataset));
  return parts.join(" · ");
}

/** Datasets whose name or path holds every word of the filter, any case. */
export function filterDatasetChoices<T extends Choice>(
  datasets: readonly T[],
  filter: string,
): T[] {
  const words = filter.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...datasets];
  return datasets.filter((dataset) => {
    const text = `${dataset.name} ${dataset.relative_path}`.toLocaleLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** The recently used ids; empty when the browser keeps no storage. */
export function readRecentDatasets(
  store: Store | null = localStore(),
): string[] {
  try {
    const value: unknown = JSON.parse(
      store?.getItem(RECENT_DATASETS_KEY) ?? "[]",
    );
    return Array.isArray(value)
      ? value
          .filter((item): item is string => typeof item === "string")
          .slice(0, RECENT_DATASET_LIMIT)
      : [];
  } catch {
    return [];
  }
}

/** Puts `id` first among the recently used datasets and returns the list. */
export function rememberRecentDataset(
  id: string,
  store: Store | null = localStore(),
): string[] {
  const next = [
    id,
    ...readRecentDatasets(store).filter((item) => item !== id),
  ].slice(0, RECENT_DATASET_LIMIT);
  try {
    store?.setItem(RECENT_DATASETS_KEY, JSON.stringify(next));
  } catch {
    /* A browser without storage just has no recent list. */
  }
  return next;
}

function localStore(): Store | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}
