import { afterEach, expect, mock, test } from "bun:test";
import { parquetMetadataAsync } from "hyparquet";
import {
  cachedAsyncBufferForgettingFailures,
  fetchParquetFile,
  parquetColumnNames,
  readParquetAsObjects,
  readParquetRowRanges,
  rowGroupSpans,
} from "@/utils/parquetUtils";

// 24 rows (index 100..123, action [i, i / 2], observation.state [-i, 3i],
// stats/action/min [0.5]) in row groups of 10, 10 and 4, written by pyarrow
// 26 with snappy pages, no statistics and no dictionary.
const FIXTURE =
  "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ACgAAAAmABwVChklBgAZOBBzdGF0cy9hY3Rpb24vbWluBGxpc3QHZWxlbWVudBUCFhQWngIWqAEmgg1JHBUAFQAVBAA8KSYUABlGAAAAFAAAABa6CBYUJoYHFqQHABlMJgAcFQQZJQYAGRgFaW5kZXgVAhYIFnIWaiaqDkkcFQAVABUCADwpBhkmAAgAAAAmABwVCBklBgAZOAZhY3Rpb24EbGlzdAdlbGVtZW50FQIWEBZ+FoABJpQPSRwVABUAFQIAPCkmCAgZRgAAABAAAAAmABwVCBklBgAZOBFvYnNlcnZhdGlvbi5zdGF0ZQRsaXN0B2VsZW1lbnQVAhYQFn4WgAEmlBBJHBUAFQAVAgA8KSYICBlGAAAAEAAAACYAHBUKGSUGABk4EHN0YXRzL2FjdGlvbi9taW4EbGlzdAdlbGVtZW50FQIWCBZ+FlQmlBFJHBUAFQAVAgA8KSYIABlGAAAACAAAABbsAxYIJqoOFr4DABkcGAxBUlJPVzpzY2hlbWEYzAQvLy8vLzdBQkFBQVFBQUFBQUFBS0FBd0FCZ0FGQUFnQUNnQUFBQUFCQkFBTUFBQUFDQUFJQUFBQUJBQUlBQUFBQkFBQUFBUUFBQUJJQVFBQTFBQUFBR3dBQUFBRUFBQUEyUDcvL3dBQUFRd1VBQUFBS0FBQUFBUUFBQUFCQUFBQUlBQUFBQkFBQUFCemRHRjBjeTloWTNScGIyNHZiV2x1QUFBQUFFVC8vLzhRLy8vL0FBQUJBeEFBQUFBWUFBQUFCQUFBQUFBQUFBQUVBQUFBYVhSbGJRQUFBQUJDLy8vL0FBQUNBRHovLy84QUFBRU1GQUFBQUNnQUFBQUVBQUFBQVFBQUFDQUFBQUFSQUFBQWIySnpaWEoyWVhScGIyNHVjM1JoZEdVQUFBQ28vLy8vZFAvLy93QUFBUU1RQUFBQUdBQUFBQVFBQUFBQUFBQUFCQUFBQUdsMFpXMEFBQUFBcHYvLy93QUFBUUNnLy8vL0FBQUJEQlFBQUFBZ0FBQUFCQUFBQUFFQUFBQVlBQUFBQmdBQUFHRmpkR2x2YmdBQUJBQUVBQVFBQUFEUS8vLy9BQUFCQXhBQUFBQWNBQUFBQkFBQUFBQUFBQUFFQUFBQWFYUmxiUUFBQmdBSUFBWUFCZ0FBQUFBQUFRQVFBQlFBQ0FBR0FBY0FEQUFBQUJBQUVBQUFBQUFBQVFJUUFBQUFJQUFBQUFRQUFBQUFBQUFBQlFBQUFHbHVaR1Y0QUFBQUNBQU1BQWdBQndBSUFBQUFBQUFBQVVBQUFBQT0AGCBwYXJxdWV0LWNwcC1hcnJvdyB2ZXJzaW9uIDI2LjAuMRlMHAAAHAAAHAAAHAAAAJoGAABQQVIx";

