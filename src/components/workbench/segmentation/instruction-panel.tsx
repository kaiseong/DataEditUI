"use client";

import { useEffect, useId, useState } from "react";
import { Hint } from "../hint";
import { JobProgress } from "../job-progress";
import { isTerminalJob } from "@/lib/job-status";
import type { Job } from "@/lib/workbench-api";
import {
  sampleArtifactUrl,
  type SegmentationPrompt,
  type SegmentationSampleResult,
} from "@/lib/segmentation-api";
import { instructionThreshold } from "@/lib/segmentation-draft";
import { CONTEXT_PHOTO, type CandidatePointer } from "./candidate-overlay";
import { candidateLabel, type EditorPanel } from "./support";

type Props = {
  panel: EditorPanel;
  instructionPrompt: SegmentationPrompt;
  /** `group` joins repeated edits of one field into one 되돌리기 step. */
  editInstruction: (
    update: (prompt: SegmentationPrompt) => SegmentationPrompt,
    group?: string,
  ) => void;
  editingObject: boolean;
  candidateBusy: boolean;
  frameSource: string;
  /** The picture on screen is still the last frame: candidates wait for this one. */
  frameLoading: boolean;
  findCandidates: () => Promise<void>;
  /** Stop a running search (no answer yet, or still running). */
  cancelCandidates?: () => void;
  frameIndex: number;
  setFrameIndex: (frame: number) => void;
  candidateJob: Job | null;
  /** The candidate job after a cancel from its progress card. */
  onCandidateJobUpdate?: (job: Job) => void;
  candidateSample: SegmentationSampleResult | null;
  /** The candidates are this frame's result for the words on screen. */
  candidatesShown: boolean;
  /** Choose a candidate or let it go (one 되돌리기 step). */
  chooseCandidate: (candidateId: string, chosen: boolean) => void;
  /** Each candidate cut from the frame with its surroundings, by id. */
  contextPhotos: Record<string, string>;
  candidatePointer: CandidatePointer;
  setCandidatePointer: (pointer: CandidatePointer) => void;
  objectId: number;
  profileId: string;
  /** Object names shown in candidate labels ("이름(번호) · 후보 N"). */
  objectNames?: Record<number, string>;
};

