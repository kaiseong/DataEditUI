import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as parquet from "@/utils/parquetUtils";
import * as versions from "@/utils/versionUtils";
import { getEpisodeData, loadCrossEpisodeActionVariance } from "../fetch-data";
import { validFrameTimeline } from "@/context/time-context";
import ActionInsightsPanel from "@/components/action-insights-panel";
import { FlaggedEpisodesProvider } from "@/context/flagged-episodes-context";

afterEach(() => mock.restore());

function fixture(version: string, timestamps: unknown[]) {
  const info: parquet.DatasetMetadata = {
    codebase_version: version,
    robot_type: "test",
    total_episodes: 1,
    total_frames: timestamps.length,
    total_tasks: 1,
    total_videos: 0,
    total_chunks: 1,
    chunks_size: 1000,
    fps: 30,
    splits: {},
    data_path: "data/{episode_chunk}/episode_{episode_index}.parquet",
    video_path: "videos/{video_key}/episode_{episode_index}.mp4",
    features: {
      action: { dtype: "float32", shape: [1], names: ["joint"] },
      "observation.state": { dtype: "float32", shape: [1], names: ["joint"] },
    },
  };
  const rows = timestamps.map((timestamp, index) => ({
    timestamp,
    index,
    episode_index: 0,
    language_instruction: "test",
    action: [Math.sin(index / 10)],
    "observation.state": [Math.sin((index - 6) / 10)],
  }));
  const data = new ArrayBuffer(1);
  const metadata = new ArrayBuffer(2);
  spyOn(versions, "getDatasetVersionAndInfo").mockResolvedValue({
    version,
    info,
  });
  spyOn(parquet, "fetchParquetFile").mockImplementation(async (url) => {
    if (url.includes("/meta/episodes/")) return metadata;
    if (url.includes("/data/")) return data;
    throw new Error("Optional file absent in fixture");
  });
  spyOn(parquet, "readParquetAsObjects").mockImplementation(
    async (file, _columns, range) => {
      if (file === metadata)
        return [
          {
            episode_index: 0,
            "data/chunk_index": 0,
            "data/file_index": 0,
            dataset_from_index: 0,
            dataset_to_index: rows.length,
            length: rows.length,
            tasks: ["test"],
          },
        ];
      return rows.slice(range?.rowStart ?? 0, range?.rowEnd ?? rows.length);
    },
  );
  return { info, rows };
}

for (const version of ["v2.0", "v2.1", "v3.0"]) {
  for (const [label, timestamps] of [
    ["missing", [0, undefined, 0.072]],
    ["nonfinite", [0, NaN, 0.072]],
    ["out-of-order", [0, 0.072, 0.031]],
    ["duplicate", [0, 0, 0.072]],
  ] as const) {
    test(`${version} loader never renumbers ${label} source timestamps`, async () => {
      fixture(version, [...timestamps]);
      const loaded = await getEpisodeData("fixture", "timeline", 0);
      expect(loaded.frameTimestamps).toEqual([]);
      expect(
        validFrameTimeline(loaded.frameTimestamps!, loaded.duration),
      ).toEqual([]);
    });
  }
  test(`${version} loader preserves irregular but valid source ordinals`, async () => {
    fixture(version, [0, 0.031, 0.072]);
    const loaded = await getEpisodeData("fixture", "timeline", 0);
    expect(loaded.frameTimestamps).toEqual([0, 0.031, 0.072]);
    expect(
      validFrameTimeline(loaded.frameTimestamps!, loaded.duration),
    ).toEqual([0, 0.031, 0.072]);
  });
}

test("sampled aggregate lags do not invent source-frame seconds", async () => {
  const { info } = fixture(
    "v2.1",
    Array.from({ length: 4999 }, (_, i) => i / 30),
  );
  const aggregate = await loadCrossEpisodeActionVariance(
    "fixture/timeline",
    "v2.1",
    {
      ...info,
      total_episodes: 2,
      total_frames: 9998,
    },
    30,
  );
  expect(aggregate?.aggAutocorrelation?.suggestedChunk).toBeGreaterThan(0);
  expect(aggregate?.aggAlignment?.meanPeakLag).not.toBe(0);
  const html = renderToStaticMarkup(
    createElement(
      FlaggedEpisodesProvider,
      null,
      createElement(ActionInsightsPanel, {
        flatChartData: [{ timestamp: 0, "action | joint": 0 }],
        fps: 30,
        crossEpisodeData: aggregate,
        crossEpisodeLoading: false,
        sourceFrameCount: 1,
      }),
    ),
  );
  // Inspect numeric duration values, not localized prose or prompt wording.
  expect(html.match(/\(\d+\.\d+s\)/g) ?? []).toEqual([]);
});

test("optional progress data never delays the base episode data", async () => {
  fixture("v3.0", [0, 0.031, 0.072]);
  // Progress parquet candidates hang forever; the base data must still load.
  spyOn(parquet, "fetchParquetFile").mockImplementation((url) => {
    if (url.includes("/meta/episodes/"))
      return Promise.resolve(new ArrayBuffer(2));
    if (url.includes("/data/")) return Promise.resolve(new ArrayBuffer(1));
    return new Promise<ArrayBuffer>(() => {});
  });
  const loaded = await Promise.race([
    getEpisodeData("fixture", "timeline", 0),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("base data waited on progress")), 2000),
    ),
  ]);
  expect(loaded.chartDataGroups.length).toBeGreaterThan(0);
  expect(loaded.lateChartGroups).toBeInstanceOf(Promise);
});

test("absent progress files resolve lateChartGroups to an empty list", async () => {
  fixture("v2.1", [0, 0.031, 0.072]);
  const loaded = await getEpisodeData("fixture", "timeline", 0);
  expect(await loaded.lateChartGroups).toEqual([]);
});
