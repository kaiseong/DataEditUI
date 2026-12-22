"use client";

import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  getSegmentationWorkspace,
  getSegmentationWorkspaceImpact,
  rebindSegmentationWorkspace,
  saveSegmentationWorkspace,
  type ConfirmedSegmentationObject,
  type SegmentationPreviewResult,
  type SegmentationSampleResult,
  type SegmentationTarget,
  type SegmentationWorkspace,
  type SegmentationWorkspaceImpact,
  type SegmentationWorkspaceScope,
} from "@/lib/segmentation-api";
import {
  confirmedObjectDraft,
  emptySegmentationDraft,
  reboundDraft,
  withObjectEdit,
  workspaceLimitProblem,
  workspaceUsage,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import { workspaceImpactText } from "@/lib/segmentation-review";
import type { StoredObjectEdit } from "@/lib/segmentation-unsaved";
import type { Profile } from "@/lib/workbench-api";
import { askRebind, unsavedStoredEdits } from "./editor-support";
import type { RebindCheck } from "./object-chips";
import {
  errorText,
  showFailure,
  workspaceConflict,
  type WorkspaceConflict,
} from "./support";
import { doneNotice } from "./use-notice-placement";

/**
 * What the editor does with the saved workspace of its episode camera: save
 * the objects, keep stale objects on the current source, load the latest.
 */
export function useEditorWorkspaceActions({
  currentProfile,
  workspaceScope,
  workspace,
  savingObject,
  setSavingObject,
  rebinding,
  setRebinding,
  datasetId,
  episodeIndex,
  videoKey,
  preview,
  mountedRef,
  draft,
  draftRef,
  confirmed,
  objectId,
  editingObject,
  invalidateReview,
  setWorkspace,
  setConfirmed,
  setDraft,
  setEditingObject,
  setSaveConflict,
  setRebindCheck,
  setStoredEdits,
  initialPreviewRef,
  initialDraftRef,
  onBatchItemsRevoked,
  candidateGeneration,
  setCandidateSample,
  setChosenMember,
  setBoxPreview,
  setObjectId,
  setObjectName,
  setObjectTargets,
  setMessage,
  setShownFailure,
}: {
  currentProfile: Profile | null;
  workspaceScope: SegmentationWorkspaceScope | null;
  workspace: SegmentationWorkspace | null;
  savingObject: boolean;
  setSavingObject: Dispatch<SetStateAction<boolean>>;
  rebinding: boolean;
  setRebinding: Dispatch<SetStateAction<boolean>>;
  datasetId: string;
  episodeIndex: number;
  videoKey: string;
  preview: SegmentationPreviewResult | null;
  mountedRef: RefObject<boolean>;
  draft: SegmentationDraft;
  draftRef: RefObject<SegmentationDraft>;
  confirmed: SegmentationDraft;
  objectId: number;
  editingObject: boolean;
  invalidateReview: () => void;
  setWorkspace: Dispatch<SetStateAction<SegmentationWorkspace | null>>;
  setConfirmed: Dispatch<SetStateAction<SegmentationDraft>>;
  setDraft: Dispatch<SetStateAction<SegmentationDraft>>;
  setEditingObject: Dispatch<SetStateAction<boolean>>;
  setSaveConflict: Dispatch<SetStateAction<WorkspaceConflict | null>>;
  setRebindCheck: Dispatch<SetStateAction<RebindCheck | null>>;
  setStoredEdits: Dispatch<SetStateAction<StoredObjectEdit[] | null>>;
  initialPreviewRef: RefObject<SegmentationPreviewResult | null | undefined>;
  initialDraftRef: RefObject<SegmentationDraft | undefined>;
  onBatchItemsRevoked?: () => void;
  candidateGeneration: RefObject<number>;
  setCandidateSample: Dispatch<SetStateAction<SegmentationSampleResult | null>>;
  setChosenMember: Dispatch<SetStateAction<string>>;
  setBoxPreview: Dispatch<
    SetStateAction<[number, number, number, number] | null>
  >;
  setObjectId: Dispatch<SetStateAction<number>>;
  setObjectName: Dispatch<SetStateAction<string>>;
  setObjectTargets: Dispatch<
    SetStateAction<Record<number, SegmentationTarget>>
  >;
  setMessage: Dispatch<SetStateAction<string | null>>;
  setShownFailure: Dispatch<SetStateAction<string | null>>;
}) {
  /**
   * Keep the stale objects on the current source (same video). It saves them
   * again, so like any save it revokes approvals of previews made from other
   * objects: asked first, said after.
   */
  async function rebindStaleObjects() {
    if (!workspaceScope || !workspace?.stale || rebinding || savingObject)
      return;
    const place = workspaceScope;
    setRebinding(true);
    try {
      let impact: SegmentationWorkspaceImpact | null = null;
      try {
        impact = await getSegmentationWorkspaceImpact(
          place,
          workspace,
          workspace.objects,
          preview?.preview_id,
        );
      } catch (error) {
        if (
          !window.confirm(
            `승인 해제 여부를 미리 확인하지 못했습니다 (${errorText(error)}). 계속 쓰면 이 에피소드·카메라의 승인이 해제될 수 있습니다. 계속할까요?`,
          )
        )
          return;
      }
      if (!mountedRef.current) return;
      const revoking = impact && workspaceImpactText(impact);
      if (
        revoking &&
        !window.confirm(
          `현재 원본에서 계속 쓰면 ${revoking}이 해제됩니다. 이 객체들과 다른 객체로 만든 미리보기이기 때문이며, 다시 적용·승인해야 내보낼 수 있습니다. 계속할까요?`,
        )
      )
        return;
      const answer = await rebindSegmentationWorkspace(place, workspace, true);
      if (!mountedRef.current) return;
      if (!answer.compatible || !answer.workspace) {
        setRebindCheck({ compatible: false, reason: answer.reason });
        return;
      }
      const saved = answer.workspace;
      // A result made from other objects lost its approval. A batch item
      // shows its own draft and result still: what the save revoked of it
      // comes back with the batch (onBatchItemsRevoked).
      if (!initialPreviewRef.current && !impact?.preview_matches)
        invalidateReview();
      setWorkspace(saved);
      setSaveConflict(null);
      // What a load opens: a batch item its own draft, step 1 the saved objects.
      const base = initialDraftRef.current ?? emptySegmentationDraft();
      const opened = initialPreviewRef.current
        ? base
        : confirmedObjectDraft(base, saved.objects);
      setConfirmed(opened);
      // Edits are refused while stale, so the draft is still the one shown.
      const rebound = reboundDraft(
        opened,
        draftRef.current,
        objectId,
        editingObject,
      );
      setDraft(rebound.draft);
      // Otherwise no object is open: a chip opens one.
      if (!rebound.keepsEdit) setEditingObject(false);
      setStoredEdits(unsavedStoredEdits(place, saved.objects));
      const revoked =
        (saved.revoked?.approvals ?? 0) + (saved.revoked?.batch_items ?? 0);
      if (saved.revoked?.batch_items) onBatchItemsRevoked?.();
      setMessage(
        `저장된 객체 ${saved.objects.length}개를 현재 원본에서 계속 씁니다. 이전 기록은 서버 이력에 남아 있습니다.` +
          (revoked ? ` 승인 ${revoked}건을 해제했습니다.` : ""),
      );
    } catch (error) {
      if (mountedRef.current)
        showFailure(errorText(error), setMessage, setShownFailure);
    } finally {
      if (mountedRef.current) setRebinding(false);
    }
  }

  async function persistObjects(
    objects: ConfirmedSegmentationObject[],
    startNext = false,
    allowStale = false,
    releaseAgreed = false,
  ): Promise<boolean> {
    if (
      !currentProfile ||
      !workspace ||
      savingObject ||
      (workspace.stale && !allowStale)
    )
      return false;
    // Said here, with the numbers, instead of a refusal from the server.
    const overLimit = workspaceLimitProblem(workspaceUsage(objects));
    if (overLimit) {
      setMessage(overLimit);
      return false;
    }
    setSavingObject(true);
    try {
      const scope = {
        profile_id: currentProfile.id,
        dataset_id: datasetId,
        episode_index: episodeIndex,
        video_key: videoKey,
      };
      // A save revokes the approvals of previews made from other objects:
      // say how many first. A preview made from these objects (a renamed
      // object) keeps its approval and stays on screen.
      // The robot body bar asked once for every camera (releaseAgreed).
      let impact: SegmentationWorkspaceImpact | null = null;
      if (!releaseAgreed) {
        try {
          impact = await getSegmentationWorkspaceImpact(
            scope,
            workspace,
            objects,
            preview?.preview_id,
          );
        } catch (error) {
          if (
            !window.confirm(
              `승인 해제 여부를 미리 확인하지 못했습니다 (${errorText(error)}). 저장하면 이 에피소드·카메라의 승인이 해제될 수 있습니다. 저장할까요?`,
            )
          )
            return false;
        }
      }
      if (!mountedRef.current) return false;
      const revoking = impact && workspaceImpactText(impact);
      if (
        revoking &&
        !window.confirm(
          `저장하면 ${revoking}이 해제됩니다. 승인한 미리보기와 다른 객체로 바뀌기 때문이며, 다시 적용·승인해야 내보낼 수 있습니다. 저장할까요?`,
        )
      )
        return false;
      const saved = await saveSegmentationWorkspace(scope, workspace, objects);
      if (!mountedRef.current) return false;
      const next = confirmedObjectDraft(draft, saved.objects);
      if (!impact?.preview_matches) invalidateReview();
      setWorkspace(saved);
      setConfirmed(next);
      setDraft(next);
      setEditingObject(false);
      setSaveConflict(null);
      const revoked =
        (saved.revoked?.approvals ?? 0) + (saved.revoked?.batch_items ?? 0);
      if (saved.revoked?.batch_items) onBatchItemsRevoked?.();
      const savedText = startNext
        ? "객체 설정을 저장했습니다. 다음 객체를 지정할 수 있습니다."
        : "객체 설정을 저장했습니다.";
      // Released approvals are news to act on, and the save that opens the next
      // object says why an empty object is open (what to do next): those
      // notices stay.
      setMessage(
        revoked
          ? `${savedText} 승인 ${revoked}건을 해제했습니다.`
          : startNext
            ? savedText
            : doneNotice(savedText),
      );
      if (startNext) {
        const nextId = Array.from({ length: 32 }, (_, i) => i + 1).find(
          (id) => !saved.objects.some((item) => item.object_id === id),
        );
        ++candidateGeneration.current;
        setCandidateSample(null);
        setChosenMember("");
        setBoxPreview(null);
        if (nextId !== undefined) {
          setObjectId(nextId);
          setObjectName(`객체 ${nextId}`);
          setObjectTargets({ [nextId]: "protect" });
          setEditingObject(true);
        } else {
          setMessage("객체를 저장했습니다. 최대 32개까지 추가할 수 있습니다.");
        }
      }
      return true;
    } catch (error) {
      if (mountedRef.current) {
        showFailure(errorText(error), setMessage, setShownFailure);
        setSaveConflict(workspaceConflict(errorText(error)));
      }
      return false;
    } finally {
      if (mountedRef.current) setSavingObject(false);
    }
  }

  async function reloadSavedObjects() {
    if (!workspaceScope || savingObject) return;
    const place = workspaceScope;
    try {
      const saved = await getSegmentationWorkspace(place);
      if (!mountedRef.current) return;
      const next = confirmedObjectDraft(
        confirmed,
        saved.stale ? [] : saved.objects,
      );
      setWorkspace(saved);
      setConfirmed(next);
      // Only an open edit is kept (without one, nothing is left unsaved).
      setDraft((current) =>
        editingObject ? withObjectEdit(next, current, objectId) : next,
      );
      setSaveConflict(null);
      if (saved.stale) {
        setRebindCheck(null);
        void askRebind(place, saved).then((check) => {
          if (mountedRef.current) setRebindCheck(check);
        });
      }
      setMessage(
        saved.stale
          ? "서버의 최신 객체를 불러왔습니다. 원본 메타정보가 바뀌어 위 안내에서 저장된 객체를 현재 원본에 다시 묶어야 저장할 수 있습니다. 편집 중인 객체는 그대로 있습니다."
          : "서버의 최신 객체를 불러왔습니다. 현재 편집 초안은 유지됩니다. 저장하면 현재 객체를 갱신합니다.",
      );
    } catch (error) {
      if (mountedRef.current)
        showFailure(errorText(error), setMessage, setShownFailure);
    }
  }

  return { persistObjects, rebindStaleObjects, reloadSavedObjects };
}
