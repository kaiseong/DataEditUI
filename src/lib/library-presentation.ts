import { formatDuration, wholeJobEstimate } from "./job-presentation";
import type {
  DatasetFileProblem,
  DatasetReadiness,
  DatasetSummary,
  DatasetUsage,
  DatasetWorkCounts,
  Job,
} from "./workbench-api";

const AREA_NAMES: Record<string, string> = { raw: "원본", derived: "작업본" };

/** Status names, the same in the library filter and the row badges. */
export const READINESS_LABELS: Record<DatasetReadiness, string> = {
  ready: "열람 가능",
  incomplete: "파일 확인 필요",
  unsupported: "지원하지 않는 버전",
  invalid: "정보를 읽을 수 없음",
};
/** A dataset whose folder the last scan did not find. */
export const MISSING_LABEL = "사라짐";

/**
 * The scanner's English `scan_error` (stored as is: an unreadable dataset's
 * fingerprint is made from it) as a Korean cause and next step.
 */
const SCAN_ERRORS: ReadonlyArray<readonly [prefix: string, text: string]> = [
  [
    "Invalid meta/info.json",
    "meta/info.json을 JSON으로 읽을 수 없습니다(형식 오류, UTF-8이 아님, 또는 최상위가 객체가 아님). 파일을 고친 뒤 라이브러리에서 새로 확인하세요.",
  ],
  [
    "Unable to read meta/info.json safely",
    "meta/info.json을 읽지 못했습니다. 파일이나 meta 폴더가 없거나, 링크·일반 파일이 아닌 항목이거나, 2 MiB를 넘거나, 읽기 권한이 없습니다. 확인한 뒤 라이브러리에서 새로 확인하세요.",
  ],
  [
    "Unsupported or missing codebase_version",
    "meta/info.json에 codebase_version이 없거나 지원하지 않는 버전입니다. v2.0, v2.1, v3.0만 열 수 있으니 변환한 뒤 라이브러리에서 새로 확인하세요.",
  ],
  [
    "meta/info.json is missing the features object",
    "meta/info.json에 features 항목이 없습니다. LeRobot 형식의 info.json인지 확인한 뒤 라이브러리에서 새로 확인하세요.",
  ],
  [
    // Also written when data is a link or a file, not a folder.
    "Dataset data directory is missing",
    "data 폴더가 없거나, 폴더가 아닌 링크·파일입니다. 복사가 끝났는지, data가 실제 폴더인지 확인한 뒤 라이브러리에서 새로 확인하세요.",
  ],
  [
    "Dataset contains a symlink, an unsafe file or an unreadable folder",
    "폴더 안에 심볼릭 링크, 일반 파일이 아닌 항목, 또는 읽을 수 없는 폴더가 있습니다. 링크를 실제 파일로 바꾸거나 권한을 고친 뒤 라이브러리에서 새로 확인하세요.",
  ],
];

/**
 * The scanner's "Dataset has truncated files: 4 (a.mp4, b.mp4, c.mp4, ...)":
 * the count and the first files whose end is missing.
 */
const TRUNCATED_FILES = /^Dataset has truncated files: (\d+) \((.*)\)$/;

export function scanErrorText(scanError: string): string {
  const truncated = TRUNCATED_FILES.exec(scanError);
  if (truncated) {
    const [, count, listed] = truncated;
    const names = listed.endsWith(", ...")
      ? `${listed.slice(0, -", ...".length)} 등`
      : listed;
    return `끝이 잘린 파일 ${Number(count).toLocaleString("ko-KR")}개: ${names}. 복사·업로드나 기록이 아직 끝나지 않았거나 중간에 멈췄을 수 있습니다. 끝난 뒤 라이브러리에서 새로 확인하고, 그래도 남으면 원본에서 다시 복사하세요.`;
  }
  return (
    SCAN_ERRORS.find(([prefix]) => scanError.startsWith(prefix))?.[1] ??
    "새로 확인 중 문제가 기록되었습니다. 아래 원문을 확인하고 고친 뒤 라이브러리에서 새로 확인하세요."
  );
}

/**
 * "1.4 GiB": 1024-based like the NAS share in a file manager, so the units
 * are the binary ones (KiB, MiB, GiB); "—" until a scan records it.
 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes))
    return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${value.toLocaleString("ko-KR", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })} ${units[unit]}`;
}

/** The day a dataset was first registered ("2026. 11. 14."). */
export function formatRegisteredDate(value: string | null | undefined): string {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("ko-KR", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** Names that more than one listed row shows. */
export function duplicateNames(
  datasets: Pick<DatasetSummary, "name">[],
): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { name } of datasets) {
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }
  return duplicates;
}

/**
 * A short hint that tells rows with the same name apart: the Hugging Face
 * revision ("revisions/1a2b3c4") or the last two folders of the path.
 */
