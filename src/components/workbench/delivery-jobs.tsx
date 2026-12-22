"use client";

import Link from "next/link";
import { useState } from "react";
import { JobProgress } from "./job-progress";
import { DELIVERY_JOB_KINDS, deliveryJobs } from "@/lib/delivery-jobs";
import { jobLabel } from "@/lib/job-presentation";
import { isActiveJob, listJobs, type Job } from "@/lib/workbench-api";
import { POLL_ERROR_RETRY_MS, pollDelay, usePolling } from "@/lib/use-polling";

const ACTIVE_POLL_MS = 2000;
const IDLE_POLL_MS = 10_000;
const STATUS: Record<string, string> = {
  succeeded: "완료",
  failed: "실패",
  cancelled: "취소됨",
  interrupted: "중단됨",
};

/**
 * This dataset's deliveries and the full checks they wait for, from every
 * user: queued and running ones open with their progress, the last
 * five finished ones folded. Reads the job records only.
 */
export function DeliveryJobs({
  datasetId,
  currentProfileId,
  refreshKey,
}: {
  readonly datasetId: string;
  readonly currentProfileId?: string;
  /** Changes after a request is accepted: load again at once. */
  readonly refreshKey: number;
}) {
  const [loaded, setLoaded] = useState<{
    datasetId: string;
    jobs: Job[];
  } | null>(null);
  const [failed, setFailed] = useState(false);
  usePolling(
    async (signal) => {
      try {
        const jobs = await listJobs(undefined, signal, {
          datasetId,
          kinds: DELIVERY_JOB_KINDS,
          limit: 30,
          detail: "summary",
        });
        if (signal.aborted) return null;
        setLoaded({ datasetId, jobs });
        setFailed(false);
        return pollDelay(
          jobs.some((job) => isActiveJob(job.status)),
          ACTIVE_POLL_MS,
          IDLE_POLL_MS,
        );
      } catch {
        if (signal.aborted) return null;
        setFailed(true);
        return POLL_ERROR_RETRY_MS;
      }
    },
    `${datasetId}:${refreshKey}`,
    Boolean(datasetId),
  );
  const current = loaded?.datasetId === datasetId ? loaded.jobs : null;
  const { active, finished } = deliveryJobs(current ?? [], datasetId);
  function update(updated: Job) {
    setLoaded(
      (value) =>
        value && {
          ...value,
          jobs: value.jobs.map((job) =>
            job.id === updated.id ? updated : job,
          ),
        },
    );
  }
  return (
    <section className="merge-job-list" aria-label="이 데이터셋의 전달 기록">
      <div className="merge-card__title">
        <h2>이 데이터셋의 전달 기록</h2>
        <span>
          모든 사용자의 전달과 전달 전 전체 검사 ·{" "}
          <Link href="/jobs" className="underline">
            작업 기록에서 모두 보기
          </Link>
        </span>
      </div>
      {failed && (
        <p role="alert">
          {current
            ? "작업 상태 연결이 지연되고 있습니다. 마지막 확인 상태를 유지하며 다시 시도합니다."
            : "전달 기록을 불러오지 못했습니다. 자동으로 다시 시도합니다."}
        </p>
      )}
      {!failed && !current && <p role="status">전달 기록을 불러오는 중…</p>}
      {current && active.length === 0 && finished.length === 0 && (
        <p>이 데이터셋을 전달한 기록이 없습니다.</p>
      )}
      {active.map((job) => (
        <div key={job.id} className="merge-job-active">
          <JobProgress
            job={job}
            stale={failed}
            currentProfileId={currentProfileId}
            onJobUpdate={update}
          />
        </div>
      ))}
      {finished.map((job) => (
        <details key={job.id} className="merge-job-folded">
          <summary>
            <strong>{jobLabel(job)}</strong>
            <span data-status={job.status}>
              {STATUS[job.status] ?? job.status}
            </span>
            <time dateTime={job.created_at}>
              {new Date(job.created_at).toLocaleString("ko-KR", {
                dateStyle: "medium",
                timeStyle: "short",
              })}
            </time>
          </summary>
          <JobProgress
            job={job}
            stale={failed}
            currentProfileId={currentProfileId}
          />
        </details>
      ))}
    </section>
  );
}
