import { isActiveJob, type Job } from "./workbench-api";
import { jobDescription, jobLabel } from "./job-presentation";

export type JobStatusFilter = "all" | "active" | "attention" | "done";

export type JobGroup = {
  /** Stable key for React and for per-group "show more" state. */
  key: string;
  label: string;
  tone: "active" | "attention" | "day";
  jobs: Job[];
  /** Day groups other than today start collapsed. */
  collapsed: boolean;
};

export const JOB_GROUP_PAGE = 20;

/**
 * A failure nobody has marked "확인함" yet. A folded batch needs attention
 * while any of its previews does; running work never does (it is "진행 중").
 */
export function needsAttention(
  job: Pick<Job, "status"> &
    Partial<Pick<Job, "acknowledged_at" | "batch_summary">>,
): boolean {
  if (isActiveJob(job.status)) return false;
  if (job.batch_summary) return job.batch_summary.attention > 0;
  return (
    (job.status === "failed" || job.status === "interrupted") &&
    !job.acknowledged_at
  );
}

export function countJobs(jobs: Job[]): Record<JobStatusFilter, number> {
  return {
    all: jobs.length,
    active: jobs.filter((job) => isActiveJob(job.status)).length,
    attention: jobs.filter(needsAttention).length,
    done: jobs.filter((job) => !isActiveJob(job.status) && !needsAttention(job))
      .length,
  };
}

export function filterJobs(
  jobs: Job[],
  filter: JobStatusFilter,
  query: string,
): Job[] {
  const needle = query.trim().toLowerCase();
  return jobs.filter((job) => {
    if (filter === "active" && !isActiveJob(job.status)) return false;
    if (filter === "attention" && !needsAttention(job)) return false;
    if (filter === "done" && (isActiveJob(job.status) || needsAttention(job)))
      return false;
    if (!needle) return true;
    return `${jobLabel(job)} ${jobDescription(job)} ${job.kind}`
      .toLowerCase()
      .includes(needle);
  });
}