function fixture(): ArrayBuffer {
  return Uint8Array.from(atob(FIXTURE), (char) => char.charCodeAt(0)).buffer;
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("column names come from the footer", async () => {
  expect(await parquetColumnNames(fixture())).toEqual([
    "index",
    "action",
    "observation.state",
    "stats/action/min",
  ]);
});

test("row ranges hold exactly what a full read has at those rows", async () => {
  const file = fixture();
  const columns = ["action", "observation.state"];
  const full = await readParquetAsObjects(file, columns);
  // Within a row group, across groups, past the end, empty and outside.
  const ranges = [
    [3, 7],
    [8, 13],
    [19, 30],
    [2, 2],
    [40, 50],
  ] as const;
  const parts = await readParquetRowRanges(file, columns, ranges);
  expect(parts.map((part) => part.action.length)).toEqual([4, 5, 5, 0, 0]);
  ranges.forEach(([start], index) => {
    for (const column of columns) {
      expect(parts[index][column]).toEqual(
        full
          .slice(start, start + parts[index][column].length)
          .map((row) => row[column]),
      );
    }
  });
  expect(parts[1].action[0]).toEqual([8, 4]);
});

test("an optional file the server does not have is asked for once", async () => {
  const requests: string[] = [];
  globalThis.fetch = mock(
    async (url: string | URL | Request, init?: RequestInit) => {
      requests.push(`${init?.method ?? "GET"} ${String(url)}`);
      return new Response(null, { status: 404 });
    },
  ) as unknown as typeof fetch;
  const url = "https://example.test/missing/sarm_progress.parquet";
  await expect(fetchParquetFile(url, { optional: true })).rejects.toThrow(
    "404",
  );
  await expect(fetchParquetFile(url, { optional: true })).rejects.toThrow(
    "404",
  );
  expect(requests).toEqual([`HEAD ${url}`]);
});

test("a data or metadata file that answered 404 is asked for again", async () => {
  // The server also answers 404 while the NAS or the dataset is briefly
  // unavailable: one miss must not break the file until the tab reloads.
  let requests = 0;
  globalThis.fetch = mock(async () => {
    requests += 1;
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  const url =
    "https://example.test/flaky/meta/episodes/chunk-000/file-000.parquet";
  await expect(fetchParquetFile(url)).rejects.toThrow("404");
  await expect(fetchParquetFile(url)).rejects.toThrow("404");
  expect(requests).toBe(2);
});

test("other failures are asked for again", async () => {
  let requests = 0;
  globalThis.fetch = mock(async () => {
    requests += 1;
    return new Response(null, { status: 503 });
  }) as unknown as typeof fetch;
  const url = "https://example.test/busy/srm_progress.parquet";
  await expect(fetchParquetFile(url)).rejects.toThrow("503");
  await expect(fetchParquetFile(url)).rejects.toThrow("503");
  expect(requests).toBe(2);
});

/** A file of `byteLength` bytes whose reads fail while `down` is set. */
function flakyFile(byteLength: number) {
  const state = { down: true, reads: [] as string[] };
  const file = {
    byteLength,
    async slice(start: number, end?: number) {
      state.reads.push(`${start}-${end}`);
      if (state.down) throw new Error("fetch failed 503");
      return new ArrayBuffer((end ?? byteLength) - start);
    },
  };
  return { file, state };
}

test("a byte range that failed is read again; one that worked is kept", async () => {
  const { file, state } = flakyFile(1 << 20);
  const cached = cachedAsyncBufferForgettingFailures(file);
  await expect(cached.slice(10, 20)).rejects.toThrow("503");
  // hyparquet's own cache keeps the failed promise: this read would fail too.
  state.down = false;
  expect((await cached.slice(10, 20)).byteLength).toBe(10);
  expect((await cached.slice(10, 20)).byteLength).toBe(10);
  // A suffix read and the same bytes by position share one entry.
  await cached.slice(-8);
  await cached.slice((1 << 20) - 8, 1 << 20);
  expect(state.reads).toEqual(["10-20", "10-20", "-8-undefined"]);
});

test("a small file read whole is read again after a failure", async () => {
  const { file, state } = flakyFile(100);
  const cached = cachedAsyncBufferForgettingFailures(file);
  await expect(cached.slice(0, 4)).rejects.toThrow("503");
  state.down = false;
  expect((await cached.slice(0, 4)).byteLength).toBe(4);
  expect((await cached.slice(50, 100)).byteLength).toBe(50);
  // Fetched whole when wrapped (failed), then once more for the retry.
  expect(state.reads).toEqual(["0-100", "0-100"]);
});

test("a file whose bytes failed once reads on the next try in the same tab", async () => {
  const bytes = new Uint8Array(fixture());
  let gets = 0;
  globalThis.fetch = mock(
    async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "HEAD")
        return new Response(null, {
          status: 200,
          headers: { "Content-Length": String(bytes.byteLength) },
        });
      gets += 1;
      if (gets === 1) return new Response("busy", { status: 503 });
      return new Response(bytes.slice(), { status: 206 });
    },
  ) as unknown as typeof fetch;
  const url = "https://example.test/hiccup/data/chunk-000/file-000.parquet";
  await expect(parquetColumnNames(await fetchParquetFile(url))).rejects.toThrow(
    "503",
  );
  expect(await parquetColumnNames(await fetchParquetFile(url))).toEqual([
    "index",
    "action",
    "observation.state",
    "stats/action/min",
  ]);
  expect(gets).toBe(2);
});

test("ranges become reads of the row groups that hold them", () => {
  // Row groups of 10, 10 and 4 rows (rows 0-9, 10-19, 20-23).
  expect(rowGroupSpans([10, 10, 4], [[1, 3]])).toEqual([[1, 3]]);
  // Ranges in groups 0 and 2: group 1 between them is not read.
  expect(
    rowGroupSpans(
      [10, 10, 4],
      [
        [21, 23],
        [1, 3],
      ],
    ),
  ).toEqual([
    [1, 3],
    [21, 23],
  ]);
  // Ranges sharing group 1 share one read; empty ranges need none.
  expect(
    rowGroupSpans(
      [10, 10, 4],
      [
        [3, 12],
        [15, 17],
        [5, 5],
      ],
    ),
  ).toEqual([[3, 17]]);
  expect(rowGroupSpans([10, 10, 4], [[4, 4]])).toEqual([]);
});

test("only the row groups holding a range are fetched", async () => {
  const bytes = fixture();
  const fetched: Array<[number, number]> = [];
  const file = {
    byteLength: bytes.byteLength,
    slice(start: number, end?: number) {
      fetched.push([start, end ?? bytes.byteLength]);
      return bytes.slice(start, end);
    },
  };
  const full = await readParquetAsObjects(bytes, ["action"]);
  const metadata = await parquetMetadataAsync(bytes);
  const parts = await readParquetRowRanges(
    file,
    ["action"],
    [
      [1, 3],
      [21, 23],
    ],
  );
  expect(parts.map((part) => part.action)).toEqual([
    full.slice(1, 3).map((row) => row.action),
    full.slice(21, 23).map((row) => row.action),
  ]);
  // The middle row group's action chunk is never asked for (the footer read
  // runs to the end of the file; this small file fits in it whole).
  const chunkReads = fetched.filter(([, end]) => end < bytes.byteLength);
  expect(chunkReads).toHaveLength(2);
  const middle = metadata.row_groups[1].columns
    .map((column) => column.meta_data!)
    .filter((meta) => meta.path_in_schema[0] === "action")
    .map((meta) => {
      const start = Number(
        meta.dictionary_page_offset || meta.data_page_offset,
      );
      return [start, start + Number(meta.total_compressed_size)] as const;
    });
  expect(middle).toHaveLength(1);
  for (const [start, end] of chunkReads)
    for (const [chunkStart, chunkEnd] of middle)
      expect(end <= chunkStart || start >= chunkEnd).toBe(true);
});
