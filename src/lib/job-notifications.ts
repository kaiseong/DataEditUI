import { needsAttention } from "./job-groups";
import { jobResultNote } from "./job-presentation";
import { isActiveJob, type Job } from "./workbench-api";

/**
 * Results shown where they were started (segmentation editor, robot-body bar,
 * batch review list): no corner notice, no dataset list reload, and their
 * failures stay out of the rail's "실패 N".
 */
export const QUIET_JOB_KINDS: ReadonlySet<string> = new Set([
  "segmentation.sample",
  "segmentation.preview",
  "robot_body.calibrate",
]);

/** Single-frame samples come by the dozen per editing session: never "recent". */
export const RECENT_EXCLUDED_KINDS: readonly string[] = ["segmentation.sample"];

/** The rail counts failures of the last days only; older ones stay in 작업 기록. */
export const ATTENTION_DAYS = 7;

/** Start of the rail's failure window (ISO 8601). */
export function attentionSince(now: number = Date.now()): string {
  return new Date(now - ATTENTION_DAYS * 86_400_000).toISOString();
}

export type JobNotice = {
  job: Job;
  tone: "succeeded" | "failed";
};

/** Active jobs of this profile whose end deserves a notice. */
export function watchedJobIds(
  jobs: Job[],
  profileId: string | undefined,
): Set<string> {
  if (!profileId) return new Set();
  return new Set(
    jobs
      .filter(
        (job) =>
          job.profile_id === profileId &&
          isActiveJob(job.status) &&
          !job.batch_summary &&
          !QUIET_JOB_KINDS.has(job.kind),
      )
      .map((job) => job.id),
  );
}

/**
 * Ended jobs among the newest rows, previews and samples left out. One that is
 * new since the last poll ended in between: the dataset lists reload for it
 * even when no poll saw it running (a reused Hugging Face revision or a short
 * 새로 확인 takes a second or two, and another browser polls every 5 s).
 */
export function endedJobIds(jobs: Job[]): Set<string> {
  return new Set(
    jobs
      .filter(
        (job) => !isActiveJob(job.status) && !QUIET_JOB_KINDS.has(job.kind),
      )
      .map((job) => job.id),
  );
}

/** A finished job's notice; a cancelled one was the user's own doing. */
export function jobNotice(job: Job): JobNotice | null {
  if (job.status === "succeeded") return { job, tone: "succeeded" };
  if (job.status === "failed" || job.status === "interrupted")
    return { job, tone: "failed" };
  return null;
}

const endedAt = (job: Job) => job.finished_at ?? job.created_at;

/**
 * Finished jobs for the dock: this profile's first, then the team's, each by
 * latest finish, so a long job of mine that ended just now leads. `mine` is a
 * page of this profile's own jobs, `team` the newest jobs of everyone.
 */
export function recentJobs(
  mine: Job[],
  team: Job[],
  profileId: string | undefined,
  limit: number,
): Job[] {
  const finished = (jobs: Job[]) =>
    jobs
      .filter((job) => !isActiveJob(job.status))
      .sort((a, b) => endedAt(b).localeCompare(endedAt(a)));
  const own = profileId
    ? finished(mine.filter((job) => job.profile_id === profileId))
    : [];
  const others = finished(team.filter((job) => job.profile_id !== profileId));
  return [...own.slice(0, limit), ...others.slice(0, limit)];
}

/**
 * Unacknowledged failures; a folded batch counts each failed preview, and
 * only once it has ended (it can be marked "확인함" from then on).
 */
export function attentionCount(jobs: Job[]): number {
  return jobs.reduce(
    (total, job) =>
      total + (needsAttention(job) ? (job.batch_summary?.attention ?? 1) : 0),
    0,
  );
}

const TITLE_BADGE = /^\((?:완료|실패) \d+\) /;

/**
 * A page's new tab name with the badge the job dock put in front of
 * the old one: whichever of the two writes last, the title shows both.
 */
export function keepTitleBadge(current: string, base: string): string {
  return `${TITLE_BADGE.exec(current)?.[0] ?? ""}${base}`;
}

/** "(실패 1) DatasetUI" while notices are open; the plain title otherwise. */
export function titleWithBadge(title: string, notices: JobNotice[]): string {
  const base = title.replace(TITLE_BADGE, "");
  const failed = notices.filter((notice) => notice.tone === "failed").length;
  if (failed) return `(실패 ${failed}) ${base}`;
  return notices.length ? `(완료 ${notices.length}) ${base}` : base;
}

/** How long a finished job's notice stays while nobody is on it. */
export const NOTICE_CLOSE_MS = 8000;

/**
 * A notice that leaves something to do: a failure, or a finished job whose
 * result carries a next step (an import not registered in the NAS list, a
 * part that failed, a dataset not yet openable).
 */
export function noticeNeedsAction(notice: JobNotice): boolean {
  if (notice.tone === "failed") return true;
  return (
    Boolean(notice.job.result?.partial_failure) ||
    jobResultNote(notice.job) !== null
  );
}

/**
 * The notices that close by themselves after NOTICE_CLOSE_MS: finished jobs
 * with nothing left to do. A failure or a result with a next step stays until
 * it is closed; all stay in the dock and 작업 기록.
 */
export function selfClosingNoticeIds(notices: JobNotice[]): string[] {
  return notices
    .filter((notice) => !noticeNeedsAction(notice))
    .map((notice) => notice.job.id);
}

/** Notices kept at most, shown or waiting for a place on screen. */
export const KEPT_NOTICES = 20;

/**
 * The notices on screen, at most `max`, newest first as they came: those that
 * leave something to do are kept first and plain successes give way first.
 * `hidden` counts the rest (they show when one on screen closes, and stay in
 * 작업 기록).
 */
export function noticesOnScreen(
  notices: readonly JobNotice[],
  max: number,
): { shown: JobNotice[]; hidden: number } {
  const keep = new Set(
    [...notices]
      .sort(
        (a, b) => Number(noticeNeedsAction(b)) - Number(noticeNeedsAction(a)),
      )
      .slice(0, max),
  );
  return {
    shown: notices.filter((notice) => keep.has(notice)),
    hidden: Math.max(0, notices.length - max),
  };
}

/**
 * The dock panel's jobs with this profile's own first, each part in
 * the order it came; without a profile, as it came.
 */
export function myJobsFirst<T extends { profile_id: string }>(
  jobs: readonly T[],
  profileId: string | undefined,
): T[] {
  if (!profileId) return [...jobs];
  return [
    ...jobs.filter((job) => job.profile_id === profileId),
    ...jobs.filter((job) => job.profile_id !== profileId),
  ];
}
