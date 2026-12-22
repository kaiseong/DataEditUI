"use client";

import { useState } from "react";
import { LuCircleAlert, LuLoaderCircle, LuSquare } from "react-icons/lu";
import { cancelSegmentationBatch } from "@/lib/segmentation-api";
import type { Job } from "@/lib/workbench-api";

/**
 * "묶음 중지" for the one row that stands for a segmentation batch: queued
 * previews are cancelled at once and a running one gets the safe stop request.
 * Finished previews and approvals stay. Owner only, confirmed in two steps.
 */
export function BatchStopControl({
  job,
  currentProfileId,
  onStopped,
}: {
  job: Job;
  currentProfileId?: string;
  onStopped?: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const summary = job.batch_summary;
  const queued = summary?.counts.queued ?? 0;
  const running = summary?.counts.running ?? 0;
  const canStop =
    Boolean(summary) &&
    queued + running > 0 &&
    Boolean(currentProfileId) &&
    job.profile_id === currentProfileId;
  if (!canStop && !message) return null;

  async function stop() {
    if (!summary || !currentProfileId || pending) return;
    setPending(true);
    setMessage(null);
    try {
      const result = await cancelSegmentationBatch(
        summary.batch_id,
        currentProfileId,
      );
      setConfirming(false);
      setMessage(
        `묶음을 중지했습니다. 대기 ${result.cancelled}건 취소${
          result.stopping
            ? ` · 실행 중 ${result.stopping}건 안전 중단 요청`
            : ""
        }`,
      );
      onStopped?.();
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "묶음을 중지하지 못했습니다. 잠시 후 다시 시도하세요.",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="job-cancel-control" aria-live="polite">
      {canStop && !confirming && (
        <button
          type="button"
          className="job-cancel-control__trigger"
          onClick={() => {
            setConfirming(true);
            setMessage(null);
          }}
        >
          <LuSquare aria-hidden />
          묶음 중지
        </button>
      )}
      {canStop && confirming && (
        <div className="job-cancel-control__confirm" role="group">
          <LuCircleAlert aria-hidden />
          <span>
            대기 {queued}건을 취소하고
            {running
              ? ` 실행 중 ${running}건에 안전한 중단을 요청하고`
              : ""}{" "}
            묶음을 멈출까요? 끝난 미리보기와 승인은 그대로 남습니다.
          </span>
          <button
            type="button"
            className="job-cancel-control__confirm-button"
            disabled={pending}
            onClick={() => void stop()}
          >
            {pending ? (
              <>
                <LuLoaderCircle className="animate-spin" aria-hidden /> 중지 중…
              </>
            ) : (
              "중지하기"
            )}
          </button>
          <button
            type="button"
            className="job-cancel-control__keep-button"
            disabled={pending}
            onClick={() => setConfirming(false)}
          >
            유지
          </button>
        </div>
      )}
      {message && (
        <p
          className="job-cancel-control__message"
          role={message.startsWith("묶음을 중지했습니다") ? "status" : "alert"}
        >
          {message}
        </p>
      )}
    </div>
  );
}
