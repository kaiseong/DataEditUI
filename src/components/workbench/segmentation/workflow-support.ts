import type {
  ConfirmedSegmentationObject,
  SegmentationBatch,
  SegmentationBatchItem,
  SegmentationPreviewResult,
  SegmentationScope,
  SegmentationTemplateInput,
} from "@/lib/segmentation-api";
import {
  hasSegmentationGuidance,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import {
  announceShareRetry,
  writeStoredShareRetry,
  type StoredShareRetry,
} from "@/lib/segmentation-location";
import type { Profile } from "@/lib/workbench-api";

/** The batch item open in step 3's editor. */
export type Review = {
  item: SegmentationBatchItem;
  draft: SegmentationDraft;
  preview: SegmentationPreviewResult | null;
  /** An edited item's bound preview: its masks, not its result, are reused. */
  reusable: {
    preview: SegmentationPreviewResult;
    draft: SegmentationDraft;
  } | null;
  key: string;
};

/**
 * A draft for another episode of the camera: what does not belong to one
 * frame of the episode it was made on.
 */
export function textOnlyDraft(
  draft?: SegmentationDraft,
): SegmentationDraft | undefined {
  if (!draft) return undefined;
  const objects = new Map<number, SegmentationDraft["prompts"][number]>();
  for (const prompt of draft.prompts)
    if (prompt.source === "robot_body" || prompt.source === "keep_model")
      // an engine object (robot body, keep model) applies to every episode as is
      objects.set(prompt.object_id ?? 1, { ...prompt, frame_index: 0 });
    else if (prompt.text.trim())
      // Picked candidates and their anchor belong to the frame of the episode
      // they were picked in (the server refuses them elsewhere), so only the
      // Instruction moves to the new episode — same rule as the batch.
      objects.set(prompt.object_id ?? 1, {
        ...prompt,
        frame_index: 0,
        points: [],
        box: null,
        selected_candidates: [],
        member_candidate_id: null,
        anchor_sha256: null,
      });
  return {
    ...draft,
    prompts: [...objects.values()],
    corrections: [],
    manual_regions: [],
    selected_candidate_ids: [],
  };
}

/** Step 1 as a template save; null while no camera has objects. */
export function workflowTemplateInput(
  currentProfile: Profile | null,
  scope: SegmentationScope,
  cameraDrafts: Record<string, SegmentationDraft>,
  templateName: string,
  datasetId: string,
  cameraSourceEpisodes: Record<string, number>,
  representative: number,
): SegmentationTemplateInput | null {
  if (!currentProfile) return null;
  const configured = scope.video_keys.filter(
    (key) =>
      cameraDrafts[key] &&
      hasSegmentationGuidance(
        cameraDrafts[key],
        cameraDrafts[key].mode === "object_selection"
          ? undefined
          : cameraDrafts[key].mode === "replace_background"
            ? "replace"
            : "protect",
      ),
  );
  if (!configured.length) return null;
  return {
    profile_id: currentProfile.id,
    name: templateName.trim(),
    dataset_id: datasetId,
    fingerprint: scope.fingerprint || null,
    metadata_revision: scope.metadata_revision,
    cameras: configured.map((key) => {
      const draft = cameraDrafts[key];
      return {
        video_key: key,
        reuse_policy: "text_by_default",
        source_episode_index: cameraSourceEpisodes[key] ?? representative,
        mode: draft.mode,
        camera_mode: draft.camera_mode ?? "fixed",
        edge_margin_px: draft.edge_margin_px ?? 0,
        prompts: draft.prompts,
        corrections: draft.corrections,
        manual_regions: draft.manual_regions ?? [],
      };
    }),
  };
}

/** Shown after a batch (or a group of them) is registered. */
export const createdMessage = (created: SegmentationBatch, count: number) =>
  count > 1
    ? `작업 묶음 ${count}개를 한 그룹으로 등록하고 첫 묶음을 열었습니다. 작업 묶음 목록에서 그룹의 다른 묶음을 고를 수 있고, 출력 카드에서 그룹 전체를 한 데이터셋으로 만들 수 있습니다.`
    : created.items.some((item) => item.dispatch_error)
      ? "일부 영상의 대기열 등록에 실패했습니다. 모든 항목은 검토 목록에 보존되며 대기열 등록을 재시도할 수 있습니다."
      : "선택 영상의 작업 묶음을 등록했습니다. 3단계 검토 목록에서 누락 없이 확인하세요.";

/** What a share did: videos given the object, approvals revoked, videos left. */
export type ShareOutcome = {
  applied: number;
  revoked: number;
  left: string[];
  failures: string[];
};

/**
 * What a share left undone on a batch (null: nothing, or a share taking it
 * on now): kept for the batch in this tab, as the page that ran it may be
 * gone (left mid-share) or showing another batch, and shown by whichever
 * page has the batch open.
 */
export function keepShareRetry(
  profileId: string,
  batchId: string,
  retry: StoredShareRetry | null,
) {
  writeStoredShareRetry(profileId, batchId, retry);
  announceShareRetry({ profileId, batchId, retry });
}

/** What a share left undone, to keep for the batch (null: nothing). */
export const leftovers = (
  object: ConfirmedSegmentationObject,
  outcome: ShareOutcome,
): StoredShareRetry | null =>
  outcome.left.length
    ? { object, itemIds: outcome.left, failures: outcome.failures }
    : null;

/** The line said when a share ends. */
export function shareMessage(
  name: string,
  template: boolean,
  outcome: ShareOutcome,
) {
  const { applied, revoked, left, failures } = outcome;
  const missed = [
    failures.length ? `실패 ${failures.length}개` : null,
    left.length > failures.length
      ? `멈춰서 못 한 ${left.length - failures.length}개`
      : null,
  ].filter(Boolean);
  return `${name}을(를) ${template ? "템플릿과 " : ""}같은 카메라의 다른 에피소드 ${applied}개에 반영했습니다${revoked ? ` (승인 ${revoked}건 해제, 다시 검토 필요)` : ""}. 바뀐 객체만 다시 추적합니다.${
    missed.length
      ? ` 반영하지 못한 영상(${missed.join(" · ")})은 '남은 영상에 다시 반영'으로 이어서 할 수 있습니다.`
      : ""
  }`;
}

/** The lowest and highest of the episode numbers. */
export const rangeOf = (values: number[]): [number | null, number | null] =>
  values.length ? [Math.min(...values), Math.max(...values)] : [null, null];
