"use client";

import type { RefObject } from "react";
import {
  LuCheck,
  LuCircleAlert,
  LuCircleDashed,
  LuLoaderCircle,
  LuTriangleAlert,
} from "react-icons/lu";
import type { SegmentationBatchItem } from "@/lib/segmentation-api";
import { batchItemAttention, cameraLabel } from "@/lib/segmentation-draft";
import {
  batchItemError,
  batchItemOpenable,
  batchItemRerunnable,
  batchItemSignalBadges,
  batchItemStatus,
  REVIEW_SIGNAL_MEANINGS,
  batchItemTone,
  type BatchItemTone,
} from "@/lib/segmentation-review";
import { Hint } from "../hint";
import type { Review } from "./workflow-support";

/** Icon beside a review row's status words (a waiting row's is dashed). */
const REVIEW_TONE_ICONS: Record<BatchItemTone, typeof LuCheck> = {
  ok: LuCheck,
  warn: LuTriangleAlert,
  danger: LuCircleAlert,
  active: LuLoaderCircle,
  neutral: LuCircleDashed,
};

/** Step 3: the batch's videos as shown, each with its status and actions. */
export function WorkflowReviewList({
  reviewList,
  visibleItems,
  isDirty,
  review,
  busy,
  rerunItems,
  loadItem,
}: {
  reviewList: RefObject<HTMLDivElement | null>;
  visibleItems: SegmentationBatchItem[];
  isDirty: (item: SegmentationBatchItem) => boolean;
  review: Review | null;
  busy: boolean;
  rerunItems: (items: SegmentationBatchItem[]) => Promise<void>;
  /** Open the row in the review editor; `reveal` scrolls the editor into view. */
  loadItem: (item: SegmentationBatchItem, reveal?: boolean) => Promise<void>;
}) {
  return (
    <div className="segmentation-review-list" ref={reviewList}>
      <div
        className="segmentation-review-row segmentation-review-row--head"
        aria-hidden
      >
        <strong>Episode</strong>
        <span>카메라</span>
        <div>상태</div>
        <span />
      </div>
      {visibleItems.map((item) => {
        const dirty = isDirty(item);
        const error = batchItemError(item);
        const open = review?.item.id === item.id;
        // Objects with frames where they were not found: the row says how
        // many, the frame ranges wait behind a hint.
        const gaps =
          item.job_status === "succeeded" && !dirty
            ? (item.result?.object_coverage ?? []).filter(
                (entry) => entry.missing_ranges.length > 0,
              ).length
            : 0;
        const gapsListed =
          gaps > 0 &&
          !item.result?.review_blocked &&
          !item.result?.selection_required;
        const badges = batchItemSignalBadges(item).filter(
          (badge) => !(gapsListed && badge.key === "object_gap"),
        );
        const tone = batchItemTone(item, dirty);
        const ToneIcon = REVIEW_TONE_ICONS[tone];
        return (
          <div
            className="segmentation-review-row"
            key={item.id}
            data-item-id={item.id}
            data-open={open || undefined}
            data-review-status={item.review_status}
            aria-current={open ? "true" : undefined}
          >
            <strong>{item.episode_index}</strong>
            <span
              className="segmentation-review-row__camera"
              title={item.video_key}
            >
              {cameraLabel(item.video_key)}
            </span>
            <div className="segmentation-review-row__state">
              <span
                className="segmentation-review-row__status"
                data-tone={tone}
              >
                <ToneIcon aria-hidden />
                {batchItemStatus(item, dirty)}
              </span>
              {error && (
                <small className="segmentation-warning segmentation-review-row__error">
                  {error}
                </small>
              )}
              {gaps > 0 &&
                (gapsListed ? (
                  <small className="segmentation-warning">
                    객체 {gaps}개 누락 구간{" "}
                    <Hint label="누락 구간 자세히">
                      {batchItemAttention(item)}
                    </Hint>
                  </small>
                ) : (
                  <small className="segmentation-warning">
                    {batchItemAttention(item)}
                  </small>
                ))}
              {!dirty && badges.length > 0 && (
                <div
                  className="segmentation-signal-badges"
                  aria-label="자동 품질 신호"
                >
                  {badges.map((badge) => (
                    <small
                      key={badge.key}
                      data-kind={badge.key}
                      title={
                        REVIEW_SIGNAL_MEANINGS[badge.key]
                          ? `${badge.label}: ${REVIEW_SIGNAL_MEANINGS[badge.key]}`
                          : undefined
                      }
                    >
                      {badge.label} <b>{badge.count}</b>
                    </small>
                  ))}
                </div>
              )}
            </div>
            <div className="segmentation-review-row__actions">
              {batchItemRerunnable(item) && (
                <button
                  type="button"
                  className="workbench-button"
                  disabled={busy}
                  title="같은 설정으로 새 미리보기를 만들어 이 항목에 붙입니다."
                  onClick={() => void rerunItems([item])}
                >
                  다시 실행
                </button>
              )}
              <button
                className="workbench-button"
                disabled={busy || !batchItemOpenable(item)}
                onClick={() => void loadItem(item, true)}
              >
                {open ? "검토 중" : "열어 검토"}
              </button>
            </div>
          </div>
        );
      })}
      {visibleItems.length === 0 && (
        <p className="segmentation-review-empty">
          이 조건에 맞는 영상이 없습니다.
        </p>
      )}
    </div>
  );
}
