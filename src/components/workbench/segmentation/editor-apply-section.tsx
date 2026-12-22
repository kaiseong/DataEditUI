"use client";

import type { Dispatch, SetStateAction } from "react";
import { LuPlay } from "react-icons/lu";
import { JobProgress } from "../job-progress";
import type {
  SegmentationPreviewResult,
  SegmentationScope,
  SegmentationSelection,
} from "@/lib/segmentation-api";
import {
  clampEdgeMargin,
  MAX_EDGE_MARGIN_PX,
  segmentationMaskSignature,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import { isTerminalJob, type Job, type Profile } from "@/lib/workbench-api";
import { CandidatePicker } from "./candidate-picker";
import type { CacheSource, EditRender } from "./editor-support";
import { PreviewReview } from "./preview-review";
import { jobMessage } from "./support";

type Props = {
  draft: SegmentationDraft;
  editRender: EditRender;
  edgeMarginHelpId: string;
  chooseBackground: (file: File | undefined) => Promise<void>;
  backgroundName: string;
  canGenerate: boolean;
  scope: SegmentationScope;
  selection: SegmentationSelection | null;
  previewJob: Job | null;
  generatePreview: () => Promise<void>;
  cacheSource: CacheSource | null;
  currentProfile: Profile | null;
  setPreviewJob: Dispatch<SetStateAction<Job | null>>;
  confirmed: SegmentationDraft;
  objectNames: Record<number, string>;
  preview: SegmentationPreviewResult | null;
  maxFrame: number;
  /** A review signal: the frame and the result videos go to its frame. */
  jumpToFrame: (frame: number) => void;
  approvalToken: string | null;
  approvePreview: () => Promise<void>;
  reviewShortcuts: boolean;
  onApprove?: (preview: SegmentationPreviewResult) => Promise<void>;
};

/** Without a shared panel: the output settings, the apply button and the result's review. */
export function EditorApplySection({
  draft,
  editRender,
  edgeMarginHelpId,
  chooseBackground,
  backgroundName,
  canGenerate,
  scope,
  selection,
  previewJob,
  generatePreview,
  cacheSource,
  currentProfile,
  setPreviewJob,
  confirmed,
  objectNames,
  preview,
  maxFrame,
  jumpToFrame,
  approvalToken,
  approvePreview,
  reviewShortcuts,
  onApprove,
}: Props) {
  return (
    <>
      <div className="segmentation-section-title">
        <h2>선택 에피소드 전체 적용</h2>
        <p>
          기본은 작업 영역 밖을 검게 처리합니다. 배경·후보 선택만 바꾸면 저장된
          마스크로 다시 렌더링하며, 모든 변경은 재승인이 필요합니다.
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <label className="segmentation-field">
          <span>출력 배경</span>
          <select
            className="workbench-input"
            value={draft.render_mode ?? "black"}
            onChange={(event) =>
              editRender((current) => ({
                ...current,
                render_mode: event.target.value as NonNullable<
                  SegmentationDraft["render_mode"]
                >,
              }))
            }
          >
            <option value="black">검은 배경</option>
            <option value="white">흰 배경</option>
            <option value="gray">회색 배경</option>
            <option value="image">사진 배경 · 이미지 선택</option>
          </select>
        </label>
        <label className="segmentation-field">
          <span>경계 여유 (px)</span>
          <input
            type="number"
            min={0}
            max={MAX_EDGE_MARGIN_PX}
            step={1}
            aria-describedby={edgeMarginHelpId}
            className="workbench-input w-24"
            value={draft.edge_margin_px ?? 0}
            onChange={(event) =>
              editRender((current) => ({
                ...current,
                edge_margin_px: clampEdgeMargin(event.target.valueAsNumber),
              }))
            }
          />
        </label>
        <p id={edgeMarginHelpId} className="basis-full text-xs text-slate-400">
          경계 여유: 남길 객체는 이만큼 더 넓게 남기고 제거할 객체는 더 넓게
          지웁니다. 두 여유가 겹치면 제거가 우선이며, 객체 자체는 깎지 않습니다.
          SAM을 다시 돌리지 않고 저장된 마스크로 다시 렌더링합니다.
        </p>
        {draft.render_mode === "image" && (
          <label className="segmentation-field min-w-72 flex-1">
            <span>배경 이미지 · PNG/JPEG/WebP, 최대 10 MiB</span>
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={(event) =>
                void chooseBackground(event.target.files?.[0])
              }
            />
            {backgroundName && (
              <small className="text-cyan-200">{backgroundName}</small>
            )}
          </label>
        )}
        <button
          type="button"
          className="workbench-button workbench-button--primary"
          disabled={
            !canGenerate ||
            (!scope.frame_token && !selection) ||
            previewJob?.status === "queued" ||
            previewJob?.status === "running"
          }
          onClick={() => void generatePreview()}
        >
          <LuPlay aria-hidden />{" "}
          {previewJob && !isTerminalJob(previewJob.status)
            ? "생성 중…"
            : cacheSource?.signature === segmentationMaskSignature(draft)
              ? "저장된 마스크로 다시 렌더링"
              : "선택 에피소드 전체 적용"}
        </button>
        <span className="text-xs text-slate-400" aria-live="polite">
          {previewJob && `전체 적용 ${jobMessage(previewJob)}`}
        </span>
      </div>
      {previewJob && !isTerminalJob(previewJob.status) && (
        <JobProgress
          job={previewJob}
          compact
          currentProfileId={currentProfile?.id}
          onJobUpdate={setPreviewJob}
        />
      )}

      {cacheSource?.signature === segmentationMaskSignature(confirmed) &&
        !!cacheSource.preview.candidates?.length &&
        (cacheSource.preview.selection_required ||
          confirmed.mode !== "object_selection" ||
          confirmed.prompts.some(
            (p) => p.text && !p.selected_candidates?.length,
          )) && (
          <CandidatePicker
            cacheSource={cacheSource}
            draft={draft}
            editRender={editRender}
            objectNames={objectNames}
          />
        )}

      {preview && (
        <PreviewReview
          preview={preview}
          maxFrame={maxFrame}
          setFrameIndex={jumpToFrame}
          approvalToken={approvalToken}
          approvePreview={approvePreview}
          approveKey={reviewShortcuts && !!onApprove}
          objectNames={objectNames}
        />
      )}
    </>
  );
}