function dayKey(value: string): string {
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function dayLabel(key: string, todayKey: string, yesterdayKey: string): string {
  if (key === todayKey) return "오늘";
  if (key === yesterdayKey) return "어제";
  const [year, month, day] = key.split("-").map(Number);
  const sameYear = Number(todayKey.slice(0, 4)) === year;
  return sameYear ? `${month}월 ${day}일` : `${year}년 ${month}월 ${day}일`;
}

/**
 * Running and queued jobs first, then failed ones that still need a look,
 * then everything else by day (newest day first; the API already orders jobs
 * newest first inside a day).
 */
export function groupJobs(jobs: Job[], now: Date = new Date()): JobGroup[] {
  const active = jobs.filter((job) => isActiveJob(job.status));
  const attention = jobs.filter(needsAttention);
  const rest = jobs.filter(
    (job) => !isActiveJob(job.status) && !needsAttention(job),
  );
  const todayKey = dayKey(now.toISOString());
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const yesterdayKey = dayKey(yesterday.toISOString());

  const groups: JobGroup[] = [];
  if (active.length)
    groups.push({
      key: "active",
      label: "진행 중",
      tone: "active",
      jobs: active,
      collapsed: false,
    });
  if (attention.length)
    groups.push({
      key: "attention",
      label: "확인 필요",
      tone: "attention",
      jobs: attention,
      collapsed: false,
    });
  const byDay = new Map<string, Job[]>();
  for (const job of rest) {
    const key = dayKey(job.created_at);
    const list = byDay.get(key);
    if (list) list.push(job);
    else byDay.set(key, [job]);
  }
  for (const key of [...byDay.keys()].sort().reverse()) {
    groups.push({
      key: `day:${key}`,
      label: dayLabel(key, todayKey, yesterdayKey),
      tone: "day",
      jobs: byDay.get(key) ?? [],
      collapsed: key !== todayKey,
    });
  }
  return groups;
}

/**
 * Rows after "모두 확인함": the listed failures, and every row of a listed
 * batch (lists may show a batch by different rows), no longer need attention.
 */
export function markAcknowledged(jobs: Job[], seen: Job[], at: string): Job[] {
  const ids = new Set(seen.map((job) => job.id));
  const batches = new Set(
    seen.flatMap((job) =>
      job.batch_summary ? [job.batch_summary.batch_id] : [],
    ),
  );
  return jobs.map((job) => {
    if (job.batch_summary)
      return batches.has(job.batch_summary.batch_id)
        ? { ...job, batch_summary: { ...job.batch_summary, attention: 0 } }
        : job;
    return ids.has(job.id) && needsAttention(job)
      ? { ...job, acknowledged_at: at }
      : job;
  });
}

/**
 * The newest page read again no longer reaches the one read before it: a full
 * page of newer jobs came meanwhile (e.g. while the tab was hidden), so the
 * jobs between the two were never read and the cursor for older pages, which
 * starts below the old page, cannot reach them either.
 */
export function newestPageApart(
  previous: readonly Job[],
  latest: readonly Job[],
  pageSize: number,
): boolean {
  if (latest.length < pageSize) return false;
  const ids = new Set(latest.map((job) => job.id));
  return !previous.some((job) => ids.has(job.id));
}

/**
 * Newest page first, then older pages. A job is listed once, and a folded
 * segmentation batch once (by its newest row) even when its representative
 * row changed between polls.
 */
export function mergeJobPages(...pages: Job[][]): Job[] {
  const seen = new Set<string>();
  const merged: Job[] = [];
  for (const job of pages.flat()) {
    const batch = job.batch_summary
      ? `batch:${job.batch_summary.batch_id}`
      : null;
    if (seen.has(job.id) || (batch && seen.has(batch))) continue;
    seen.add(job.id);
    if (batch) seen.add(batch);
    merged.push(job);
  }
  return merged;
}

export type JobScope = "mine" | "everyone";

const STATUS_FILTERS: readonly JobStatusFilter[] = [
  "all",
  "active",
  "attention",
  "done",
];

/** The chip a 작업 기록 address names ("?filter=attention"); 전체 otherwise. */
export function jobsFilterFrom(parameters: URLSearchParams): JobStatusFilter {
  const value = parameters.get("filter");
  return STATUS_FILTERS.find((item) => item === value) ?? "all";
}

/**
 * The scope a 작업 기록 address names. Without "?scope", a job's link
 * ("?q=<id>") and a dataset's link ("?dataset=<id>") look at every user's jobs.
 */
export function jobsScopeFrom(parameters: URLSearchParams): JobScope {
  const value = parameters.get("scope");
  if (value === "mine" || value === "everyone") return value;
  return parameters.get("q")?.trim() || parameters.get("dataset")
    ? "everyone"
    : "mine";
}

/**
 * The 작업 기록 address after a change of chip, search words or scope:
 * a reload and the Back button come back to the same list. Defaults are left
 * out; every other part of the address (?dataset) stays.
 */
export function jobsAddress(
  search: string,
  change: { filter?: JobStatusFilter; q?: string; scope?: JobScope },
): string {
  const parameters = new URLSearchParams(search);
  const scope = change.scope ?? jobsScopeFrom(parameters);
  if (change.filter !== undefined) {
    if (change.filter === "all") parameters.delete("filter");
    else parameters.set("filter", change.filter);
  }
  if (change.q !== undefined) {
    const q = change.q.trim();
    if (q) parameters.set("q", q);
    else parameters.delete("q");
  }
  parameters.delete("scope");
  // Written only where it differs from what the rest of the address implies.
  if (jobsScopeFrom(parameters) !== scope) parameters.set("scope", scope);
  const query = parameters.toString();
  return query ? `/jobs?${query}` : "/jobs";
}

/**
 * What the job list can say: "my jobs" need a chosen user;
 * no count is known before the first answer or after a failed one.
 */
export type JobListState =
  | "profiles_loading"
  | "no_profile"
  | "loading"
  | "failed"
  | "ready";

export function jobListState(input: {
  scope: JobScope;
  profilesLoading: boolean;
  hasProfile: boolean;
  loading: boolean;
  error: string | null;
  listed: number;
}): JobListState {
  if (input.scope === "mine" && !input.hasProfile)
    return input.profilesLoading ? "profiles_loading" : "no_profile";
  if (input.loading) return "loading";
  if (input.error && input.listed === 0) return "failed";
  return "ready";
}
