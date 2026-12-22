import { afterEach, expect, mock, spyOn, test, type Mock } from "bun:test";
import * as parquet from "@/utils/parquetUtils";
import * as versions from "@/utils/versionUtils";
import {
  getEpisodeData,
  loadAllEpisodeLengthsV3,
  loadCrossEpisodeActionVariance,
  loadEpisodeVectors,
} from "../fetch-data";

afterEach(() => mock.restore());

const FRAMES = 4;

/**
 * A v3.0 dataset of `episodes` episodes of four frames, `perFile` episodes
 * per data file; metadata in chunk-000/file-000 and chunk-001/file-000.
 */
function v3Dataset(episodes: number, perFile: number) {
  const info: parquet.DatasetMetadata = {
    codebase_version: "v3.0",
    robot_type: "test",
    total_episodes: episodes,
    total_frames: episodes * FRAMES,
    total_tasks: 1,
    total_videos: 0,
    total_chunks: 1,
    chunks_size: 1000,
    fps: 30,
    splits: {},
    data_path: "data/chunk-{chunk_index:03d}/file-{file_index:03d}.parquet",
    video_path:
      "videos/{video_key}/chunk-{chunk_index:03d}/file-{file_index:03d}.mp4",
    features: {
      action: { dtype: "float32", shape: [1], names: ["joint"] },
      "observation.state": { dtype: "float32", shape: [1], names: ["joint"] },
    },
  };
  spyOn(versions, "getDatasetVersionAndInfo").mockResolvedValue({
    version: "v3.0",
    info,
  });
  const metadataRow = (episode: number) => ({
    episode_index: episode,
    "data/chunk_index": 0,
    "data/file_index": Math.floor(episode / perFile),
    dataset_from_index: episode * FRAMES,
    dataset_to_index: episode * FRAMES + FRAMES,
    length: FRAMES,
    tasks: ["pick"],
  });
  const half = Math.ceil(episodes / 2);
  const metadata = [new ArrayBuffer(2), new ArrayBuffer(2)];
  const dataFiles = new Map<string, ArrayBuffer>();
  const firstIndex = new Map<ArrayBuffer, number>();
  spyOn(parquet, "fetchParquetFile").mockImplementation(async (url) => {
    if (url.endsWith("meta/episodes/chunk-000/file-000.parquet"))
      return metadata[0];
    if (url.endsWith("meta/episodes/chunk-001/file-000.parquet"))
      return metadata[1];
    const data = /data\/chunk-000\/file-(\d+)\.parquet$/.exec(url);
    if (data) {
      if (!dataFiles.has(url)) {
        const file = new ArrayBuffer(1);
        dataFiles.set(url, file);
        firstIndex.set(file, Number(data[1]) * perFile * FRAMES);
      }
      return dataFiles.get(url)!;
    }
    throw new Error(`fetch head failed 404 ${url}`);
  });
  const reads = spyOn(parquet, "readParquetAsObjects").mockImplementation(
    async (file, columns, range) => {
      if (file === metadata[0])
        return Array.from({ length: half }, (_, i) => metadataRow(i));
      if (file === metadata[1])
        return Array.from({ length: episodes - half }, (_, i) =>
          metadataRow(half + i),
        );
      const start = firstIndex.get(file as ArrayBuffer) ?? 0;
      const rows = Array.from({ length: perFile * FRAMES }, (_, i) => ({
        index: start + i,
        timestamp: (i % FRAMES) / 30,
        action: [Math.sin(start + i)],
        "observation.state": [Math.cos(start + i)],
      }));
      const picked = rows.slice(range?.rowStart ?? 0, range?.rowEnd);
      return columns?.length
        ? picked.map((row) =>
            Object.fromEntries(
              columns.map((column) => [
                column,
                row[column as keyof typeof row],
              ]),
            ),
          )
        : picked;
    },
  );
  return { info, metadata, reads, firstIndex };
}

test("episode metadata is parsed once while moving between episodes", async () => {
  const { metadata, reads } = v3Dataset(6, 6);
  for (const episode of [0, 4, 1, 5]) {
    const loaded = await getEpisodeData("fixture", "cache", episode);
    expect(loaded.episodeId).toBe(episode);
  }
  const metadataReads = reads.mock.calls.filter(([file]) =>
    metadata.includes(file as ArrayBuffer),
  );
  expect(metadataReads).toHaveLength(2);
});

test("episode lengths cover every metadata chunk", async () => {
  v3Dataset(6, 6);
  const lengths = await loadAllEpisodeLengthsV3("fixture/lengths", "v3.0", 30);
  expect(lengths?.allEpisodeLengths.map((item) => item.episodeIndex)).toEqual([
    0, 1, 2, 3, 4, 5,
  ]);
});

test("a metadata file that fails to read is an error, not fewer episodes", async () => {
  v3Dataset(6, 3);
  const fetchFile = parquet.fetchParquetFile as unknown as Mock<
    typeof parquet.fetchParquetFile
  >;
  const serve = fetchFile.getMockImplementation()!;
  fetchFile.mockImplementation(async (url) => {
    if (url.endsWith("meta/episodes/chunk-001/file-000.parquet"))
      throw new Error("fetch head failed 500");
    return serve(url);
  });
  // An error, not a walk that stops here and shows 3 of 6 episodes.
  await expect(
    loadAllEpisodeLengthsV3("fixture/lengths-500", "v3.0", 30),
  ).rejects.toThrow("500");
});