export function InstructionPanel({
  panel,
  instructionPrompt,
  editInstruction,
  editingObject,
  candidateBusy,
  frameSource,
  frameLoading,
  findCandidates,
  cancelCandidates,
  frameIndex,
  setFrameIndex,
  candidateJob,
  onCandidateJobUpdate,
  candidateSample,
  candidatesShown,
  chooseCandidate,
  contextPhotos,
  candidatePointer,
  setCandidatePointer,
  objectId,
  profileId,
  objectNames = {},
}: Props) {
  // Candidates chosen before the words or the threshold changed: they were
  // found with the old ones, so they go. Said until candidates are looked
  // for again, shown again or chosen, or another object opens.
  const [dropped, setDropped] = useState(0);
  useEffect(() => setDropped(0), [objectId, editingObject, candidateSample]);
  const chosen = instructionPrompt.selected_candidates?.length ?? 0;
  useEffect(() => {
    if (candidatesShown && dropped) setDropped(0);
  }, [candidatesShown, dropped]);
  const droppedCount =
    !chosen && !candidatesShown && instructionPrompt.text.trim() ? dropped : 0;
  /** Change the words or the threshold: the chosen candidates go. */
  const editCondition = (
    update: (prompt: SegmentationPrompt) => SegmentationPrompt,
    group: string,
  ) => {
    if (editingObject && chosen) setDropped(chosen);
    editInstruction(
      (current) => ({ ...update(current), selected_candidates: [] }),
      group,
    );
  };
  const textId = useId();
  return (
    // The words on a line of their own, the score and the search on the next; the rest below.
    <div
      hidden={panel !== "instruction"}
      role="tabpanel"
      className="segmentation-instruction-panel"
    >
      <div className="segmentation-field segmentation-instruction-panel__text">
        <span className="segmentation-field__label">
          <label htmlFor={textId}>Instruction (SAM 3.1이 찾을 객체 문구)</label>
          <Hint label="Instruction 설명">
            객체를 찾을 단어·짧은 문장입니다. 학습 데이터셋의 instruction은
            변경하지 않습니다.
          </Hint>
        </span>
        <input
          id={textId}
          className="workbench-input w-full"
          value={instructionPrompt.text}
          onChange={(event) =>
            editCondition(
              (current) => ({
                ...current,
                text: event.target.value,
                confidence_threshold:
                  current.confidence_threshold ?? instructionThreshold(current),
              }),
              "text",
            )
          }
          placeholder="black plug"
        />
      </div>
      <label className="segmentation-field segmentation-instruction-panel__score">
        최소 SAM 탐지 점수
        <input
          type="number"
          min={0}
          max={1}
          step={0.01}
          value={
            instructionPrompt.confidence_threshold ??
            instructionThreshold(instructionPrompt)
          }
          className="workbench-input w-full"
          onChange={(event) =>
            editCondition(
              (p) => ({
                ...p,
                confidence_threshold: Math.min(
                  1,
                  Math.max(0, Number(event.target.value)),
                ),
              }),
              "threshold",
            )
          }
        />
      </label>
      {droppedCount > 0 && (
        <p className="segmentation-dropped-candidates" role="status">
          문구·기준값이 바뀌어 고른 후보 {droppedCount}개를 해제했습니다. 이전
          후보는 바뀌기 전 조건의 결과라, 바뀐 조건으로 후보를 다시 찾아
          고르세요.
        </p>
      )}
      <button
        className="workbench-button segmentation-instruction-panel__find"
        disabled={
          !editingObject ||
          candidateBusy ||
          !instructionPrompt.text.trim() ||
          !frameSource ||
          frameLoading
        }
        onClick={() => void findCandidates()}
      >
        {candidateBusy
          ? "후보 탐지 중…"
          : instructionPrompt.text.trim() &&
              instructionPrompt.frame_index !== frameIndex
            ? "현재 프레임에서 다시 탐지"
            : "후보 찾기"}
      </button>
      {/* A search that gets no answer can be left; one still queued has
          its own 대기 작업 취소 on the job card below. */}
      {candidateBusy &&
        cancelCandidates &&
        candidateJob?.status !== "queued" && (
          <button
            type="button"
            className="workbench-button"
            onClick={cancelCandidates}
          >
            탐지 취소
          </button>
        )}
      {!!instructionPrompt.text.trim() &&
        instructionPrompt.frame_index !== frameIndex && (
          <p className="my-2 text-xs text-slate-300">
            탐지 프레임 {instructionPrompt.frame_index}
            {instructionPrompt.selected_candidates?.length
              ? ` · 선택한 후보 ${instructionPrompt.selected_candidates.length}개`
              : " · 후보 미선택"}{" "}
            <button
              type="button"
              className="segmentation-link-button"
              onClick={() => setFrameIndex(instructionPrompt.frame_index)}
            >
              그 프레임으로 이동
            </button>
            <span className="block text-slate-400">
              이 객체는 모든 프레임에 적용됩니다. 다른 프레임의 샘플은 탐지
              프레임부터 추적해 보여줍니다.
            </span>
          </p>
        )}
      {candidateBusy && candidateJob && !isTerminalJob(candidateJob.status) && (
        <JobProgress
          job={candidateJob}
          compact
          currentProfileId={profileId || undefined}
          onJobUpdate={onCandidateJobUpdate}
        />
      )}
      <p className="text-xs text-slate-400">
        SAM 탐지 점수는 정답 확률이 아닙니다. 여러 후보를 선택하면 하나의
        그룹으로 저장됩니다.
      </p>
      {candidatesShown &&
        candidateSample?.candidates.map((candidate) => {
          const id = candidate.candidate_id;
          const label = candidateLabel(id, objectNames, candidate.object_id);
          const photo = contextPhotos[id];
          return (
            <label
              key={id}
              className="segmentation-instruction-candidate"
              data-candidate={id}
              data-pointed={candidatePointer?.id === id || undefined}
              onPointerEnter={() => setCandidatePointer({ id, from: "list" })}
              onPointerLeave={(event) => {
                // Back to the row the keyboard is on, if any.
                const focused = event.currentTarget.parentElement
                  ?.querySelector<HTMLElement>(
                    ".segmentation-instruction-candidate:has(input:focus-visible)",
                  )
                  ?.getAttribute("data-candidate");
                setCandidatePointer(
                  focused ? { id: focused, from: "list" } : null,
                );
              }}
            >
              <input
                type="checkbox"
                checked={
                  !!instructionPrompt.selected_candidates?.some(
                    (r) => r.candidate_id === id,
                  )
                }
                onChange={(event) => chooseCandidate(id, event.target.checked)}
                onFocus={() => setCandidatePointer({ id, from: "list" })}
                onBlur={() => setCandidatePointer(null)}
              />
              {/* eslint-disable-next-line @next/next/no-img-element -- drawn from the frame on screen, or the authenticated mask */}
              <img
                width={CONTEXT_PHOTO}
                alt={photo ? `${label} · 주변 포함` : label}
                data-photo={photo ? "" : undefined}
                src={
                  photo ??
                  sampleArtifactUrl(
                    candidateSample.sample_id,
                    candidate.artifact_name,
                    profileId,
                  )
                }
              />
              <span>
                {label} · SAM{" "}
                {candidate.detection_score?.toFixed(2) ?? "점수 없음"}
                {candidate.manually_refined ? " · 수동 보정됨" : ""}
                {candidateSample.candidates.filter(
                  (item) => item.object_id === objectId,
                ).length === 1
                  ? " · 유일한 후보"
                  : ""}
              </span>
            </label>
          );
        })}
      <button
        className="workbench-button"
        onClick={() =>
          editInstruction((current) => ({
            ...current,
            text: "",
            selected_candidates: [],
          }))
        }
      >
        현재 지시 삭제
      </button>
    </div>
  );
}
