type ChartRow = Record<string, number | Record<string, number>>;

export function mergeAnalysisGroups(
  groups: readonly (readonly ChartRow[])[],
): ChartRow[] {
  const byTime = new Map<number, ChartRow>();
  for (const group of groups) {
    for (const row of group) {
      if (typeof row.timestamp !== "number" || !Number.isFinite(row.timestamp))
        continue;
      byTime.set(row.timestamp, { ...byTime.get(row.timestamp), ...row });
    }
  }
  return [...byTime.entries()].sort(([a], [b]) => a - b).map(([, row]) => row);
}

/**
 * fetch-data evenly samples source rows (including both endpoints). v3 charts
 * replace their timestamps with a video-duration ramp; restore the source times
 * only when every source timestamp is known. Optional progress feeds have their
 * own rows/time ramp and must not be presented as exact source-frame data.
 */
export function alignEpisodeCharts(
  flat: Record<string, number>[],
  groups: ChartRow[][],
  timestamps: readonly number[],
  restoreSourceTime: boolean,
): ChartRow[][] {
  if (!restoreSourceTime || !flat.length || timestamps.length < flat.length) {
    return groups;
  }
  const sourceKeys = new Set(
    Object.keys(flat[0]).filter((key) => key !== "timestamp"),
  );
  return groups.map((group) => {
    const first = group[0];
    if (!first || group.length !== flat.length) return group;
    const keys = Object.entries(first).flatMap(([key, value]) =>
      key === "timestamp"
        ? []
        : typeof value === "number"
          ? [key]
          : Object.keys(value).map((prefix) => `${prefix} | ${key}`),
    );
    if (!keys.length || !keys.every((key) => sourceKeys.has(key))) return group;
    return group.map((row, index) => ({
      ...row,
      timestamp:
        timestamps[
          flat.length === 1
            ? 0
            : Math.round((index * (timestamps.length - 1)) / (flat.length - 1))
        ],
    }));
  });
}

/** The rows whose time lies on the episode's source frame timeline. */
export function timelineRows<
  T extends { readonly timestamp?: number | Record<string, number> },
>(rows: readonly T[], timestamps: readonly number[]): readonly T[] {
  if (!timestamps.length) return rows;
  const start = timestamps[0];
  const end = timestamps[timestamps.length - 1];
  return rows.filter(
    (row) =>
      typeof row.timestamp === "number" &&
      Number.isFinite(row.timestamp) &&
      row.timestamp >= start &&
      row.timestamp <= end,
  );
}

export function episodePointScope(
  pointCount: number,
  sourceFrameCount: number,
) {
  return {
    pointCount,
    sourceFrameCount: sourceFrameCount || null,
    sampled: sourceFrameCount ? pointCount < sourceFrameCount : null,
  };
}
