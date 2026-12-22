"use client";

import { Fragment, type Dispatch, type SetStateAction } from "react";
import type {
  SegmentationBatch,
  SegmentationBatchItem,
} from "@/lib/segmentation-api";
import { cameraLabel } from "@/lib/segmentation-draft";
import {
  BATCH_ITEM_FILTERS,
  BATCH_SIGNAL_FILTERS,
  REVIEW_SIGNAL_LABELS,
  REVIEW_SIGNAL_MEANINGS,
  type BatchItemFilter,
  type BatchItemOrder,
  type BatchSignalFilter,
} from "@/lib/segmentation-review";
import { Hint } from "../hint";

/** The signals the (i) beside 「자동 신호」 explains, in this order. */
const HINT_SIGNALS = [
  "auto_selected",
  "reentry",
  "candidate_fallback",
  "anchor_mismatch",
  "abrupt_area_change",
  "robot_unsupported",
  "object_gap",
] as const;

/** Step 3: which rows of the batch the list shows, and in what order. */
export function WorkflowReviewFilters({
  itemFilter,
  setItemFilter,
  filterCounts,
  cameraFilter,
  setCameraFilter,
  batchCameras,
  signalFilter,
  setSignalFilter,
  signalCounts,
  itemOrder,
  setItemOrder,
  visibleItems,
  batch,
}: {
  itemFilter: BatchItemFilter;
  setItemFilter: Dispatch<SetStateAction<BatchItemFilter>>;
  filterCounts: Record<BatchItemFilter, number>;
  cameraFilter: string;
  setCameraFilter: Dispatch<SetStateAction<string>>;
  batchCameras: string[];
  signalFilter: BatchSignalFilter;
  setSignalFilter: Dispatch<SetStateAction<BatchSignalFilter>>;
  signalCounts: Record<BatchSignalFilter, number>;
  itemOrder: BatchItemOrder;
  setItemOrder: Dispatch<SetStateAction<BatchItemOrder>>;
  visibleItems: SegmentationBatchItem[];
  batch: SegmentationBatch;
}) {
  return (
    <div className="segmentation-review-filters">
      <label title="다시 작업할 항목: 실패·중단·후보 선택·객체 누락·수정됨">
        상태
        <select
          value={itemFilter}
          onChange={(event) =>
            setItemFilter(event.target.value as BatchItemFilter)
          }
        >
          {BATCH_ITEM_FILTERS.map(([value, label]) => (
            <option key={value} value={value}>
              {label} ({filterCounts[value]}개)
            </option>
          ))}
        </select>
      </label>
      <label>
        카메라
        <select
          value={cameraFilter}
          onChange={(event) => setCameraFilter(event.target.value)}
        >
          <option value="">전체</option>
          {batchCameras.map((key) => (
            <option key={key} value={key}>
              {cameraLabel(key)}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>
          자동 신호{" "}
          <Hint label="자동 신호 설명">
            미리보기가 끝난 영상에서 자동으로 표시한 곳입니다(모델 신뢰도 아님).
            숫자는 해당 프레임·구간 수입니다.
            {HINT_SIGNALS.map((reason) => (
              <Fragment key={reason}>
                <br />
                <b>{REVIEW_SIGNAL_LABELS[reason]}</b>:{" "}
                {REVIEW_SIGNAL_MEANINGS[reason]}
              </Fragment>
            ))}
            <br />그 밖의 표시는 표시에 마우스를 올리면 뜻이 나옵니다.
          </Hint>
        </span>
        <select
          value={signalFilter}
          onChange={(event) =>
            setSignalFilter(event.target.value as BatchSignalFilter)
          }
        >
          {BATCH_SIGNAL_FILTERS.map(([value, label]) => (
            <option key={value} value={value}>
              {label} ({signalCounts[value]}개)
            </option>
          ))}
        </select>
      </label>
      <label title="의심 항목 먼저: 다시 작업할 항목, 신호가 많은 순서. 승인된 영상은 맨 뒤.">
        정렬
        <select
          value={itemOrder}
          onChange={(event) =>
            setItemOrder(event.target.value as BatchItemOrder)
          }
        >
          <option value="batch">묶음 순서</option>
          <option value="suspicious">의심 항목 먼저</option>
        </select>
      </label>
      <span>
        {visibleItems.length} / {batch.items.length}개 표시
      </span>
    </div>
  );
}
