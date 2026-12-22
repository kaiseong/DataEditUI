"use client";

import type { Dispatch, ReactNode, SetStateAction } from "react";
import { LuCircleAlert } from "react-icons/lu";
import { JobProgress } from "../job-progress";
import type { SegmentationPreviewResult } from "@/lib/segmentation-api";
import {
  cameraLabel,
  segmentationMaskSignature,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import type { Job, Profile } from "@/lib/workbench-api";
import { CandidatePicker } from "./candidate-picker";
import type { CacheSource, EditRender } from "./editor-support";
import { PreviewReview } from "./preview-review";
import { jobMessage } from "./support";

type Props = {
  videoKey: string;
  previewJob: Job | null;
  applyRunning: boolean;
  currentProfile: Profile | null;
  setPreviewJob: Dispatch<SetStateAction<Job | null>>;
  applyMessage: string | null;
  applyFailure: string | null;
  appliedVideos: ReactNode;
  cacheSource: CacheSource | null;
  confirmed: SegmentationDraft;
  draft: SegmentationDraft;
  editRender: EditRender;
  objectNames: Record<number, string>;
  preview: SegmentationPreviewResult | null;
  maxFrame: number;
  showFrame: (frame: number, scroll?: boolean) => void;
  approvalToken: string | null;
};

/** This camera's part of the workflow's shared apply panel (shown through a portal). */
export function EditorSharedResult({
  videoKey,
  previewJob,
  applyRunning,
  currentProfile,
  setPreviewJob,
  applyMessage,
  applyFailure,
  appliedVideos,
  cacheSource,
  confirmed,
  draft,
  editRender,
  objectNames,
  preview,
  maxFrame,
  showFrame,
  approvalToken,
}: Props) {
  // Results never touch the object edit: their frame buttons,
  // players and candidate choices pass the unsaved-edit guard.
  return (
    <section
      className="space-y-3"
      aria-label={`${cameraLabel(videoKey)} 적용 결과`}
      data-keeps-object-edit
    >
      <h3 className="text-sm font-semibold text-cyan-200" title={videoKey}>
        {cameraLabel(videoKey)}
      </h3>
      {previewJob && (
        <p className="text-xs text-slate-400" aria-live="polite">
          전체 적용 {jobMessage(previewJob)}
        </p>
      )}
      {previewJob && applyRunning && (
        <JobProgress
          job={previewJob}
          compact
          currentProfileId={currentProfile?.id}
          onJobUpdate={setPreviewJob}
        />
      )}
      {applyMessage &&
        (applyMessage === applyFailure ? (
          // A failure looks like the editor's own failed line.
          <div className="segmentation-message" role="alert">
            <LuCircleAlert aria-hidden />
            <p>{applyMessage}</p>
          </div>
        ) : (
          <p className="workbench-live-message" role="status">
            {applyMessage}
          </p>
        ))}
      {appliedVideos}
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
          setFrameIndex={showFrame}
          approvalToken={approvalToken}
          objectNames={objectNames}
        />
      )}
    </section>
  );
}
