import {
  asyncBufferFromUrl,
  parquetMetadataAsync,
  parquetRead,
  parquetReadObjects,
  parquetSchema,
  type AsyncBuffer,
} from "hyparquet";
import { authHeaders } from "./auth";

export interface DatasetMetadata {
  codebase_version: string;
  robot_type: string;
  total_episodes: number;
  total_frames: number;
  total_tasks: number;
  total_videos: number;
  total_chunks: number;
  chunks_size: number;
  fps: number;
  splits: Record<string, string>;
  data_path: string;
  video_path: string;
  features: Record<
    string,
    {
      dtype: string;
      shape: number[];
      names: string[] | Record<string, unknown> | null;
      info?: Record<string, unknown>;
    }
  >;
}

// Dataset files are revalidated on every use ("no-cache"): the server sends
// an ETag and answers 304 for an unchanged file, so a changed file is never
// served stale and an unchanged one is not sent again.
export async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    cache: "no-cache",
    headers: authHeaders(url),
  });
  if (!res.ok) {
    throw new Error(
      `Failed to fetch JSON ${url}: ${res.status} ${res.statusText}`,
    );
  }
  return res.json() as Promise<T>;
}

export function formatStringWithVars(
  format: string,
  vars: Record<string, string | number>,
): string {
  return format.replace(/{(\w+)(?::\d+d)?}/g, (_, key) => String(vars[key]));
}

// Fetch and parse the Parquet file
type ParquetFile = ArrayBuffer | AsyncBuffer;

/**
 * Values by key, most recently used last, that together hold at most
 * `budget` bytes: going over it drops the entries used longest ago (never the
 * one that just grew).
 */
export class ByteBudgetCache<T> {
  private readonly entries = new Map<string, { value: T; bytes: number }>();
  private readonly budget: number;
  private held = 0;

  constructor(budget: number) {
    this.budget = budget;
  }

  /** The value under `key`, which becomes the most recently used. */
  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /**
   * Keep `value` under `key`. The returned function counts the bytes the
   * value comes to hold as they arrive; bytes for a value already dropped or
   * replaced are not counted.
   */
  set(key: string, value: T): (bytes: number) => void {
    const previous = this.entries.get(key);
    if (previous) {
      this.held -= previous.bytes;
      this.entries.delete(key);
    }
    const entry = { value, bytes: 0 };
    this.entries.set(key, entry);
    return (bytes) => {
      if (this.entries.get(key) !== entry) return;
      entry.bytes += bytes;
      this.held += bytes;
      for (const [other, kept] of this.entries) {
        if (this.held <= this.budget) break;
        if (other === key) continue;
        this.entries.delete(other);
        this.held -= kept.bytes;
      }
    };
  }

  /** Bytes the kept values hold. */
  get bytes(): number {
    return this.held;
  }
}

// Bytes of parquet files a tab keeps (footers, row groups read). The viewer
// stays open while episodes change in place; past this the files used longest
// ago are dropped and fetched again when next read, instead of every file ever
// read staying in memory until the tab closes.
export const PARQUET_CACHE_BYTES = 512 * 1024 * 1024;

const parquetFileCache = new ByteBudgetCache<AsyncBuffer>(PARQUET_CACHE_BYTES);
// Optional files (a progress parquet most datasets do not have) that answered
// 404 in this tab, like the bytes above: they are not asked again. Other files
// are: the server also answers 404 while the NAS or the dataset is briefly
// unavailable, and a remembered miss would break their episodes until reload.
const missingOptionalFiles = new Set<string>();

/** A request for a file the server does not have (hyparquet: "... 404"). */
export function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && /\b404\b/.test(error.message);
}

