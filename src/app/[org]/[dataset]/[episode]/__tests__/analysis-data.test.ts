import { expect, test } from "bun:test";
import {
  alignEpisodeCharts,
  episodePointScope,
  mergeAnalysisGroups,
  timelineRows,
} from "../analysis-data";

test("combines unequal time-domain feeds without assigning values to another frame", () => {
  const actions = [
    { timestamp: 0.031, action: 10 },
    { timestamp: 0.072, action: 20 },
  ];
  const progress = [
    { timestamp: 0.05, progress: 0.5 },
    { timestamp: 0.072, progress: 0.8 },
  ];
  expect(mergeAnalysisGroups([actions, progress])).toEqual([
    { timestamp: 0.031, action: 10 },
    { timestamp: 0.05, progress: 0.5 },
    { timestamp: 0.072, action: 20, progress: 0.8 },
  ]);
});

test("keeps the rows on the source timeline and drops episode padding", () => {
  const rows = [0, 0.031, 0.072, 0.11, 0.14].map((timestamp) => ({
    timestamp,
    action: timestamp,
  }));
  expect(timelineRows(rows, [0, 0.031, 0.072, 0.11])).toEqual(rows.slice(0, 4));
  expect(rows).toHaveLength(5);
});

test("keeps optional feeds by time without treating progress as source frames", () => {
  const rows = [
    { timestamp: 0.05, progress: 0.5 },
    { timestamp: 0.14, progress: 1 },
  ];
  expect(timelineRows(rows, [0, 0.031, 0.072, 0.11])).toEqual([rows[0]]);
});

test("preserves an unknown timeline and excludes nonfinite timestamps with known bounds", () => {
  const rows = [{ timestamp: NaN }, { timestamp: 0.1 }];
  expect(timelineRows(rows, [])).toBe(rows);
  expect(timelineRows(rows, [0, 0.1])).toEqual([rows[1]]);
});

test("restores downsampled v3 chart times to exact source rows without changing values", () => {
  const flat = [
    { timestamp: 0, "action | 0": 10 },
    { timestamp: 0.15, "action | 0": 20 },
    { timestamp: 0.3, "action | 0": 30 },
  ];
  const group = flat.map((row) => ({
    timestamp: row.timestamp,
    "0": { action: row["action | 0"] },
  }));
  const progress = flat.map((row) => ({
    timestamp: row.timestamp,
    progress: 0.5,
  }));
  const groups = [group, progress];
  const result = alignEpisodeCharts(
    flat,
    groups,
    [0, 0.02, 0.07, 0.09, 0.12],
    true,
  );
  expect(result[0].map((row) => row.timestamp)).toEqual([0, 0.07, 0.12]);
  expect(result[0].map((row) => row["0"])).toEqual([
    { action: 10 },
    { action: 20 },
    { action: 30 },
  ]);
  expect(result[1]).toBe(progress);
  expect(group[2].timestamp).toBe(0.3);
});

test("does not infer source timestamps from unavailable data or remap v2 charts", () => {
  const flat = [{ timestamp: 0 }, { timestamp: 0.1 }];
  const groups = [flat];
  expect(alignEpisodeCharts(flat, groups, [], true)).toBe(groups);
  expect(alignEpisodeCharts(flat, groups, [0, 0.1], false)).toBe(groups);
});

test("reports full-episode sampled denominators", () => {
  const rows = [{ timestamp: 0 }, { timestamp: 0.1 }];
  expect(episodePointScope(rows.length, 4)).toEqual({
    pointCount: 2,
    sourceFrameCount: 4,
    sampled: true,
  });
  expect(episodePointScope(4, 4).sampled).toBe(false);
  expect(episodePointScope(2, 0)).toEqual({
    pointCount: 2,
    sourceFrameCount: null,
    sampled: null,
  });
});
