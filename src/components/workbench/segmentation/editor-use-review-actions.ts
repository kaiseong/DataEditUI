"use client";

import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  approveSegmentationPreview,
  createSegmentationPreview,
  exportSegmentationDataset,
  getSegmentationApprovalState,
  getSegmentationPreview,
  getSegmentationSelection,
  isSegmentationPreviewResult,
  type SegmentationCapabilities,
  type SegmentationPreviewResult,
  type SegmentationScope,
  type SegmentationSelection,
  type SegmentationWorkspace,
  type SegmentationWorkspaceScope,
} from "@/lib/segmentation-api";
import {
  draftFromSegmentationSpec,
  hasSegmentationGuidance,
  retainRequestKey,
  segmentationMaskSignature,
  type RetainedRequestKey,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import {
  readStoredPreview,
  writeStoredPreview,
} from "@/lib/segmentation-unsaved";
import { isTerminalJob, type Job, type Profile } from "@/lib/workbench-api";
import {
  RESTORED_APPROVAL,
  type CacheSource,
  type LastApplied,
} from "./editor-support";
import type { SharedApply } from "./shared-apply";
import {
  OUTPUT_NAME_PATTERN,
  errorText,
  pollRetryNotice,
  showFailure,
  waitForJob,
} from "./support";
import { doneNotice } from "./use-notice-placement";

/**
 * The applied result of the editor's episode camera: bring back the last one
 * of this browser, apply to the whole episode, approve, export.
 */
export function useEditorReviewActions({
  currentProfile,
  openProfileDialog,
  datasetId,
  episodeIndex,
  videoKey,
  scope,
  capabilities,
  workflowMode,
  sharedApply,
  onPreviewReady,
  onApprove,
  workspace,
  workspaceScope,
  savingObject,
  confirmed,
  draftRenderMode,
  draftBackground,
  canGenerate,
  selection,
  preview,
  setPreview,
  setPreviewJob,
  setLastApplied,
  approvalToken,
  setApprovalToken,
  outputName,
  setExportJob,
  recomputeStatistics,
  cacheSource,
  setCacheSource,
  generationRef,
  draftRevisionRef,
  previewRequestKeyRef,
  exportRequestKeyRef,
  mountedRef,
  remembersResultRef,
  sayApply,
  sayApplyFailure,
  setMessage,
  setShownFailure,
}: {
  currentProfile: Profile | null;
  openProfileDialog: () => void;
  datasetId: string;
  episodeIndex: number;
  videoKey: string;
  scope: SegmentationScope;
  capabilities: SegmentationCapabilities;
  workflowMode: boolean;
  sharedApply: SharedApply | undefined;
  onPreviewReady?: (preview: SegmentationPreviewResult) => Promise<void>;
  onApprove?: (preview: SegmentationPreviewResult) => Promise<void>;
  workspace: SegmentationWorkspace | null;
  workspaceScope: SegmentationWorkspaceScope | null;
  savingObject: boolean;
  confirmed: SegmentationDraft;
  draftRenderMode: () => SegmentationDraft["render_mode"];
  draftBackground: () => SegmentationDraft["background_base64"];
  canGenerate: boolean;
  selection: SegmentationSelection | null;
  preview: SegmentationPreviewResult | null;
  setPreview: Dispatch<SetStateAction<SegmentationPreviewResult | null>>;
  setPreviewJob: Dispatch<SetStateAction<Job | null>>;
  setLastApplied: Dispatch<SetStateAction<LastApplied | null>>;
  approvalToken: string | null;
  setApprovalToken: Dispatch<SetStateAction<string | null>>;
  outputName: string;
  setExportJob: Dispatch<SetStateAction<Job | null>>;
  recomputeStatistics: boolean;
  cacheSource: CacheSource | null;
  setCacheSource: Dispatch<SetStateAction<CacheSource | null>>;
  generationRef: RefObject<number>;
  draftRevisionRef: RefObject<number>;
  previewRequestKeyRef: RefObject<RetainedRequestKey | null>;
  exportRequestKeyRef: RefObject<RetainedRequestKey | null>;
  mountedRef: RefObject<boolean>;
  remembersResultRef: RefObject<boolean>;
  sayApply: Dispatch<SetStateAction<string | null>>;
  sayApplyFailure: (text: string) => void;
  setMessage: Dispatch<SetStateAction<string | null>>;
  setShownFailure: Dispatch<SetStateAction<string | null>>;
}) {
  /**
   * The last result applied here before a reload or a representative change.
   * It comes back as the previous result to look at; made from the same hints
   * and corrections, its masks are reused by the next apply, and with the same
   * output settings too it is the current result again, approved when the
   * server still holds the approval.
   */
  async function restoreLastResult(
    place: SegmentationWorkspaceScope,
    opened: SegmentationDraft,
    signal: AbortSignal,
  ) {
    const stored = readStoredPreview(place);
    if (!stored) return;
    const generation = generationRef.current;
    try {
      const { spec, result } = await getSegmentationPreview(
        stored.preview_id,
        place.profile_id,
      );
      if (
        signal.aborted ||
        spec.dataset_id !== datasetId ||
        spec.episode_index !== episodeIndex ||
        spec.video_key !== videoKey ||
        !isSegmentationPreviewResult(result) ||
        (!!scope.fingerprint && result.fingerprint !== scope.fingerprint)
      )
        return;
      const shown = draftFromSegmentationSpec(spec);
      setLastApplied(
        (current) =>
          current ?? { preview: result, renderMode: shown.render_mode },
      );
      const signature = segmentationMaskSignature(opened);
      if (segmentationMaskSignature(shown) !== signature) return;
      setCacheSource((current) => current ?? { preview: result, signature });
      const sameOutput =
        shown.render_mode === opened.render_mode &&
        (shown.edge_margin_px ?? 0) === (opened.edge_margin_px ?? 0) &&
        (shown.background_base64 ?? "") === (opened.background_base64 ?? "");
      // Anything applied, approved or changed since opening wins.
      if (!sameOutput || generationRef.current !== generation) return;
      setPreview(result);
      if (!stored.approved || !workflowMode) return;
      const approval = await getSegmentationApprovalState(
        result.preview_id,
        place.profile_id,
      );
      if (!signal.aborted && generationRef.current === generation)
        setApprovalToken(approval.approved ? RESTORED_APPROVAL : null);
    } catch {
      // Only a convenience: without it the editor opens without a result.
    }
  }

  async function pollJob(initial: Job, requestGeneration: number) {
    return waitForJob(initial, {
      onUpdate: (job) =>
        job.kind === "segmentation.preview"
          ? setPreviewJob(job)
          : setExportJob(job),
      isCurrent: () =>
        mountedRef.current && generationRef.current === requestGeneration,
      onRetry: pollRetryNotice(sayApply),
      // A batch item's re-apply attaches its preview to the batch when it
      // ends: a hidden tab keeps asking, so closing it unseen loses nothing.
      pauseHidden: !onPreviewReady,
    });
  }

  async function generatePreview() {
    if (!workspace || workspace.stale || savingObject) return;
    const draft = {
      ...confirmed,
      render_mode: draftRenderMode(),
      background_base64: draftBackground(),
    };
    if (!currentProfile) {
      openProfileDialog();
      return;
    }
    if (!canGenerate) {
      sayApply(capabilities.message);
      return;
    }
    const primaryTarget =
      draft.mode === "object_selection"
        ? undefined
        : draft.mode === "replace_background"
          ? "replace"
          : "protect";
    if (!hasSegmentationGuidance(draft, primaryTarget)) {
      sayApply("객체를 찾을 텍스트·포함점·Box·포함 브러시를 추가하세요.");
      return;
    }
    if (draft.render_mode === "image" && !draft.background_base64) {
      sayApply("배경 이미지를 선택하세요.");
      return;
    }
    const requestGeneration = ++generationRef.current;
    const requestSignature = [
      currentProfile.id,
      datasetId,
      scope.fingerprint,
      episodeIndex,
      videoKey,
      draftRevisionRef.current,
    ].join(":");
    const requestKey = retainRequestKey(
      previewRequestKeyRef.current,
      requestSignature,
      () => crypto.randomUUID(),
    );
    previewRequestKeyRef.current = requestKey;
    exportRequestKeyRef.current = null;
    sayApply(null);
    setPreview(null);
    setApprovalToken(null);
    setExportJob(null);
    const reusable =
      cacheSource?.signature === segmentationMaskSignature(draft)
        ? cacheSource.preview.preview_id
        : undefined;
    try {
      // A camera tab not opened yet has not asked for its selection: now.
      const frameToken = scope.fingerprint
        ? undefined
        : (selection?.frame_token ??
          (await getSegmentationSelection(datasetId, episodeIndex, videoKey))
            .frame_token);
      if (generationRef.current !== requestGeneration) return;
      const job = await createSegmentationPreview(
        currentProfile.id,
        requestKey.key,
        {
          dataset_id: datasetId,
          fingerprint: scope.fingerprint || null,
          ...(!scope.fingerprint ? { frame_token: frameToken } : {}),
          episode_index: episodeIndex,
          video_key: videoKey,
          ...draft,
          ...(reusable ? { source_preview_id: reusable } : {}),
        },
      );
      if (generationRef.current !== requestGeneration) return;
      setPreviewJob(job);
      const completed = await pollJob(job, requestGeneration);
      if (
        completed &&
        isTerminalJob(completed.status) &&
        previewRequestKeyRef.current?.key === requestKey.key
      ) {
        previewRequestKeyRef.current = null;
      }
      if (completed?.status === "failed" && reusable) {
        setCacheSource(null);
        sayApplyFailure(
          "저장된 마스크를 다시 쓰지 못했습니다. 다시 적용하면 새로 분할합니다.",
        );
      }
      if (!completed || completed.status !== "succeeded") return;
      const result = completed.result;
      if (
        !isSegmentationPreviewResult(result) ||
        (!!scope.fingerprint && result.fingerprint !== scope.fingerprint)
      ) {
        sayApplyFailure("현재 데이터셋과 다른 미리보기 결과를 거부했습니다.");
        return;
      }
      setPreview(result);
      setLastApplied({ preview: result, renderMode: draft.render_mode });
      setCacheSource({
        preview: result,
        signature: segmentationMaskSignature(draft),
      });
      if (remembersResultRef.current && workspaceScope)
        writeStoredPreview(workspaceScope, {
          preview_id: result.preview_id,
          approved: false,
        });
      await onPreviewReady?.(result);
    } catch (error) {
      if (generationRef.current === requestGeneration) {
        sayApplyFailure(
          error instanceof Error
            ? error.message
            : "미리보기를 만들지 못했습니다.",
        );
      }
    }
  }

  async function approvePreview() {
    if (!currentProfile || !preview) return;
    const requestGeneration = generationRef.current;
    try {
      if (onApprove) {
        await onApprove(preview);
        if (generationRef.current === requestGeneration) {
          setApprovalToken("batch-approved");
          sayApply(
            "이 영상의 작업 영역을 승인했습니다. 모든 영상을 승인하면 이 단계의 「데이터셋 생성」으로 만들 수 있습니다.",
          );
        }
        return;
      }
      const result = await approveSegmentationPreview(
        preview.preview_id,
        currentProfile.id,
        preview.recipe_hash,
      );
      if (generationRef.current !== requestGeneration) return;
      exportRequestKeyRef.current = null;
      setApprovalToken(result.approval_token);
      if (remembersResultRef.current && workspaceScope)
        writeStoredPreview(workspaceScope, {
          preview_id: preview.preview_id,
          approved: true,
        });
      sayApply(
        sharedApply
          ? "이 카메라 결과를 승인했습니다."
          : "현재 미리보기를 승인했습니다. 이제 새 데이터셋을 만들 수 있습니다.",
      );
    } catch (error) {
      sayApplyFailure(errorText(error));
    }
  }

  async function exportDataset() {
    if (!currentProfile || !preview || !approvalToken || !outputName.trim()) {
      return;
    }
    if (
      !OUTPUT_NAME_PATTERN.test(outputName.trim()) ||
      outputName.includes("..")
    ) {
      setMessage(
        "출력 이름은 영문·숫자로 시작/끝나야 하며 . _ - 만 사용할 수 있습니다.",
      );
      return;
    }
    const requestGeneration = generationRef.current;
    const normalizedOutputName = outputName.trim();
    const requestSignature = [
      currentProfile.id,
      preview.preview_id,
      approvalToken,
      normalizedOutputName,
      String(recomputeStatistics),
    ].join(":");
    const requestKey = retainRequestKey(
      exportRequestKeyRef.current,
      requestSignature,
      () => crypto.randomUUID(),
    );
    exportRequestKeyRef.current = requestKey;
    try {
      const job = await exportSegmentationDataset(
        currentProfile.id,
        requestKey.key,
        preview.preview_id,
        approvalToken,
        normalizedOutputName,
        recomputeStatistics,
      );
      if (generationRef.current !== requestGeneration) return;
      setExportJob(job);
      const completed = await pollJob(job, requestGeneration);
      if (completed?.status === "succeeded") {
        setMessage(
          doneNotice(
            "전체 데이터셋 작업본을 만들었습니다. 라이브러리에서 확인하세요.",
          ),
        );
      }
    } catch (error) {
      showFailure(errorText(error), setMessage, setShownFailure);
    }
  }

  return { restoreLastResult, generatePreview, approvePreview, exportDataset };
}
