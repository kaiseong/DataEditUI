"use client";

import type { Dispatch, RefObject, SetStateAction } from "react";
import { LuScanEye } from "react-icons/lu";
import { cameraLabel } from "@/lib/segmentation-draft";
import type { SegmentationStep } from "./stepper";
import type { Review } from "./workflow-support";

/**
 * Step 3: the video under review and the moves to its neighbours, a notice
 * row above the editor sheet.
 */
export function WorkflowReviewBanner({
  review,
  busy,
  openAdjacent,
  advanceAfterApprove,
  setAdvanceAfterApprove,
  setReview,
  setStep,
  bannerRef,
}: {
  review: Review;
  busy: boolean;
  openAdjacent: (step: 1 | -1) => void;
  advanceAfterApprove: boolean;
  setAdvanceAfterApprove: Dispatch<SetStateAction<boolean>>;
  setReview: Dispatch<SetStateAction<Review | null>>;
  setStep: Dispatch<SetStateAction<SegmentationStep>>;
  /** 「열어 검토」 scrolls here and moves focus here (not a Tab stop). */
  bannerRef?: RefObject<HTMLDivElement | null>;
}) {
  return (
    <div className="segmentation-review-banner" ref={bannerRef} tabIndex={-1}>
      <LuScanEye aria-hidden />
      <strong>
        검토 중: Episode {review.item.episode_index} ·{" "}
        {cameraLabel(review.item.video_key)}
      </strong>
      <div className="segmentation-review-nav">
        <button
          type="button"
          className="workbench-button"
          disabled={busy}
          aria-keyshortcuts="["
          onClick={() => openAdjacent(-1)}
        >
          이전 영상 [
        </button>
        <button
          type="button"
          className="workbench-button"
          disabled={busy}
          aria-keyshortcuts="]"
          onClick={() => openAdjacent(1)}
        >
          다음 영상 ]
        </button>
        <label className="segmentation-checkbox">
          <input
            type="checkbox"
            checked={advanceAfterApprove}
            onChange={(event) => setAdvanceAfterApprove(event.target.checked)}
          />{" "}
          승인 후 다음 영상 열기
        </label>
        <button
          className="workbench-button"
          onClick={() => {
            setReview(null);
            setStep(1);
          }}
        >
          템플릿 편집으로 돌아가기
        </button>
      </div>
      <small>
        단축키(입력 칸 밖에서): [ 이전 · ] 다음 · A 승인 · 이동은 아래 목록에
        보이는 순서를 따릅니다.
      </small>
    </div>
  );
}
