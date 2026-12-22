"use client";

import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  createSegmentationSample,
  type SegmentationPrompt,
  type SegmentationSampleResult,
  type SegmentationScope,
  type SegmentationSelection,
  type SegmentationTarget,
} from "@/lib/segmentation-api";
import {
  candidateGuidance,
  candidateGuidanceSignature,
  emptySegmentationDraft,
  moveSemanticPromptToFrame,
  updateSemanticPrompt,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import { cancelJob, type Job, type Profile } from "@/lib/workbench-api";
import type { EditDraft } from "./editor-support";
import { doneNotice } from "./use-notice-placement";
import {
  candidateLabel,
  errorText,
  failedJobText,
  keepSampleResult,
  pollRetryNotice,
  showFailure,
  waitForJob,
} from "./support";

/**
 * Returns `findCandidates` (detect the Instruction's candidates on this frame)
 * and `cancelCandidates`. A search belongs to the object open when it
 * started: opening another object (or closing it) ends it, and a request
 * that fails, is cancelled or is aborted always ends the busy state.
 */
export function useEditorCandidates({
  currentProfile,
  instructionPrompt,
  candidateBusy,
  frameIndex,
  objectName,
  candidateGeneration,
  setCandidateBusy,
  setCandidateSample,
  draft,
  objectId,
  target,
  editDraft,
  datasetId,
  episodeIndex,
  videoKey,
  selection,
  scope,
  candidateJob,
  setCandidateJob,
  mountedRef,
  setMessage,
  objectNames,
  setShownFailure,
  editingObject,
}: {
  currentProfile: Profile | null;
  instructionPrompt: SegmentationPrompt;
  candidateBusy: boolean;
  frameIndex: number;
  objectName: string;
  candidateGeneration: RefObject<number>;
  setCandidateBusy: Dispatch<SetStateAction<boolean>>;
  setCandidateSample: Dispatch<SetStateAction<SegmentationSampleResult | null>>;
  draft: SegmentationDraft;
  objectId: number;
  target: SegmentationTarget;
  editDraft: EditDraft;
  datasetId: string;
  episodeIndex: number;
  videoKey: string;
  selection: SegmentationSelection | null;
  scope: SegmentationScope;
  candidateJob: Job | null;
  setCandidateJob: Dispatch<SetStateAction<Job | null>>;
  mountedRef: RefObject<boolean>;
  setMessage: Dispatch<SetStateAction<string | null>>;
  objectNames: Record<number, string>;
  setShownFailure: Dispatch<SetStateAction<string | null>>;
  editingObject: boolean;
}) {
  // The running search's request (aborted when it ends early) and job.
  const requestRef = useRef<AbortController | null>(null);
  const jobRef = useRef<Job | null>(null);
  useEffect(() => {
    jobRef.current = candidateJob;
  }, [candidateJob]);

  /** Stop waiting for the running search; one still queued is cancelled. */
  const stopSearch = useCallback(() => {
    requestRef.current?.abort();
    requestRef.current = null;
    const job = jobRef.current;
    jobRef.current = null;
    if (job?.status === "queued")
      void cancelJob(job.id, job.profile_id, { onlyQueued: true }).catch(
        () => undefined,
      );
    setCandidateBusy(false);
  }, [setCandidateBusy]);

  // Another object opened (or none: 취소, a save, a rebind): its search is
  // not this object's. The search is left (a late answer or the aborted
  // request says nothing), the request stops and the button is free again.
  // (Its own count: `candidateGeneration` also guards the opened object's
  // sample, which must not be dropped here.)
  const searchRun = useRef(0);
  useEffect(
    () => () => {
      ++searchRun.current;
      stopSearch();
    },
    [objectId, editingObject, stopSearch],
  );

  /** The person cancels the search (no answer yet, or still waiting). */
  function cancelCandidates() {
    ++candidateGeneration.current;
    stopSearch();
    setMessage(doneNotice("후보 탐지를 취소했습니다."));
  }

  async function findCandidates() {
    if (!currentProfile || !instructionPrompt.text.trim() || candidateBusy)
      return;
    const chosen = instructionPrompt.selected_candidates?.length ?? 0;
    if (
      chosen &&
      instructionPrompt.frame_index !== frameIndex &&
      !window.confirm(
        `${objectName}은(는) 프레임 ${instructionPrompt.frame_index}에서 후보 ${chosen}개로 지정돼 있습니다.\n` +
          "여기서 다시 탐지하면 기존 지정이 이 프레임의 후보로 대체됩니다.\n\n" +
          "나중에 화면에 들어오는 다른 부위(예: 로봇 몸체)를 함께 남기려면 취소한 뒤 " +
          "'+ 객체 추가'로 새 객체를 만들어 그 프레임에서 후보를 찾으세요.\n\n기존 지정을 대체할까요?",
      )
    )
      return;
    const generation = ++candidateGeneration.current;
    const run = ++searchRun.current;
    const current = () =>
      mountedRef.current &&
      generation === candidateGeneration.current &&
      run === searchRun.current;
    requestRef.current?.abort();
    const request = new AbortController();
    requestRef.current = request;
    jobRef.current = null;
    setCandidateJob(null);
    setCandidateBusy(true);
    setCandidateSample(null);
    // Detecting on this frame makes it the object's detection frame.
    const moved = moveSemanticPromptToFrame(
      draft,
      objectId,
      target,
      frameIndex,
    );
    editDraft((current) =>
      moveSemanticPromptToFrame(current, objectId, target, frameIndex),
    );
    const signature = candidateGuidanceSignature(moved, objectId, frameIndex);
    try {
      let job = await createSegmentationSample(
        currentProfile.id,
        crypto.randomUUID(),
        {
          ...emptySegmentationDraft(),
          dataset_id: datasetId,
          episode_index: episodeIndex,
          video_key: videoKey,
          frame_index: frameIndex,
          frame_token: selection?.frame_token ?? scope.frame_token,
          ...candidateGuidance(moved, objectId, frameIndex),
        },
        request.signal,
      );
      if (!current()) return;
      jobRef.current = job;
      setCandidateJob(job);
      const finished = await waitForJob(job, {
        onUpdate: setCandidateJob,
        isCurrent: current,
        onRetry: pollRetryNotice(setMessage),
      });
      if (!finished) return;
      job = finished;
      if (!current()) return;
      if (job.status === "cancelled") {
        setMessage(doneNotice("후보 탐지를 취소했습니다."));
        return;
      }
      if (job.status !== "succeeded")
        throw new Error(
          `후보 탐지 실패: ${job.status === "interrupted" ? "작업이 중단되었습니다. 다시 실행하세요." : failedJobText(job)}`,
        );
      const result = job.result as unknown as SegmentationSampleResult;
      keepSampleResult(result);
      setCandidateSample({ ...result, selection_signature: signature });
      const [only, ...others] = result.candidates.filter(
        (item) => item.object_id === objectId,
      );
      if (only && !others.length) {
        // A single detected object needs no manual choice; it stays visible
        // and can be unchecked.
        editDraft((current) =>
          updateSemanticPrompt(current, objectId, target, frameIndex, (p) => ({
            ...p,
            selected_candidates: [
              { sample_id: result.sample_id, candidate_id: only.candidate_id },
            ],
          })),
        );
        setMessage(
          `후보가 하나라 자동으로 선택했습니다 (${candidateLabel(only.candidate_id, objectNames, only.object_id)}). 맞는지 확인하세요.`,
        );
      }
    } catch (error) {
      // A cancelled or left search says nothing more; neither does its own
      // aborted request.
      if (current() && !request.signal.aborted)
        showFailure(errorText(error), setMessage, setShownFailure);
    } finally {
      // Only this search's own end frees the button (a newer one may run).
      if (current()) {
        requestRef.current = null;
        setCandidateBusy(false);
      }
    }
  }

  return { findCandidates, cancelCandidates };
}
