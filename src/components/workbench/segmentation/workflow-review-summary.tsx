"use client";

import type { RefObject } from "react";
import {
  retrySegmentationBatch,
  type SegmentationBatch,
  type SegmentationBatchItem,
} from "@/lib/segmentation-api";
import { batchIsBusy } from "@/lib/segmentation-draft";
import { batchOutcomeText } from "@/lib/segmentation-review";
import type { Profile } from "@/lib/workbench-api";
import { BulkProgress, type BulkRun } from "./batch-progress";
import type { SegmentationStep } from "./stepper";

/** Step 3: the open batch's counts and the actions on the whole batch. */
export function WorkflowReviewSummary({
  approved,
  batch,
  isDirty,
  needsDispatch,
  busy,
  currentProfile,
  run,
  applyBatch,
  stopBatch,
  stoppedItems,
  rerunStopped,
  failedRerunnable,
  rerunItems,
  cleanWaiting,
  approveClean,
  bulk,
  step,
  bulkStop,
  bulkAbort,
  guidanceFailures,
}: {
  approved: number;
  batch: SegmentationBatch;
  isDirty: (item: SegmentationBatchItem) => boolean;
  needsDispatch: boolean;
  busy: boolean;
  currentProfile: Profile | null;
  run: (action: () => Promise<void>) => Promise<void>;
  applyBatch: (next: SegmentationBatch) => void;
  stopBatch: () => Promise<void>;
  stoppedItems: number;
  rerunStopped: (count: number) => Promise<void>;
  failedRerunnable: SegmentationBatchItem[];
  rerunItems: (items: SegmentationBatchItem[]) => Promise<void>;
  /** Waiting rows with nothing to rework (batchItemCleanWaiting). */
  cleanWaiting: number;
  approveClean: () => Promise<void>;
  bulk: BulkRun | null;
  step: SegmentationStep;
  bulkStop: RefObject<boolean>;
  /** The bulk request in flight: 멈추기 ends its wait at once. */
  bulkAbort: RefObject<AbortController | null>;
  guidanceFailures: number;
}) {
  return (
    <div className="segmentation-review-summary">
      <strong>
        {approved} / {batch.items.length} 승인
      </strong>
      <span className="segmentation-review-outcome">
        {batchOutcomeText(batch.items, isDirty)}
      </span>
      {needsDispatch && (
        <button
          className="workbench-button"
          disabled={busy}
          title="아직 작업 대기열에 들어가지 않은 영상을 다시 등록합니다. 실패한 영상은 '다시 실행'을 쓰세요."
          onClick={() =>
            currentProfile &&
            void run(async () =>
              applyBatch(
                await retrySegmentationBatch(batch.id, currentProfile.id),
              ),
            )
          }
        >
          대기열 등록 재시도
        </button>
      )}
      <button
        className="workbench-button"
        disabled={busy || !batchIsBusy(batch)}
        title="대기 중인 미리보기를 취소하고 실행 중인 미리보기에 안전한 중단을 요청합니다."
        onClick={() => void stopBatch()}
      >
        묶음 중지
      </button>
      {stoppedItems > 0 && (
        <button
          className="workbench-button"
          disabled={busy}
          title="'묶음 중지'나 작업 취소로 멈춘 미리보기를 각자의 설정으로 다시 실행합니다."
          onClick={() => void rerunStopped(stoppedItems)}
        >
          중지된 항목 다시 실행 ({stoppedItems}건)
        </button>
      )}
      {failedRerunnable.length > 0 && (
        <button
          className="workbench-button"
          disabled={busy}
          title="GPU 메모리 부족·작업자 중단처럼 설정과 무관한 실패를 각자의 설정으로 다시 실행합니다. 객체 지정 오류는 열어서 보정하세요."
          onClick={() => void rerunItems(failedRerunnable)}
        >
          실패 항목 다시 실행 ({failedRerunnable.length}건)
        </button>
      )}
      <button
        className="workbench-button"
        disabled={busy || !cleanWaiting}
        title="자동 품질 신호·경고·객체 누락이 없는 검토 대기 영상을 개수 확인 뒤 차례로 승인합니다."
        onClick={() => void approveClean()}
      >
        신호 없는 검토 대기 일괄 승인
      </button>
      {bulk && (
        <span className="segmentation-bulk-progress" role="status">
          <BulkProgress bulk={bulk} active={step === 3} />
          <button
            type="button"
            className="workbench-button"
            onClick={() => {
              bulkStop.current = true;
              bulkAbort.current?.abort();
            }}
          >
            멈추기
          </button>
        </span>
      )}
      {guidanceFailures > 0 && (
        <small>
          객체 지정 오류로 실패한 영상 {guidanceFailures}건은 같은 설정으로 다시
          실행해도 실패합니다. &apos;열어 검토&apos;에서 보정하세요.
        </small>
      )}
      {batch.stopped_at && (
        <small>
          중지된 묶음입니다. &apos;대기열 등록 재시도&apos;로 아직 등록되지 않은
          영상을 다시 등록하고, &apos;중지된 항목 다시 실행&apos;으로 중지된
          영상을 한 번에 다시 실행합니다.
        </small>
      )}
    </div>
  );
}
