"use client";

import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  approveSegmentationBatchItem,
  cancelSegmentationBatch,
  getSegmentationBatch,
  rerunSegmentationBatchItems,
  rerunStoppedSegmentationBatch,
  type SegmentationBatch,
  type SegmentationBatchItem,
} from "@/lib/segmentation-api";
import {
  batchIsBusy,
  cameraLabel,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import {
  batchItemBulkApprovable,
  bulkStoppedText,
  rerunItemsText,
} from "@/lib/segmentation-review";
import type { Profile } from "@/lib/workbench-api";
import type { BulkRun } from "./batch-progress";
import { errorText, showFailure } from "./support";
import type { Review } from "./workflow-support";

/**
 * Step 3's actions on the open batch as a whole: stop it or its group, run
 * stopped or failed videos again, approve the clean ones in bulk. It calls no
 * hooks: the functions are made again on every render from the values given.
 */
export function useBatchRunActions({
  batch,
  currentProfile,
  review,
  dirtyItems,
  run,
  applyBatch,
  startBulk,
  bulkStop,
  bulkAbort,
  mounted,
  reviewDrafts,
  invalidationRequests,
  setBatch,
  setBatchRevision,
  setBulk,
  setDirtyItems,
  setReview,
  setMessage,
  setShownFailure,
}: {
  batch: SegmentationBatch | null;
  currentProfile: Profile | null;
  review: Review | null;
  dirtyItems: Set<string>;
  run: (action: () => Promise<void>) => Promise<void>;
  applyBatch: (next: SegmentationBatch) => void;
  startBulk: (label: string, total: number) => (done: number) => void;
  bulkStop: RefObject<boolean>;
  /** Bulk approval's request in flight: 멈추기 aborts it. */
  bulkAbort: RefObject<AbortController | null>;
  mounted: RefObject<boolean>;
  reviewDrafts: RefObject<Record<string, SegmentationDraft>>;
  invalidationRequests: RefObject<Set<string>>;
  setBatch: Dispatch<SetStateAction<SegmentationBatch | null>>;
  setBatchRevision: Dispatch<SetStateAction<number>>;
  setBulk: Dispatch<SetStateAction<BulkRun | null>>;
  setDirtyItems: Dispatch<SetStateAction<Set<string>>>;
  setReview: Dispatch<SetStateAction<Review | null>>;
  setMessage: Dispatch<SetStateAction<string | null>>;
  setShownFailure: Dispatch<SetStateAction<string | null>>;
}) {
  /** "묶음 중지": queued previews are cancelled, a running one asked to stop. */
  async function stopBatch() {
    if (!batch || !currentProfile) return;
    if (
      !window.confirm(
        "대기 중인 미리보기를 모두 취소하고 실행 중인 미리보기에는 안전한 중단을 요청할까요? 끝난 미리보기와 승인은 그대로 남습니다.",
      )
    )
      return;
    await run(async () => {
      const result = await cancelSegmentationBatch(batch.id, currentProfile.id);
      applyBatch(result.batch);
      setMessage(
        `묶음을 중지했습니다. 대기 ${result.cancelled}건 취소${
          result.stopping
            ? ` · 실행 중 ${result.stopping}건 안전 중단 요청`
            : ""
        }. 중지된 영상은 '중지된 항목 다시 실행'으로 한 번에 다시 실행할 수 있습니다.`,
      );
    });
  }

  /**
   * "그룹 전체 중지": "묶음 중지" for every batch of the group that still has
   * previews waiting or running, one after another with progress. Finished
   * batches are left as they are.
   */
  async function stopGroup() {
    const members = batch?.group?.batches ?? [];
    if (!batch || !currentProfile || members.length < 2) return;
    if (
      !window.confirm(
        `그룹의 작업 묶음 ${members.length}개에서 대기 중인 미리보기를 모두 취소하고 실행 중인 미리보기에는 안전한 중단을 요청할까요? 끝난 미리보기와 승인은 그대로 남고, 묶음마다 '중지된 항목 다시 실행'으로 다시 실행할 수 있습니다.`,
      )
    )
      return;
    const openId = batch.id;
    const profileId = currentProfile.id;
    await run(async () => {
      let checked = 0;
      let stopped = 0;
      let cancelled = 0;
      let stopping = 0;
      let failure: string | null = null;
      const report = startBulk("그룹 중지", members.length);
      try {
        for (const member of members) {
          if (bulkStop.current || !mounted.current) break;
          const summary = await getSegmentationBatch(member.id, profileId, {
            detail: "summary",
          });
          if (batchIsBusy(summary)) {
            const result = await cancelSegmentationBatch(member.id, profileId);
            stopped += 1;
            cancelled += result.cancelled;
            stopping += result.stopping;
            if (result.batch.id === openId && mounted.current)
              setBatch((current) =>
                current?.id === openId ? result.batch : current,
              );
          }
          checked += 1;
          report(checked);
        }
      } catch (error) {
        failure = errorText(error);
      } finally {
        if (mounted.current) setBulk(null);
      }
      if (!mounted.current) return;
      setBatchRevision((value) => value + 1);
      const outcome = `묶음 ${stopped}개 중지 · 대기 ${cancelled}건 취소${
        stopping ? ` · 실행 중 ${stopping}건 안전 중단 요청` : ""
      }`;
      if (failure)
        showFailure(
          `그룹 중지 중 멈췄습니다 (${outcome}): ${failure}`,
          setMessage,
          setShownFailure,
        );
      else
        setMessage(
          checked < members.length
            ? `그룹 중지를 멈췄습니다 (${outcome}, 확인하지 않은 묶음 ${members.length - checked}개).`
            : `그룹 전체를 중지했습니다: ${outcome}. 중지된 영상은 묶음마다 '중지된 항목 다시 실행'으로 다시 실행할 수 있습니다.`,
        );
    });
  }

  /** Every cancelled preview of the batch runs again with its own settings. */
  async function rerunStopped(count: number) {
    if (!batch || !currentProfile) return;
    if (
      !window.confirm(
        `중지된 미리보기 ${count}건을 같은 설정으로 다시 실행할까요? 끝난 미리보기와 승인은 그대로 남고, 중지된 기록은 작업 기록에 남습니다.`,
      )
    )
      return;
    await run(async () => {
      const result = await rerunStoppedSegmentationBatch(
        batch.id,
        currentProfile.id,
      );
      applyBatch(result.batch);
      setMessage(
        `중지된 미리보기 ${result.rerun}건을 다시 대기열에 등록했습니다.`,
      );
    });
  }

  /** Failed, stopped or interrupted items run again, each with its own settings. */
  async function rerunItems(items: SegmentationBatchItem[]) {
    if (!batch || !currentProfile || !items.length) return;
    // The open item runs again with the settings it ran with: its edits not
    // applied yet (saved objects, output settings) are left behind.
    const open = items.find((item) => item.id === review?.item.id);
    const notes = [
      items.length > 1
        ? `${rerunItemsText(items)}를 같은 설정으로 다시 실행합니다. 이전 실패 기록은 작업 기록에 남습니다.`
        : null,
      open && (dirtyItems.has(open.id) || !!open.edited_at)
        ? `열어 둔 Episode ${open.episode_index} · ${cameraLabel(open.video_key)} 영상에 아직 적용하지 않은 편집(저장한 객체·출력 설정)은 쓰이지 않고 편집기가 닫힙니다. 편집을 쓰려면 다시 실행 대신 편집기에서 다시 적용하세요.`
        : null,
    ].filter(Boolean);
    if (notes.length && !window.confirm(`${notes.join(" ")} 다시 실행할까요?`))
      return;
    await run(async () => {
      const result = await rerunSegmentationBatchItems(
        batch.id,
        currentProfile.id,
        items.map((item) => item.id),
      );
      applyBatch(result.batch);
      for (const item of items) {
        delete reviewDrafts.current[item.id];
        invalidationRequests.current.delete(item.id);
      }
      setDirtyItems((current) => {
        const next = new Set(current);
        for (const item of items) next.delete(item.id);
        return next;
      });
      if (review && items.some((item) => item.id === review.item.id))
        setReview(null);
      setMessage(
        result.rerun
          ? `영상 ${result.rerun}개를 다시 대기열에 등록했습니다.`
          : "다시 실행할 영상이 없습니다. 이미 다시 실행 중일 수 있습니다.",
      );
    });
  }

  /**
   * Approve, one by one, every waiting preview without a quality signal,
   * warning or missing object, after a count confirmation; can be stopped.
   */
  async function approveClean() {
    if (!batch || !currentProfile) return;
    await run(async () => {
      // Full results carry the quality signals a summary poll leaves out.
      const full = await getSegmentationBatch(batch.id, currentProfile.id);
      applyBatch(full);
      const targets = full.items.filter((item) =>
        batchItemBulkApprovable(
          item,
          dirtyItems.has(item.id) || !!item.edited_at,
        ),
      );
      if (!targets.length) {
        setMessage(
          "자동 품질 신호·경고·객체 누락 없이 검토를 기다리는 영상이 없습니다.",
        );
        return;
      }
      if (
        !window.confirm(
          `자동 품질 신호·경고·객체 누락이 없는 검토 대기 영상 ${targets.length}개를 열어 보지 않고 승인할까요? 신호는 모델 신뢰도가 아니므로, 직접 봐야 할 영상은 먼저 열어 확인하세요. 진행 중에 멈출 수 있습니다.`,
        )
      )
        return;
      let done = 0;
      let failure: string | null = null;
      // The video whose approval was in flight when the run ended early.
      let at: string | null = null;
      let aborted = false;
      const report = startBulk("승인", targets.length);
      const controller = new AbortController();
      bulkAbort.current = controller;
      try {
        for (const item of targets) {
          if (bulkStop.current || !mounted.current) break;
          at = `Episode ${item.episode_index} · ${cameraLabel(item.video_key)}`;
          await approveSegmentationBatchItem(
            batch.id,
            item.id,
            currentProfile.id,
            item.result?.recipe_hash ?? "",
            "summary",
            controller.signal,
          );
          at = null;
          done += 1;
          report(done);
        }
      } catch (error) {
        // 멈추기 ended the wait: a stop, not a failure.
        if (controller.signal.aborted) aborted = true;
        else failure = errorText(error);
      } finally {
        if (bulkAbort.current === controller) bulkAbort.current = null;
        setBulk(null);
      }
      if (!mounted.current) return;
      applyBatch(await getSegmentationBatch(batch.id, currentProfile.id));
      const left = targets.length - done;
      if (failure)
        showFailure(
          bulkStoppedText(done, left, at, failure),
          setMessage,
          setShownFailure,
        );
      else
        setMessage(
          aborted
            ? bulkStoppedText(done, left, at, null)
            : done < targets.length
              ? `${done}개를 승인하고 멈췄습니다 (남은 ${left}개).`
              : `${done}개를 승인했습니다.`,
        );
    });
  }

  return {
    stopBatch,
    stopGroup,
    rerunStopped,
    rerunItems,
    approveClean,
  };
}
