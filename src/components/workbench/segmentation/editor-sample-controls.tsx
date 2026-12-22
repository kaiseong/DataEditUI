"use client";

import type { Dispatch, SetStateAction } from "react";
import { LuCamera } from "react-icons/lu";
import { JobProgress } from "../job-progress";
import type {
  SegmentationSampleResult,
  SegmentationWorkspace,
} from "@/lib/segmentation-api";
import type { SegmentationDraft } from "@/lib/segmentation-draft";
import { isTerminalJob, type Job, type Profile } from "@/lib/workbench-api";
import { SampleResult } from "./sample-result";
import { jobMessage } from "./support";

type Props = {
  frameSource: string;
  frameLoading: boolean;
  canGenerate: boolean;
  draft: SegmentationDraft;
  generateSample: () => Promise<void>;
  sampleJob: Job | null;
  /** A sample is being made: the button waits (one request per press). */
  sampling: boolean;
  currentProfile: Profile | null;
  setSampleJob: Dispatch<SetStateAction<Job | null>>;
  sample: SegmentationSampleResult | null;
  /** The view on screen (the person's choice or the placement's default). */
  sampleView: string;
  setSampleView: (view: string) => void;
  /** The picture stands beside the frame: only the rest is shown here. */
  pictureBeside: boolean;
  objectNames: Record<number, string>;
  workspace: SegmentationWorkspace | null;
  confirmAnchor: (id: number) => Promise<void>;
  confirmingAnchor: number | null;
  confirmedIds: readonly number[];
};

/** The current frame's sample button and its job line, at the end of the
 * frame's viewing group. */
export function EditorSampleButton({
  frameSource,
  frameLoading,
  canGenerate,
  draft,
  generateSample,
  sampleJob,
  sampling,
}: Pick<
  Props,
  | "frameSource"
  | "frameLoading"
  | "canGenerate"
  | "draft"
  | "generateSample"
  | "sampleJob"
  | "sampling"
>) {
  return (
    <>
      <button
        className="workbench-button"
        disabled={
          sampling ||
          !frameSource ||
          frameLoading ||
          !canGenerate ||
          draft.mode !== "object_selection"
        }
        aria-busy={sampling || undefined}
        title="화면에 있는 그대로(편집 중인 객체의 저장하지 않은 변경 포함) 이 프레임을 분할해 봅니다. 저장하지는 않습니다."
        onClick={() => void generateSample()}
      >
        <LuCamera aria-hidden />
        현재 프레임 샘플
      </button>
      {sampleJob && (
        <span role="status" className="segmentation-sample-status">
          샘플 {jobMessage(sampleJob)}
        </span>
      )}
    </>
  );
}

/** The current frame's sample: the running job and the result. */
export function EditorSampleControls({
  sampleJob,
  currentProfile,
  setSampleJob,
  sample,
  sampleView,
  setSampleView,
  objectNames,
  workspace,
  confirmAnchor,
  confirmingAnchor,
  confirmedIds,
  pictureBeside,
}: Omit<
  Props,
  | "frameSource"
  | "frameLoading"
  | "canGenerate"
  | "draft"
  | "generateSample"
  | "sampling"
>) {
  return (
    <>
      {sampleJob && !isTerminalJob(sampleJob.status) && (
        <JobProgress
          job={sampleJob}
          compact
          currentProfileId={currentProfile?.id}
          onJobUpdate={setSampleJob}
        />
      )}
      {sample && currentProfile && (
        <SampleResult
          sample={sample}
          profileId={currentProfile.id}
          sampleView={sampleView}
          setSampleView={setSampleView}
          objectNames={objectNames}
          onConfirm={
            workspace && !workspace.stale
              ? (id) => void confirmAnchor(id)
              : undefined
          }
          confirming={confirmingAnchor}
          confirmedIds={confirmedIds}
          pictureBeside={pictureBeside}
        />
      )}
    </>
  );
}
