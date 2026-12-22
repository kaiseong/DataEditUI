"use client";

import type {
  SegmentationBatch,
  SegmentationBatchGroup,
  SegmentationBatchRow,
} from "@/lib/segmentation-api";
import { batchOptionLabel } from "@/lib/segmentation-review";

/** Step 3: the batch to review, and its group's other batches. */
export function WorkflowBatchPicker({
  batch,
  selectBatch,
  batches,
  batchCursor,
  busy,
  loadMoreBatches,
  group,
  stopGroup,
}: {
  batch: SegmentationBatch | null;
  selectBatch: (id: string) => Promise<void>;
  batches: SegmentationBatchRow[];
  batchCursor: number | null;
  busy: boolean;
  loadMoreBatches: () => Promise<void>;
  group: SegmentationBatchGroup | undefined;
  stopGroup: () => Promise<void>;
}) {
  return (
    <>
      <div className="segmentation-batch-picker">
        <label className="segmentation-batch-select">
          작업 묶음
          <select
            value={batch?.id ?? ""}
            onChange={(event) => void selectBatch(event.target.value)}
          >
            <option value="">작업 묶음을 선택하세요</option>
            {batches.map((item) => (
              <option key={item.id} value={item.id}>
                {batchOptionLabel(item)}
              </option>
            ))}
          </select>
        </label>
        {batchCursor !== null && (
          <button
            type="button"
            className="workbench-button"
            disabled={busy}
            onClick={() => void loadMoreBatches()}
          >
            이전 묶음 더 보기
          </button>
        )}
      </div>
      {group && group.batches.length > 1 && batch && (
        <div
          className="segmentation-group-bar"
          role="group"
          aria-label="작업 묶음 그룹"
        >
          <strong>
            그룹 내 묶음 {(batch.group_index ?? 0) + 1} / {group.batches.length}
          </strong>
          <span>
            그룹 전체 승인 {group.approved_count} / {group.item_count} · 모든
            카메라 승인 에피소드 {group.approved_episode_count} /{" "}
            {group.episode_count}
          </span>
          {(() => {
            const at = group.batches.findIndex(
              (entry) => entry.id === batch.id,
            );
            const move = (offset: number) => {
              const target = group.batches[at + offset];
              if (target) void selectBatch(target.id);
            };
            return (
              <>
                <button
                  type="button"
                  className="workbench-button"
                  disabled={busy || at <= 0}
                  onClick={() => move(-1)}
                >
                  이전 묶음
                </button>
                <button
                  type="button"
                  className="workbench-button"
                  disabled={busy || at === -1 || at >= group.batches.length - 1}
                  onClick={() => move(1)}
                >
                  다음 묶음
                </button>
                <button
                  type="button"
                  className="workbench-button"
                  disabled={busy}
                  title="그룹의 모든 묶음에서 대기 중인 미리보기를 취소하고 실행 중인 미리보기에 안전한 중단을 요청합니다."
                  onClick={() => void stopGroup()}
                >
                  그룹 전체 중지
                </button>
              </>
            );
          })()}
        </div>
      )}
    </>
  );
}
