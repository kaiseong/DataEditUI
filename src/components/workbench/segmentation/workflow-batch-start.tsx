"use client";

import type { Dispatch, SetStateAction } from "react";
import type { SegmentationTemplate } from "@/lib/segmentation-api";
import {
  MAX_BATCH_ITEMS,
  MAX_GROUP_BATCHES,
  type batchPlan,
} from "@/lib/segmentation-review";
import type { TemplateStanding } from "@/lib/segmentation-unsaved";
import { isTerminalJob, type Job, type Profile } from "@/lib/workbench-api";
import { JobProgress } from "../job-progress";
import type { SegmentationStep } from "./stepper";

/**
 * Step 2: what to check before the batch is made, its start button and the
 * preparation job (a sheet of its own below the options).
 */
export function WorkflowBatchStart({
  sameSetup,
  setSameSetup,
  missingCameras,
  templateId,
  standing,
  activeTemplate,
  setStep,
  reuseWarnings,
  plan,
  selectionTooLarge,
  cameras,
  startBlocker,
  startBatch,
  preparing,
  count,
  prepareJob,
  currentProfile,
  setPrepareJob,
  finishPrepare,
}: {
  sameSetup: boolean;
  setSameSetup: Dispatch<SetStateAction<boolean>>;
  missingCameras: string[];
  templateId: string;
  standing: TemplateStanding;
  activeTemplate: SegmentationTemplate | undefined;
  setStep: Dispatch<SetStateAction<SegmentationStep>>;
  reuseWarnings: string[];
  plan: ReturnType<typeof batchPlan>;
  selectionTooLarge: boolean;
  cameras: string[];
  startBlocker: string | null;
  startBatch: () => Promise<void>;
  preparing: boolean;
  count: number;
  prepareJob: Job | null;
  currentProfile: Profile | null;
  setPrepareJob: Dispatch<SetStateAction<Job | null>>;
  finishPrepare: (job: Job) => Promise<void>;
}) {
  return (
    <>
      {/* The options sheet: what the batch is made from, then the save row
          (why it cannot start yet, and the start). */}
      <div className="segmentation-sheet segmentation-batch-options">
        <div className="segmentation-batch-options__body">
          {activeTemplate && (
            <p className="segmentation-note">템플릿: {activeTemplate.name}</p>
          )}
          <label className="segmentation-checkbox">
            <input
              type="checkbox"
              checked={sameSetup}
              onChange={(event) => setSameSetup(event.target.checked)}
            />{" "}
            같은 설치·화각: 점·박스·브러시 좌표도 재사용 (끄면 텍스트로 다시
            탐지)
          </label>
          {missingCameras.length > 0 && templateId && (
            <p className="segmentation-warning">
              선택 카메라의 템플릿을 먼저 저장하세요:{" "}
              {missingCameras.join(", ")}
            </p>
          )}
          {standing === "unsaved" && (
            <p className="segmentation-warning" role="status">
              1단계 화면의 설정이 저장된 템플릿
              {activeTemplate ? ` “${activeTemplate.name}”` : ""}과 다릅니다.
              일괄 작업은 저장된 템플릿으로 만듭니다.{" "}
              <button
                type="button"
                className="workbench-button"
                onClick={() => setStep(1)}
              >
                1단계에서 저장하기
              </button>
            </p>
          )}
          {standing === "updated" && (
            <p className="segmentation-note" role="status">
              템플릿{activeTemplate ? ` “${activeTemplate.name}”` : ""}은(는)
              3단계 ‘공통 설정에도 반영’ 등으로 바뀌었습니다. 일괄 작업은 바뀐
              템플릿으로 만듭니다.
            </p>
          )}
          {reuseWarnings.length > 0 && (
            <div className="segmentation-warning" role="status">
              <strong>만들기 전에 확인하세요</strong>
              <ul>
                {reuseWarnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </div>
          )}
          {plan.batches > 1 && !selectionTooLarge && (
            <p className="segmentation-note">
              영상 {plan.items}개를 작업 묶음 {plan.batches}개(묶음당 에피소드
              최대 {plan.perBatch}개)로 나눠 한 그룹으로 만듭니다. 3단계에서
              묶음별로 검토하고, 그룹 전체를 하나의 데이터셋으로 만들 수
              있습니다.
            </p>
          )}
          {selectionTooLarge && (
            <p className="segmentation-warning">
              {plan.tooLarge
                ? `한 번에 작업 묶음 ${MAX_GROUP_BATCHES}개(카메라 ${cameras.length}대면 에피소드 ${MAX_GROUP_BATCHES * plan.perBatch}개)까지 만들 수 있습니다. 선택 범위를 줄이세요.`
                : `한 번에 최대 ${MAX_BATCH_ITEMS}개 영상입니다. 선택 범위를 줄이세요.`}
            </p>
          )}
        </div>
        <div className="segmentation-save-row">
          {startBlocker && !preparing && (
            <p className="segmentation-note" role="status">
              {startBlocker}
            </p>
          )}
          <button
            className="workbench-button workbench-button--primary"
            disabled={
              !!startBlocker || selectionTooLarge || !!missingCameras.length
            }
            title={startBlocker ?? undefined}
            onClick={() => void startBatch()}
          >
            {preparing
              ? "작업 묶음 준비 중…"
              : `마스크 ${count}개 생성${plan.batches > 1 ? ` · 묶음 ${plan.batches}개` : ""}`}
          </button>
        </div>
      </div>
      {prepareJob && (
        <JobProgress
          job={prepareJob}
          currentProfileId={currentProfile?.id}
          onJobUpdate={(job) => {
            setPrepareJob(job);
            // A cancel can find the job just finished (a 409, then a fresh
            // read); the poll stops with it, so the end is handled here.
            if (isTerminalJob(job.status)) void finishPrepare(job);
          }}
        />
      )}
    </>
  );
}
