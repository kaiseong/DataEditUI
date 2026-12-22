import type { DatasetReadiness } from "./workbench-api";

export type AreaFilter = "all" | "raw" | "derived";
/** "missing": datasets whose folder the last 새로 확인 did not find. */
export type ReadinessFilter = "all" | DatasetReadiness | "missing";

/**
 * What the library shows: source tab, search, filters and page (0-based).
 * Kept in the address so opening a dataset and coming back, or a reload,
 * keeps it. The sort stays a per-browser preference.
 */
export type LibraryLocation = {
  source: "nas" | "hf";
  query: string;
  area: AreaFilter;
  readiness: ReadinessFilter;
  page: number;
};

const AREAS: readonly AreaFilter[] = ["all", "raw", "derived"];
const READINESS: readonly ReadinessFilter[] = [
  "all",
  "ready",
  "incomplete",
  "unsupported",
  "invalid",
  "missing",
];
/** The search box takes at most this many characters. */
const QUERY_LIMIT = 160;

function pick<T extends string>(values: readonly T[], value: string | null) {
  return values.find((item) => item === value) ?? null;
}

/**
 * The library place written in an address query. A job's "경로 찾기" link
 * (`output`) searches that output among 작업본 until `q` replaces it;
 * anything malformed falls back to the default.
 */
export function readLibraryLocation(
  search: string | URLSearchParams,
): LibraryLocation {
  const query =
    typeof search === "string" ? new URLSearchParams(search) : search;
  const output = query.get("output") ?? "";
  const page = Number(query.get("page"));
  return {
    source: query.get("source") === "hf" ? "hf" : "nas",
    query: (query.get("q") ?? output).slice(0, QUERY_LIMIT),
    area: pick(AREAS, query.get("area")) ?? (output ? "derived" : "all"),
    readiness: pick(READINESS, query.get("status")) ?? "all",
    page: Number.isInteger(page) && page > 1 ? page - 1 : 0,
  };
}

/**
 * `path` with the library place written in; defaults are left out and other
 * parameters stay. `output` stays while its search is shown and goes once
 * the search changes.
 */
export function withLibraryLocation(
  path: string,
  location: LibraryLocation,
): string {
  const [pathname, search = ""] = path.split("?");
  const query = new URLSearchParams(search);
  let output = query.get("output") ?? "";
  if (output && location.query !== output) {
    query.delete("output");
    output = "";
  }
  const values: Array<[string, string | null]> = [
    ["source", location.source === "hf" ? "hf" : null],
    ["q", location.query === output ? null : location.query],
    [
      "area",
      location.area === (output ? "derived" : "all") ? null : location.area,
    ],
    ["status", location.readiness === "all" ? null : location.readiness],
    ["page", location.page > 0 ? String(location.page + 1) : null],
  ];
  for (const [key, value] of values) {
    if (value) query.set(key, value);
    else query.delete(key);
  }
  const text = query.toString();
  return text ? `${pathname}?${text}` : pathname;
}