test("the 3D view reads every frame of the episode's rows, not a sample", async () => {
  const { info } = v3Dataset(6, 3);
  // episode 4 sits in file-001 (episodes 3..5): rows 4..7 of the file, index 16..19
  const { timestamps, columns } = await loadEpisodeVectors(
    "fixture/vectors",
    "v3.0",
    info,
    4,
    ["observation.state", "action", "not.a.feature"],
  );
  expect(timestamps).toEqual([0, 1 / 30, 2 / 30, 3 / 30]);
  expect(columns["observation.state"]).toEqual(
    [16, 17, 18, 19].map((index) => [Math.cos(index)]),
  );
  expect(columns.action).toEqual(
    [16, 17, 18, 19].map((index) => [Math.sin(index)]),
  );
  expect(columns["not.a.feature"]).toBeUndefined();
});

/** Serves every requested row range of a v3Dataset data file. */
function serveRowRanges(firstIndex: Map<ArrayBuffer, number>) {
  return spyOn(parquet, "readParquetRowRanges").mockImplementation(
    async (file, columns, ranges) => {
      const start = firstIndex.get(file as ArrayBuffer) ?? 0;
      return ranges.map(([a, b]) =>
        Object.fromEntries(
          columns.map((column) => [
            column,
            Array.from({ length: b - a }, (_, k) => [Math.sin(start + a + k)]),
          ]),
        ),
      );
    },
  );
}

test("cross-episode analysis fails on a data read error and reads again on retry", async () => {
  const { info, firstIndex } = v3Dataset(6, 2);
  serveRowRanges(firstIndex);
  const fetchFile = parquet.fetchParquetFile as unknown as Mock<
    typeof parquet.fetchParquetFile
  >;
  const serve = fetchFile.getMockImplementation()!;
  let nasDown = true;
  const dataRequests: string[] = [];
  fetchFile.mockImplementation(async (url) => {
    if (/\/data\/chunk-\d+\/file-\d+\.parquet$/.test(url)) {
      dataRequests.push(url);
      if (nasDown) throw new Error("fetch head failed 503");
    }
    return serve(url);
  });

  // An error, not every file skipped and "no statistics" in the panel.
  await expect(
    loadCrossEpisodeActionVariance("fixture/cross-503", "v3.0", info, 30),
  ).rejects.toThrow("503");
  // The first failure stops the walk: no file starts after it.
  expect(dataRequests.length).toBeLessThanOrEqual(2);

  nasDown = false;
  const retried = await loadCrossEpisodeActionVariance(
    "fixture/cross-503",
    "v3.0",
    info,
    30,
  );
  expect(retried?.numEpisodes).toBe(6);
});

test("cross-episode analysis leaves out only data files that are not there", async () => {
  const { info, firstIndex } = v3Dataset(6, 2);
  serveRowRanges(firstIndex);
  const fetchFile = parquet.fetchParquetFile as unknown as Mock<
    typeof parquet.fetchParquetFile
  >;
  const serve = fetchFile.getMockImplementation()!;
  fetchFile.mockImplementation(async (url) => {
    if (url.endsWith("data/chunk-000/file-001.parquet"))
      throw new Error(`fetch head failed 404 ${url}`);
    return serve(url);
  });

  const result = await loadCrossEpisodeActionVariance(
    "fixture/cross-404",
    "v3.0",
    info,
    30,
  );
  // Episodes 2 and 3 live in the missing file.
  expect(result?.numEpisodes).toBe(4);
});

test("cross-episode analysis reads only sampled rows, a few files at a time, once", async () => {
  const { info, reads, firstIndex } = v3Dataset(150, 30);
  const requested: Array<{ start: number; ranges: [number, number][] }> = [];
  let inFlight = 0;
  let mostInFlight = 0;
  spyOn(parquet, "readParquetRowRanges").mockImplementation(
    async (file, columns, ranges) => {
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      const start = firstIndex.get(file as ArrayBuffer) ?? 0;
      requested.push({ start, ranges: ranges.map(([a, b]) => [a, b]) });
      return ranges.map(([a, b]) =>
        Object.fromEntries(
          columns.map((column) => [
            column,
            Array.from({ length: b - a }, (_, k) =>
              column === "action"
                ? [Math.sin(start + a + k)]
                : [Math.cos(start + a + k)],
            ),
          ]),
        ),
      );
    },
  );

  const first = await loadCrossEpisodeActionVariance(
    "fixture/cross",
    "v3.0",
    info,
    30,
  );
  const again = await loadCrossEpisodeActionVariance(
    "fixture/cross",
    "v3.0",
    info,
    30,
  );

  expect(again).toBe(first);
  expect(first?.numEpisodes).toBe(120);
  expect(requested).toHaveLength(5);
  expect(mostInFlight).toBeLessThanOrEqual(2);
  // Every requested range is one sampled episode's own rows in its file.
  const sampled = Array.from({ length: 120 }, (_, i) =>
    Math.round((i * 149) / 119),
  );
  const episodesRead = requested
    .flatMap(({ start, ranges }) =>
      ranges.map(([a, b]) => {
        expect(b - a).toBe(FRAMES);
        return (start + a) / FRAMES;
      }),
    )
    .sort((a, b) => a - b);
  expect(episodesRead).toEqual(sampled);
  // No data file was turned into row objects beyond its first index.
  for (const [, columns, range] of reads.mock.calls) {
    if (columns?.includes("action")) throw new Error("full data read");
    if (columns?.[0] === "index")
      expect(range).toEqual({ rowStart: 0, rowEnd: 1 });
  }
});
