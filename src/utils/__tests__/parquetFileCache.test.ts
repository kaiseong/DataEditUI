import { afterEach, expect, mock, test } from "bun:test";
import {
  ByteBudgetCache,
  cachedAsyncBufferForgettingFailures,
  fetchParquetFile,
} from "@/utils/parquetUtils";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("past the budget the files used longest ago are dropped", () => {
  const cache = new ByteBudgetCache<string>(100);
  const a = cache.set("a", "A");
  const b = cache.set("b", "B");
  const c = cache.set("c", "C");
  a(40);
  b(40);
  expect(cache.bytes).toBe(80);
  // Reading a makes b the one used longest ago.
  expect(cache.get("a")).toBe("A");
  c(40);
  expect(cache.get("b")).toBeUndefined();
  expect(cache.get("a")).toBe("A");
  expect(cache.get("c")).toBe("C");
  expect(cache.bytes).toBe(80);
  // A dropped file's late bytes are not counted.
  b(1000);
  expect(cache.bytes).toBe(80);
});

test("a file larger than the budget stays while it is the one growing", () => {
  const cache = new ByteBudgetCache<string>(100);
  cache.set("a", "A")(30);
  cache.set("big", "BIG")(150);
  expect(cache.get("a")).toBeUndefined();
  expect(cache.get("big")).toBe("BIG");
  expect(cache.bytes).toBe(150);
  // The next file that grows drops it.
  cache.set("c", "C")(10);
  expect(cache.get("big")).toBeUndefined();
  expect(cache.bytes).toBe(10);
});

test("a replaced file's bytes are forgotten", () => {
  const cache = new ByteBudgetCache<string>(100);
  const first = cache.set("a", "A1");
  first(60);
  const second = cache.set("a", "A2");
  expect(cache.bytes).toBe(0);
  first(60);
  second(10);
  expect(cache.bytes).toBe(10);
  expect(cache.get("a")).toBe("A2");
});

/** A file of `byteLength` bytes whose reads fail while `down` is set. */
function flakyFile(byteLength: number) {
  const state = { down: true };
  const file = {
    byteLength,
    async slice(start: number, end?: number) {
      if (state.down) throw new Error("fetch failed 503");
      return new ArrayBuffer((end ?? byteLength) - start);
    },
  };
  return { file, state };
}

test("only the byte ranges fetched and kept are counted", async () => {
  const { file, state } = flakyFile(1 << 20);
  const counted: number[] = [];
  const cached = cachedAsyncBufferForgettingFailures(file, (bytes) =>
    counted.push(bytes),
  );
  await expect(cached.slice(0, 10)).rejects.toThrow("503");
  state.down = false;
  await cached.slice(0, 10);
  await cached.slice(0, 10);
  await cached.slice(100, 300);
  expect(counted).toEqual([10, 200]);
});

test("a small file read whole counts its size once", async () => {
  const { file, state } = flakyFile(100);
  state.down = false;
  const counted: number[] = [];
  const cached = cachedAsyncBufferForgettingFailures(file, (bytes) =>
    counted.push(bytes),
  );
  await cached.slice(0, 4);
  await cached.slice(50, 100);
  expect(counted).toEqual([100]);
});

test("the same file is fetched once while it is kept", async () => {
  const requests: string[] = [];
  globalThis.fetch = mock(
    async (url: string | URL | Request, init?: RequestInit) => {
      requests.push(`${init?.method ?? "GET"} ${String(url)}`);
      return new Response(null, {
        status: 200,
        headers: { "Content-Length": String(2 << 20) },
      });
    },
  ) as unknown as typeof fetch;
  const url = "https://example.test/kept/data/chunk-000/file-000.parquet";
  const first = await fetchParquetFile(url);
  expect(await fetchParquetFile(url)).toBe(first);
  expect(requests).toEqual([`HEAD ${url}`]);
});