export async function fetchParquetFile(
  url: string,
  options?: { optional?: boolean },
): Promise<ParquetFile> {
  const cached = parquetFileCache.get(url);
  if (cached) return cached;
  const optional = options?.optional === true;
  if (optional && missingOptionalFiles.has(url)) {
    throw new Error(`fetch head failed 404 (missing earlier): ${url}`);
  }

  let file: AsyncBuffer;
  try {
    file = await asyncBufferFromUrl({
      url,
      requestInit: { cache: "no-cache", headers: authHeaders(url) },
    });
  } catch (error) {
    if (optional && isMissingFileError(error)) missingOptionalFiles.add(url);
    throw error;
  }
  let countBytes: (bytes: number) => void = () => {};
  const wrapped = cachedAsyncBufferForgettingFailures(file, (bytes) =>
    countBytes(bytes),
  );
  countBytes = parquetFileCache.set(url, wrapped);
  return wrapped;
}

// Files smaller than this are fetched whole, once (hyparquet's initial fetch
// size, which its own cachedAsyncBuffer uses the same way).
const WHOLE_FILE_BYTES = 1 << 19;

/**
 * hyparquet's cachedAsyncBuffer (each byte range fetched once, a small file
 * fetched whole), except that a fetch that failed is not kept: the next read of
 * those bytes asks the server again. hyparquet keeps the failed promise, so a
 * NAS hiccup in the middle of a file would break that file — and 다시 시도 —
 * until the page is reloaded. `onBytes` hears the size of every range it
 * fetched and keeps.
 */
export function cachedAsyncBufferForgettingFailures(
  file: AsyncBuffer,
  onBytes?: (bytes: number) => void,
): AsyncBuffer {
  const { byteLength } = file;
  const reads = new Map<string, Promise<ArrayBuffer>>();
  const read = (key: string, start: number, end?: number) => {
    const cached = reads.get(key);
    if (cached) return cached;
    const promise = Promise.resolve(file.slice(start, end));
    reads.set(key, promise);
    promise.then(
      (bytes) => {
        if (reads.get(key) === promise) onBytes?.(bytes.byteLength);
      },
      () => {
        if (reads.get(key) === promise) reads.delete(key);
      },
    );
    return promise;
  };
  if (byteLength < WHOLE_FILE_BYTES) {
    const whole = () => read("whole", 0, byteLength);
    whole();
    return {
      byteLength,
      slice: async (start, end) => (await whole()).slice(start, end),
    };
  }
  return {
    byteLength,
    slice: (start, end) =>
      read(
        `${start < 0 ? byteLength + start : start},${end ?? byteLength}`,
        start,
        end,
      ),
  };
}

/** Top-level column names, from the footer only. */
export async function parquetColumnNames(
  fileBuffer: ParquetFile,
): Promise<string[]> {
  const metadata = await parquetMetadataAsync(fileBuffer);
  return parquetSchema(metadata).children.map((child) => child.element.name);
}

/**
 * The row spans to read for [start, end) row ranges of a file with row
 * groups of `groupRows` rows: only the row groups that hold a range are read,
 * and ranges that share a row group share one span, so no group is decoded
 * twice. Spans come in row order; empty ranges need none.
 */
export function rowGroupSpans(
  groupRows: readonly number[],
  ranges: ReadonlyArray<readonly [number, number]>,
): Array<[number, number]> {
  const starts = [0];
  for (const rows of groupRows) starts.push(starts[starts.length - 1] + rows);
  /** The row group holding `row` (the last one for rows past the end). */
  const groupOf = (row: number) => {
    let low = 0;
    let high = Math.max(0, groupRows.length - 1);
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= row) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  const spans: Array<{ start: number; end: number; lastGroup: number }> = [];
  for (const [start, end] of ranges
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0])) {
    const previous = spans[spans.length - 1];
    if (previous && groupOf(start) <= previous.lastGroup) {
      previous.end = Math.max(previous.end, end);
      previous.lastGroup = Math.max(previous.lastGroup, groupOf(end - 1));
    } else spans.push({ start, end, lastGroup: groupOf(end - 1) });
  }
  return spans.map(({ start, end }) => [start, end]);
}

