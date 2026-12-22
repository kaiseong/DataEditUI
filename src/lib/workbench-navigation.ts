import { datasetOverviewPath, datasetWorkflowHref } from "./dataset-navigation";

/** One place for the workbench rail: what a link is, where it goes, when it is active. */
export type RailNavKey =
  | "overview"
  | "curate"
  | "augment"
  | "validate"
  | "deliver"
  | "library"
  | "merge"
  | "jobs"
  | "profiles";

export type RailNavItem = {
  readonly key: RailNavKey;
  readonly label: string;
  /** Step number 1–5 of a dataset item; shared pages have none. */
  readonly step?: number;
  /** Resolved href; dataset-scoped items need a dataset id, otherwise they are disabled. */
  readonly href: string | null;
  readonly active: boolean;
};

const DATASET_ITEMS: ReadonlyArray<{
  key: RailNavKey;
  label: string;
  href: (datasetId: string) => string;
}> = [
  { key: "overview", label: "개요", href: datasetOverviewPath },
  {
    key: "curate",
    label: "선별·가공",
    href: (id) => `${datasetOverviewPath(id)}/curate`,
  },
  {
    key: "augment",
    label: "영역 분할",
    href: (id) => datasetWorkflowHref("/augment", id),
  },
  {
    key: "validate",
    label: "검증",
    href: (id) => datasetWorkflowHref("/validate", id),
  },
  {
    key: "deliver",
    label: "전달",
    href: (id) => datasetWorkflowHref("/deliver", id),
  },
];

const GLOBAL_ITEMS: ReadonlyArray<{
  key: RailNavKey;
  label: string;
  href: string;
}> = [
  { key: "library", label: "라이브러리", href: "/library" },
  { key: "merge", label: "합치기", href: "/merge" },
  { key: "jobs", label: "작업 기록", href: "/jobs" },
  { key: "profiles", label: "사용자", href: "/profiles" },
];

/** Which rail item the current route belongs to (null for routes outside the rail, e.g. /viewer). */
export function activeNavKey(pathname: string): RailNavKey | null {
  // The library is also served at "/" (Caddy rewrites it, the address stays
  // "/").
  if (pathname === "/") return "library";
  if (/^\/datasets\/[^/]+\/curate(?:\/|$)/.test(pathname)) return "curate";
  if (/^\/datasets\/[^/]+(?:\/|$)/.test(pathname)) return "overview";
  const [, first = ""] = pathname.split("/");
  switch (first) {
    case "augment":
    case "validate":
    case "deliver":
    case "library":
    case "merge":
    case "jobs":
    case "profiles":
      return first;
    default:
      return null;
  }
}

/** Pages whose content is about one dataset; choosing another dataset keeps the page. */
export function isDatasetScopedPath(pathname: string): boolean {
  const key = activeNavKey(pathname);
  return (
    key === "overview" ||
    key === "curate" ||
    key === "augment" ||
    key === "validate" ||
    key === "deliver"
  );
}

export function railNavigation(
  pathname: string,
  datasetId: string,
): { dataset: RailNavItem[]; global: RailNavItem[] } {
  const active = activeNavKey(pathname);
  return {
    dataset: DATASET_ITEMS.map((item, index) => ({
      key: item.key,
      label: item.label,
      step: index + 1,
      href: datasetId ? item.href(datasetId) : null,
      active: active === item.key,
    })),
    global: GLOBAL_ITEMS.map((item) => ({
      key: item.key,
      label: item.label,
      href: item.href,
      active: active === item.key,
    })),
  };
}

/**
 * What the page band says for a route: the step number and the rail label of
 * a dataset step, the rail label of a shared page, nothing for other routes
 * (their page names itself). Rail and band always agree.
 */
export function bandHeading(pathname: string): {
  step: number | null;
  title: string | null;
} {
  const key = activeNavKey(pathname);
  const index = DATASET_ITEMS.findIndex((item) => item.key === key);
  if (index >= 0) return { step: index + 1, title: DATASET_ITEMS[index].label };
  const shared = GLOBAL_ITEMS.find((item) => item.key === key);
  return { step: null, title: shared?.label ?? null };
}

/**
 * Short line under the dataset selector: version · episodes. The metadata
 * fingerprint is not shown here; it is named and explained on the overview.
 */
export function datasetMetaLine(dataset: {
  codebase_version?: string | null;
  total_episodes?: number | null;
}): string {
  const parts = [
    dataset.codebase_version ?? null,
    dataset.total_episodes != null ? `${dataset.total_episodes} EP` : null,
  ].filter((part): part is string => Boolean(part));
  return parts.join(" · ");
}

/**
 * The band's second line on 검증 and 전달: the dataset's line once it
 * is read; while the chosen dataset loads or cannot be read, that, not a
 * request to choose one.
 */
export function bandDatasetLine(
  dataset: Parameters<typeof datasetMetaLine>[0] | null,
  state: { datasetId: string; loading: boolean; error: string | null },
): string {
  if (dataset) return datasetMetaLine(dataset);
  if (state.datasetId && state.error) return "데이터셋을 확인할 수 없습니다";
  if (state.datasetId) return "데이터셋 정보를 불러오는 중…";
  return "데이터셋을 선택하세요";
}

/** The browser tab's name: page · dataset · DatasetUI. */
export function documentTitle(
  page: string | null | undefined,
  datasetName?: string | null,
): string {
  return [page, datasetName, "DatasetUI"].filter(Boolean).join(" · ");
}

/** First address parts of the workbench's own pages: never a Hugging Face org. */
const WORKBENCH_SEGMENTS = new Set([
  "library",
  "datasets",
  "viewer",
  "augment",
  "merge",
  "validate",
  "deliver",
  "jobs",
  "profiles",
  "api",
]);

/**
 * An address like /jobs/abc reaches the episode viewer's /{org}/{dataset}
 * route: when its first part is a workbench page, it is an unknown
 * address, not a Hugging Face dataset.
 */
export function isWorkbenchSegment(segment: string): boolean {
  return WORKBENCH_SEGMENTS.has(decodeURIComponent(segment).toLowerCase());
}
