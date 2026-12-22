"use client";

import type { Dispatch, SetStateAction } from "react";
import type {
  ConfirmedSegmentationObject,
  SegmentationBatch,
  SegmentationBatchItem,
} from "@/lib/segmentation-api";
import { shareObjectDefinition } from "@/lib/segmentation-draft";

/**
 * Step 3: an object just saved on the reviewed episode, offered to the
 * template and the camera's other episodes.
 */
export function WorkflowShareOffer({
  batch,
  sharable,
  busy,
  shareObject,
  setSharable,
}: {
  batch: SegmentationBatch;
  sharable: {
    item: SegmentationBatchItem;
    object: ConfirmedSegmentationObject;
  };
  busy: boolean;
  shareObject: () => Promise<void>;
  setSharable: Dispatch<
    SetStateAction<{
      item: SegmentationBatchItem;
      object: ConfirmedSegmentationObject;
    } | null>
  >;
}) {
  const sameCamera = batch.items.filter(
    (other) =>
      other.id !== sharable.item.id &&
      other.video_key === sharable.item.video_key,
  );
  // An object without an Instruction or a fixed Box carries
  // nothing, to every episode alike: no video changes then.
  const carries = shareObjectDefinition([], sharable.object) !== null;
  const targets = carries ? sameCamera : [];
  // At most: a failed or stopped video keeps its approval.
  const approvedOthers = targets.filter(
    (other) => other.review_status === "approved",
  ).length;
  // A new preview tracks again: chosen candidates are not carried.
  const chosenOthers = targets.filter(
    (other) => (other.spec?.selected_candidate_ids?.length ?? 0) > 0,
  ).length;
  return (
    <div className="workbench-live-message" role="status">
      <p>
        {sharable.object.name}을(를) 이 에피소드에 저장했습니다. 공통 설정에도
        반영할까요? Instruction·기준·추적 방식(고정 영역이면 그 Box도)이
        템플릿과 같은 카메라의 다른 에피소드로 갑니다. 그 밖의 점·Box와 확정
        마스크는 이 에피소드에만 남습니다.
      </p>
      {carries ? (
        <p>
          반영하면 같은 카메라의 다른 영상 최대 {targets.length}
          개에 새 미리보기를 만들어 붙입니다.{" "}
          {approvedOthers
            ? `그중 승인된 영상은 최대 ${approvedOthers}개가 승인이 해제되어 다시 검토해야 합니다.`
            : "승인된 영상은 없어 승인이 해제되지 않습니다."}
          {chosenOthers
            ? ` 후보를 골라 둔 ${chosenOthers}개는 고른 후보가 지워져 필요하면 다시 골라야 합니다.`
            : ""}{" "}
          영상마다 차례로 만들며 진행 중에 멈출 수 있고, 실패한 영상은 건너뛰고
          나중에 다시 반영할 수 있습니다.
        </p>
      ) : (
        <p>
          이 객체에는 옮길 Instruction이나 고정 영역 Box가 없어 반영해도 같은
          카메라의 다른 영상과 템플릿은 바뀌지 않고 승인도 해제되지 않습니다.
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <button
          type="button"
          className="workbench-button"
          disabled={busy}
          onClick={() => void shareObject()}
        >
          공통 설정에도 반영
          {approvedOthers ? ` (승인 최대 ${approvedOthers}건 해제)` : ""}
        </button>
        <button
          type="button"
          className="workbench-button"
          onClick={() => setSharable(null)}
        >
          이 에피소드만
        </button>
      </div>
    </div>
  );
}