export function datasetPathHint(
  dataset: Pick<DatasetSummary, "relative_path">,
): string {
  const parts = dataset.relative_path.split("/").filter(Boolean);
  if (parts.length >= 2 && parts[parts.length - 2] === "revisions") {
    return `revisions/${parts[parts.length - 1].slice(0, 7)}`;
  }
  return parts.slice(-2).join("/");
}

/** "Flag 2 · 주석 1 · Recipe 1", or "" when there is nothing. */
export function workCountsText(counts: DatasetWorkCounts): string {
  return (
    [
      ["Flag", counts.flags],
      ["주석", counts.annotations],
      ["Recipe", counts.recipes],
    ] as const
  )
    .filter(([, count]) => count > 0)
    .map(([label, count]) => `${label} ${count.toLocaleString("ko-KR")}`)
    .join(" · ");
}

type SegmentationUsage = DatasetUsage["segmentation"][number];

function hasSegmentationWork(entry: SegmentationUsage): boolean {
  return (
    entry.workspaces > 0 || entry.batches > 0 || (entry.templates ?? 0) > 0
  );
}

/**
 * One line per profile whose segmentation work uses the dataset, in the
 * segmentation screen's words: an episode camera's saved objects are
 * "저장된 객체", batches "작업 묶음".
 */
export function segmentationUsageLines(usage: DatasetUsage): string[] {
  return usage.segmentation.filter(hasSegmentationWork).map((entry) => {
    const parts = [
      entry.workspaces > 0
        ? `저장된 객체가 있는 영상 ${entry.workspaces}개`
        : "",
      entry.batches > 0 ? `작업 묶음 ${entry.batches}개` : "",
      (entry.templates ?? 0) > 0 ? `템플릿 ${entry.templates}개` : "",
    ].filter(Boolean);
    return `${entry.profile_name ?? "알 수 없는 프로필"} 프로필의 분할 작업: ${parts.join(" · ")}`;
  });
}

/**
 * Names of the other users (not `currentProfileId`) whose segmentation work
 * uses the datasets: moving them to the trash or deleting them asks for one
 * more confirmation. Nothing while the counts are read or unreadable.
 */
export function otherSegmentationOwners(
  usage: DatasetUsage[] | "failed" | null | undefined,
  currentProfileId: string | undefined,
): string[] {
  if (!Array.isArray(usage)) return [];
  const names = new Set<string>();
  for (const item of usage)
    for (const entry of item.segmentation)
      if (entry.profile_id !== currentProfileId && hasSegmentationWork(entry))
        names.add(entry.profile_name ?? "알 수 없는 사용자");
  return [...names];
}

/** A size no scan has recorded yet, in the trash confirmations. */
const UNKNOWN_SIZE_TEXT = "크기 미확인(새로 확인 후 표시)";

/** "크기 3.0 GiB" for one dataset about to move. */
export function datasetSizeText(bytes: number | null | undefined): string {
  return typeof bytes === "number"
    ? `크기 ${formatBytes(bytes)}`
    : UNKNOWN_SIZE_TEXT;
}

/** "합계 3.0 GiB" for datasets about to move, noting any not yet measured. */
export function totalSizeText(
  datasets: Pick<DatasetSummary, "total_bytes">[],
): string {
  const known = datasets.filter((item) => typeof item.total_bytes === "number");
  const total = known.reduce((sum, item) => sum + (item.total_bytes ?? 0), 0);
  const unknown = datasets.length - known.length;
  if (!known.length) return UNKNOWN_SIZE_TEXT;
  return unknown
    ? `합계 ${formatBytes(total)} 이상(크기 미확인 ${unknown}개 제외)`
    : `합계 ${formatBytes(total)}`;
}

type ScanJob = Pick<Job, "status" | "progress" | "started_at">;

function elapsedSeconds(job: ScanJob, now: number): number | null {
  const started = job.started_at ? Date.parse(job.started_at) : NaN;
  return Number.isFinite(started)
    ? Math.max(0, Math.floor((now - started) / 1000))
    : null;
}

/**
 * The running scan's estimated share and remaining time: the server counts
 * the datasets found so far against the ones registered when it started
 * (what the last 새로 확인 found). Null while queued, and on a first scan.
 */
export function scanEstimate(
  job: ScanJob,
  now: number = Date.now(),
): { percent: number; remainingSeconds: number | null } | null {
  if (job.status !== "running") return null;
  return wholeJobEstimate(job.progress?.overall, elapsedSeconds(job, now));
}

