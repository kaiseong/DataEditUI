import { describe, expect, test } from "bun:test";
import {
  datasetChoiceLabel,
  filterDatasetChoices,
  readRecentDatasets,
  rememberRecentDataset,
  RECENT_DATASET_LIMIT,
  RECENT_DATASETS_KEY,
} from "../dataset-choices";
import { duplicateNames } from "../library-presentation";

const raw = {
  id: "a",
  name: "pick_place_demo",
  storage_area: "raw" as const,
  total_episodes: 2040,
  relative_path: "hf/rainbowrobotics/pick_place_demo/revisions/1a2b3c4d5e",
};
const derived = {
  id: "b",
  name: "pick_place_demo",
  storage_area: "derived" as const,
  total_episodes: 1838,
  relative_path: "outputs/pick_place_demo",
};
const other = {
  id: "c",
  name: "pick-cup",
  storage_area: "derived" as const,
  total_episodes: null,
  relative_path: "Lab/pick-cup",
};

function memoryStore(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    data,
  };
}

describe("rail dataset choices", () => {
  test("labels tell 원본 and 작업본, episodes and same names apart", () => {
    const duplicated = duplicateNames([raw, derived, other]);
    expect(datasetChoiceLabel(raw, duplicated)).toBe(
      "pick_place_demo · 원본 · 2,040 EP · revisions/1a2b3c4",
    );
    expect(datasetChoiceLabel(derived, duplicated)).toBe(
      "pick_place_demo · 작업본 · 1,838 EP · outputs/pick_place_demo",
    );
    expect(datasetChoiceLabel(other, duplicated)).toBe("pick-cup · 작업본");
  });

  test("the filter matches every word in the name or the path, any case", () => {
    const all = [raw, derived, other];
    expect(filterDatasetChoices(all, "")).toEqual(all);
    expect(filterDatasetChoices(all, "PICK_Place")).toEqual([raw, derived]);
    expect(filterDatasetChoices(all, "pick_place outputs")).toEqual([derived]);
    expect(filterDatasetChoices(all, "LAB")).toEqual([other]);
    expect(filterDatasetChoices(all, "nothing")).toEqual([]);
  });

  test("recent datasets are kept newest first, without repeats, in a short list", () => {
    const store = memoryStore();
    expect(readRecentDatasets(store)).toEqual([]);
    rememberRecentDataset("a", store);
    rememberRecentDataset("b", store);
    expect(rememberRecentDataset("a", store)).toEqual(["a", "b"]);
    for (const id of ["c", "d", "e", "f", "g"])
      rememberRecentDataset(id, store);
    expect(readRecentDatasets(store)).toHaveLength(RECENT_DATASET_LIMIT);
    expect(readRecentDatasets(store)[0]).toBe("g");
  });

  test("broken or missing storage gives an empty list instead of an error", () => {
    expect(
      readRecentDatasets(memoryStore({ [RECENT_DATASETS_KEY]: "{not json" })),
    ).toEqual([]);
    expect(
      readRecentDatasets(memoryStore({ [RECENT_DATASETS_KEY]: '[1, "a"]' })),
    ).toEqual(["a"]);
    expect(readRecentDatasets(null)).toEqual([]);
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readRecentDatasets(throwing)).toEqual([]);
    expect(rememberRecentDataset("a", throwing)).toEqual(["a"]);
  });
});
