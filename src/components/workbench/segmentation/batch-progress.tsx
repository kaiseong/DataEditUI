"use client";

import { useEffect, useState } from "react";
import { formatDuration, wholeJobEstimate } from "@/lib/job-presentation";
import { isTerminalJob } from "@/lib/job-status";
import { batchEstimate } from "@/lib/segmentation-draft";

/**
 * The time, read again every second while `ticking`. Only these small parts
 * render each second, not the whole workflow with its editors.
 */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}

/** A batch's mask generation while it runs: the share done and the time left. */
export function BatchEstimate({
  items,
  active,
}: {
  items: Parameters<typeof batchEstimate>[0];
  /** Its step is on screen: the time left counts down. */
  active: boolean;
}) {
  const running = items.some((item) => !isTerminalJob(item.job_status));
  const now = useNow(active && running);
  const estimate = batchEstimate(items, now);
  if (!estimate.total || estimate.done >= estimate.total) return null;
  return (
    <div
      className="validation-progress"
      data-active="true"
      data-determinate="true"
    >
      <div
        className="validation-progress__track"
        role="progressbar"
        aria-label="일괄 마스크 생성 전체 진행률"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={estimate.percent}
      >
        <span style={{ width: `${estimate.percent}%`, minWidth: 0 }} />
      </div>
      <p>
        전체 마스크 생성 {estimate.done} / {estimate.total} · 약{" "}
        <strong>{estimate.percent}%</strong>
        {estimate.remainingSeconds !== null && (
          <>
            {" "}
            · 남은 예상 약{" "}
            <strong>{formatDuration(estimate.remainingSeconds)}</strong>
          </>
        )}
      </p>
      <small>
        GPU 작업자 1개가 순서대로 처리한다는 가정의 추정치입니다. 성공한 항목의
        평균 소요 시간으로 계산합니다.
      </small>
    </div>
  );
}

/** A bulk run (approvals, a share, a group stop) as it goes. */
export type BulkRun = {
  label: string;
  done: number;
  total: number;
  /** Date.now() at its start, for the time left. */
  startedAt: number;
};

/** A bulk run's bar, count and time left; its 멈추기 stays with the caller. */
export function BulkProgress({
  bulk,
  active,
}: {
  bulk: BulkRun;
  /** Its step is on screen: the time left counts down. */
  active: boolean;
}) {
  const now = useNow(active);
  const estimate = wholeJobEstimate(
    bulk.total ? bulk.done / bulk.total : 0,
    (now - bulk.startedAt) / 1000,
  );
  const left = estimate?.remainingSeconds ?? null;
  return (
    <>
      <span
        className="segmentation-bulk-progress__track"
        role="progressbar"
        aria-label={`${bulk.label} 진행률`}
        aria-valuemin={0}
        aria-valuemax={bulk.total}
        aria-valuenow={bulk.done}
      >
        <span style={{ width: `${estimate?.percent ?? 0}%` }} />
      </span>
      {bulk.label} 중 {bulk.done} / {bulk.total}
      {left !== null && ` · 남은 예상 약 ${formatDuration(left)}`}
    </>
  );
}
