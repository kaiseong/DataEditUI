"use client";

import Link from "next/link";
import { useState } from "react";
import JobRow from "./job-row";
import { useProfile } from "./profile-context";
import { datasetJobsPath } from "@/lib/dataset-navigation";
import { QUIET_JOB_KINDS } from "@/lib/job-notifications";
import { usePolling } from "@/lib/use-polling";
import { isActiveJob, listJobs, type Job } from "@/lib/workbench-api";

/** Jobs shown on the overview; every job is on the jobs page. */
const RECENT_JOBS = 5;
/** While one of them runs, the list is read again this often. */
const ACTIVE_POLL_MS = 5_000;
/**
 * Editor samples and calibrations are shown where they were started and come
 * by the dozen; previews are left out by the server unless they belong to a
 * segmentation batch, which stays as one row.
 */
const OVERVIEW_EXCLUDED_KINDS = [...QUIET_JOB_KINDS].filter(
  (kind) => kind !== "segmentation.preview",
);

/**
 * The latest jobs of the whole team that took this dataset as input:
 * curation, merges, checks, segmentation batches and exports, deliveries.
 * The jobs that made it (a merge, a curation, an HF import) name it only in
 * their result, which the filter does not read. Read-only apart from what a
 * job row already offers (cancel, 확인함).
 */
export function DatasetRecentJobs({
  datasetId,
}: {
  readonly datasetId: string;
}) {
  const { profiles, currentProfile } = useProfile();
  const [loaded, setLoaded] = useState<{
    datasetId: string;
    jobs: Job[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const jobs = loaded?.datasetId === datasetId ? loaded.jobs : null;

  // Read again only while one of them runs, and not while the tab is hidden
  // (showing it again reads at once); a failed read waits for 다시
  // 불러오기.
  usePolling(async (signal) => {
    setError(null);
    try {
      const items = await listJobs(undefined, signal, {
        datasetId,
        limit: RECENT_JOBS,
        detail: "summary",
        foldBatches: true,
        excludeKinds: OVERVIEW_EXCLUDED_KINDS,
        excludeSinglePreviews: true,
      });
      if (signal.aborted) return null;
      setLoaded({ datasetId, jobs: items });
      return items.some((job) => isActiveJob(job.status))
        ? ACTIVE_POLL_MS
        : null;
    } catch (requestError) {
      if (signal.aborted) return null;
      setError(
        requestError instanceof Error
          ? requestError.message
          : "작업 기록을 불러오지 못했습니다.",
      );
      return null;
    }
  }, `${datasetId}:${attempt}`);

  function replaceJob(updated: Job) {
    setLoaded((current) =>
      current
        ? {
            ...current,
            jobs: current.jobs.map((job) =>
              job.id === updated.id ? updated : job,
            ),
          }
        : current,
    );
  }

  return (
    <section
      className="dataset-recent-jobs"
      aria-label="이 데이터셋의 최근 작업"
    >
      <header>
        <h2>이 데이터셋의 최근 작업</h2>
        <Link href={datasetJobsPath(datasetId)}>
          이 데이터셋의 작업 모두 보기
        </Link>
      </header>
      {error ? (
        <p role="alert">
          {error}{" "}
          <button
            type="button"
            className="workbench-button"
            onClick={() => setAttempt((value) => value + 1)}
          >
            다시 불러오기
          </button>
        </p>
      ) : !jobs ? (
        <p role="status">작업 기록을 불러오는 중…</p>
      ) : jobs.length === 0 ? (
        <p>이 데이터셋으로 실행한 작업이 아직 없습니다.</p>
      ) : (
        <div className="dataset-recent-jobs__list">
          {jobs.map((job) => (
            <JobRow
              key={job.id}
              job={job}
              profile={profiles.find((item) => item.id === job.profile_id)}
              currentProfileId={currentProfile?.id}
              onJobUpdate={replaceJob}
              expanded={expanded.has(job.id)}
              onExpandedChange={(open) =>
                setExpanded((current) => {
                  const next = new Set(current);
                  if (open) next.add(job.id);
                  else next.delete(job.id);
                  return next;
                })
              }
            />
          ))}
        </div>
      )}
    </section>
  );
}