/**
 * Values of `columns` for each [start, end) range of file rows: only the row
 * groups holding a range are fetched and decoded (rowGroupSpans), and only the
 * rows inside the ranges are kept, without a row object for every other row.
 * A range past the end of the file is cut at the end.
 */
export async function readParquetRowRanges(
  fileBuffer: ParquetFile,
  columns: string[],
  ranges: ReadonlyArray<readonly [number, number]>,
): Promise<Record<string, unknown[]>[]> {
  const metadata = await parquetMetadataAsync(fileBuffer);
  const rowCount = Number(metadata.num_rows);
  const bounded = ranges.map(
    ([start, end]) =>
      [Math.max(0, start), Math.min(rowCount, Math.max(start, end))] as const,
  );
  const result = bounded.map(([start, end]) =>
    Object.fromEntries(
      columns.map((column) => [
        column,
        new Array<unknown>(Math.max(0, end - start)),
      ]),
    ),
  );
  const spans = rowGroupSpans(
    metadata.row_groups.map((group) => Number(group.num_rows)),
    bounded,
  );
  await Promise.all(
    spans.map(([spanStart, spanEnd]) =>
      parquetRead({
        file: fileBuffer,
        metadata,
        columns,
        rowStart: spanStart,
        rowEnd: spanEnd,
        onChunk: ({ columnName, columnData, rowStart, rowEnd }) => {
          bounded.forEach(([start, end], index) => {
            const values = result[index][columnName];
            if (!values) return;
            for (
              let row = Math.max(start, rowStart);
              row < Math.min(end, rowEnd);
              row += 1
            ) {
              values[row - start] = columnData[row - rowStart];
            }
          });
        },
      }),
    ),
  );
  return result;
}

// Read specific columns from the Parquet file
export async function readParquetColumn(
  fileBuffer: ParquetFile,
  columns: string[],
  options?: { rowStart?: number; rowEnd?: number },
): Promise<unknown[][]> {
  return new Promise((resolve, reject) => {
    try {
      parquetRead({
        file: fileBuffer,
        columns: columns.length > 0 ? columns : undefined,
        rowStart: options?.rowStart,
        rowEnd: options?.rowEnd,
        onComplete: (data: unknown[][]) => {
          resolve(data);
        },
      });
    } catch (error) {
      reject(error);
    }
  });
}

export async function readParquetAsObjects(
  fileBuffer: ParquetFile,
  columns: string[] = [],
  options?: { rowStart?: number; rowEnd?: number },
): Promise<Record<string, unknown>[]> {
  return parquetReadObjects({
    file: fileBuffer,
    columns: columns.length > 0 ? columns : undefined,
    rowStart: options?.rowStart,
    rowEnd: options?.rowEnd,
  }) as Promise<Record<string, unknown>[]>;
}

// Convert a 2D array to a CSV string
export function arrayToCSV(data: (number | string)[][]): string {
  return data.map((row) => row.join(",")).join("\n");
}

type ColumnInfo = { key: string; value: string[] };

export function getRows(currentFrameData: unknown[], columns: ColumnInfo[]) {
  if (!currentFrameData || currentFrameData.length === 0) {
    return [];
  }

  const rows: Array<Array<{ isNull: true } | unknown>> = [];
  const nRows = Math.max(...columns.map((column) => column.value.length));
  let rowIndex = 0;

  while (rowIndex < nRows) {
    const row: Array<{ isNull: true } | unknown> = [];
    // number of states may NOT match number of actions. In this case, we null-pad the 2D array
    const nullCell = { isNull: true };
    // row consists of [state value, action value]
    let idx = rowIndex;

    for (const column of columns) {
      const nColumn = column.value.length;
      row.push(rowIndex < nColumn ? currentFrameData[idx] : nullCell);
      idx += nColumn; // because currentFrameData = [state0, state1, ..., stateN, action0, action1, ..., actionN]
    }

    rowIndex += 1;
    rows.push(row);
  }

  return rows;
}