/** Library line while 새로 확인 runs: what the scan reports, area in Korean. */
export function scanProgressText(
  job: ScanJob,
  now: number = Date.now(),
): string {
  if (job.status === "queued") return "새로 확인이 작업자를 기다리고 있습니다…";
  const item = job.progress?.current_item?.replace(
    /^(raw|derived)\b/,
    (area) => AREA_NAMES[area] ?? area,
  );
  const elapsed = elapsedSeconds(job, now);
  const estimate = scanEstimate(job, now);
  return [
    "공유 저장소를 확인하고 있습니다",
    item,
    estimate ? `약 ${estimate.percent}%` : "",
    estimate && estimate.remainingSeconds !== null
      ? `남은 예상 약 ${formatDuration(estimate.remainingSeconds)}`
      : "",
    elapsed === null ? "" : `경과 ${formatDuration(elapsed)}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

type AreaSummary = {
  discovered?: number;
  added?: number;
  missing?: number;
  stale?: number;
};

/** "확인이 끝났습니다 · 원본 12개 · 작업본 30개 · 새로 2개 · 사라짐 1개". */
export function scanResultText(result: Job["result"]): string {
  const areas = (result?.storage_areas ?? {}) as Record<string, AreaSummary>;
  const parts = ["공유 저장소 확인이 끝났습니다"];
  let added = 0;
  let missing = 0;
  for (const [area, summary] of Object.entries(areas)) {
    const name = AREA_NAMES[area] ?? area;
    if (summary.stale) {
      parts.push(`${name}은 더 최근 확인 결과로 대신함`);
      continue;
    }
    parts.push(
      `${name} ${(summary.discovered ?? 0).toLocaleString("ko-KR")}개`,
    );
    added += summary.added ?? 0;
    missing += summary.missing ?? 0;
  }
  if (added) parts.push(`새로 ${added.toLocaleString("ko-KR")}개`);
  if (missing) parts.push(`사라짐 ${missing.toLocaleString("ko-KR")}개`);
  return parts.join(" · ");
}

/** Rename warning when other datasets already show the name (saving is still allowed). */
export function duplicateNameWarning(
  name: string,
  others: Pick<DatasetSummary, "storage_area" | "relative_path">[],
): string {
  const places = others
    .slice(0, 3)
    .map((item) => `${AREA_NAMES[item.storage_area]} ${item.relative_path}`)
    .join(", ");
  const more = others.length > 3 ? ` 외 ${others.length - 3}개` : "";
  return `'${name}' 이름을 이미 쓰는 데이터셋이 ${others.length}개 있습니다(${places}${more}). 그래도 이 이름으로 저장하려면 저장을 한 번 더 누르세요.`;
}

/** "영상(observation.images.top) 파일 2개 · info.json 기준 3개" */
function fileProblemText(problem: DatasetFileProblem): string {
  const count = (value: number) => `${value.toLocaleString("ko-KR")}개`;
  const expected = `${count(problem.expected)}${problem.exact ? "" : " 이상"}`;
  if (problem.what === "episodes")
    return `에피소드 목록(meta/episodes) ${count(problem.files)} · info.json 기준 ${expected}`;
  const what =
    problem.what === "data" ? "데이터(parquet)" : `영상(${problem.key ?? ""})`;
  const basis = problem.basis === "episodes" ? "meta/episodes" : "info.json";
  const cut = problem.cut
    ? ` · 그중 끝부분이 잘린 파일 ${count(problem.cut)}`
    : "";
  return `${what} 파일 ${count(problem.files)} · ${basis} 기준 ${expected}${cut}`;
}

/**
 * The file count warning of a scanned dataset: a short count or a
 * data file cut short usually means a copy or a recording still running,
 * or files that went missing. Null when the last scan found every file the
 * metadata expects, or did not count them yet.
 */
export function fileCheckWarning(
  dataset: Pick<DatasetSummary, "file_check">,
): { badge: string; lines: string[]; advice: string } | null {
  const problems = dataset.file_check?.problems ?? [];
  if (!problems.length) return null;
  const cut = problems.some((problem) => (problem.cut ?? 0) > 0);
  const short = problems.some((problem) => problem.files < problem.expected);
  return {
    badge: cut ? "잘린 파일 확인 필요" : "파일 수 확인 필요",
    lines: problems.map(fileProblemText),
    advice: cut
      ? "끝부분(footer)이 없는 parquet 파일이 있습니다. 기록이나 복사가 아직 끝나지 않았거나 중간에 멈췄을 수 있습니다. 끝난 뒤 새로 확인하고, 그래도 남으면 원본에서 다시 복사하세요."
      : short
        ? "복사가 아직 끝나지 않았거나 파일이 빠졌을 수 있습니다. 복사가 끝난 뒤 새로 확인하고, 그래도 남으면 검증을 실행하세요."
        : "info.json보다 파일이나 에피소드 목록이 많습니다. 남은 임시 파일이 있는지 확인하고 검증을 실행하세요.",
  };
}

/** How many last characters of a long name always stay in view. */
export const NAME_TAIL_CHARS = 14;

/**
 * A long dataset name as [head, tail] for a cut in the middle: the head may
 * end in "…" on screen, the tail (its last characters, where names of one
 * series differ) always shows. A short name is all head.
 */
export function middleCutParts(
  name: string,
  tailChars = NAME_TAIL_CHARS,
): [string, string] {
  const characters = Array.from(name);
  if (characters.length <= tailChars * 2) return [name, ""];
  return [
    characters.slice(0, -tailChars).join(""),
    characters.slice(-tailChars).join(""),
  ];
}
