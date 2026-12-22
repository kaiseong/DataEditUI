"use client";

import {
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  confirmSegmentationAnchor,
  createSegmentationSample,
  type ConfirmedSegmentationObject,
  type SegmentationSampleResult,
  type SegmentationScope,
  type SegmentationSelection,
  type SegmentationWorkspace,
} from "@/lib/segmentation-api";
import {
  anchorObject,
  hasSegmentationGuidance,
  objectsFromDraft,
  sampleInputSignature,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import { cancelJob, type Job, type Profile } from "@/lib/workbench-api";
import type { PersistObjects } from "./editor-support";
import {
  errorText,
  jobMessage,
  pollRetryNotice,
  showFailure,
  waitForJob,
} from "./support";

/**
 * The current frame's sample: its job and result, dropped when the frame or
 * the draft changes, and saving an object's sample mask as its confirmed mask.
 * A sample runs on what is on screen: the saved objects with the open
 * object's unsaved edit (a sample saves nothing). A confirm keeps the sample
 * and the open object: the other objects can be confirmed from it too.
 */
export function useEditorSample({
  currentProfile,
  openProfileDialog,
  draft,
  frameIndex,
  workspace,
  savingObject,
  setMessage,
  setShownFailure,
  datasetId,
  episodeIndex,
  videoKey,
  selection,
  scope,
  mountedRef,
  objectList,
  setDraft,
  carriedNames,
  persistObjects,
  forgetStoredEdit,
  objectId,
  objectName,
  editingObject,
  setEditingObject,
  onObjectSaved,
}: {
  currentProfile: Profile | null;
  openProfileDialog: () => void;
  draft: SegmentationDraft;
  frameIndex: number;
  workspace: SegmentationWorkspace | null;
  savingObject: boolean;
  setMessage: Dispatch<SetStateAction<string | null>>;
  setShownFailure: Dispatch<SetStateAction<string | null>>;
  datasetId: string;
  episodeIndex: number;
  videoKey: string;
  selection: SegmentationSelection | null;
  scope: SegmentationScope;
  mountedRef: RefObject<boolean>;
  objectList: ConfirmedSegmentationObject[];
  setDraft: Dispatch<SetStateAction<SegmentationDraft>>;
  carriedNames: Record<number, string>;
  persistObjects: PersistObjects;
  forgetStoredEdit: (id: number) => void;
  objectId: number;
  objectName: string;
  editingObject: boolean;
  setEditingObject: Dispatch<SetStateAction<boolean>>;
  onObjectSaved?: (object: ConfirmedSegmentationObject) => void;
}) {
  const [sample, setSample] = useState<SegmentationSampleResult | null>(null);
  const [confirmingAnchor, setConfirmingAnchor] = useState<number | null>(null);
  // Objects confirmed from the sample on screen.
  const [confirmedIds, setConfirmedIds] = useState<number[]>([]);
  // Set while a confirm runs: its own draft changes keep the sample.
  const confirmHold = useRef(false);
  const shownView = useRef("");
  // What the sample on screen (or being made) was made from: a draft change
  // that leaves it the same (a save of that edit) keeps the sample.
  const sampleInput = useRef<string | null>(null);
  const [sampleJob, setSampleJob] = useState<Job | null>(null);
  // The view the person chose for the sample on screen; null until then: the
  // editor shows the placement's default (defaultSampleView).
  const [sampleView, setSampleView] = useState<string | null>(null);
  const sampleGeneration = useRef(0);
  // The generation of the sample being made (request and job), or null: a
  // press meanwhile sends nothing and the button shows it is busy.
  const samplingRef = useRef<number | null>(null);
  const [sampling, setSampling] = useState(false);
  const sampleJobRef = useRef<Job | null>(null);
  useEffect(() => {
    sampleJobRef.current = sampleJob;
  }, [sampleJob]);
  const profileId = currentProfile?.id;
  // A sample of another frame or draft is dropped; one still waiting in the
  // GPU queue is cancelled so it does not delay the next one. The server
  // cancels it only if it still waits: one started since the last poll runs on.
  // A confirm's own draft changes (the anchor, then the saved objects) keep
  // it: the sample is what the confirmed mask came from, and the other
  // objects can be confirmed from it as well.
  useEffect(() => {
    const view = `${frameIndex}:${profileId ?? ""}`;
    const sameView = shownView.current === view;
    shownView.current = view;
    if (sameView && confirmHold.current) return;
    if (
      sameView &&
      sampleInput.current !== null &&
      sampleInput.current === sampleInputSignature(draft)
    )
      return;
    sampleInput.current = null;
    setConfirmedIds([]);
    sampleGeneration.current += 1;
    const waiting = sampleJobRef.current;
    if (waiting?.status === "queued" && waiting.profile_id === profileId)
      void cancelJob(waiting.id, waiting.profile_id, {
        onlyQueued: true,
      }).catch(() => undefined);
    sampleJobRef.current = null;
    samplingRef.current = null;
    setSampling(false);
    setSample(null);
    setSampleJob(null);
  }, [draft, frameIndex, profileId]);
  // After the effect above (effects run in order): the confirm's last draft
  // change has been seen once it is over.
  useEffect(() => {
    if (confirmingAnchor === null) confirmHold.current = false;
  }, [confirmingAnchor]);

  async function generateSample() {
    if (samplingRef.current !== null) return;
    if (!workspace || workspace.stale || savingObject) return;
    if (!currentProfile) {
      openProfileDialog();
      return;
    }
    if (!hasSegmentationGuidance(draft)) {
      setMessage("객체에 Instruction·Point·Box·Brush 지시를 추가하세요.");
      return;
    }
    const generation = ++sampleGeneration.current;
    samplingRef.current = generation;
    setSampling(true);
    sampleInput.current = sampleInputSignature(draft);
    setConfirmedIds([]);
    const { selected_candidate_ids: _ids, ...guidance } = draft;
    void _ids;
    try {
      const job = await createSegmentationSample(
        currentProfile.id,
        crypto.randomUUID(),
        {
          ...guidance,
          dataset_id: datasetId,
          episode_index: episodeIndex,
          video_key: videoKey,
          frame_index: frameIndex,
          frame_token: selection?.frame_token ?? scope.frame_token,
        },
      );
      const finished = await waitForJob(job, {
        onUpdate: setSampleJob,
        isCurrent: () =>
          mountedRef.current && sampleGeneration.current === generation,
        onRetry: pollRetryNotice(setMessage),
      });
      if (!finished) return;
      if (
        finished.status === "succeeded" &&
        finished.result?.result_type === "segmentation.sample"
      ) {
        setSample(finished.result as unknown as SegmentationSampleResult);
        setSampleView(null);
      } else if (finished.status === "failed")
        showFailure(
          `현재 프레임 샘플 ${jobMessage(finished)}`,
          setMessage,
          setShownFailure,
        );
      else setMessage(`현재 프레임 샘플 ${jobMessage(finished)}`);
    } catch (error) {
      if (mountedRef.current && sampleGeneration.current === generation)
        showFailure(errorText(error), setMessage, setShownFailure);
    } finally {
      if (samplingRef.current === generation) {
        samplingRef.current = null;
        if (mountedRef.current) setSampling(false);
      }
    }
  }

  /** Save an object's sample mask as its confirmed mask on this frame. */
  async function confirmAnchor(id: number) {
    if (!currentProfile || !sample || !workspace || confirmingAnchor !== null)
      return;
    confirmHold.current = true;
    setConfirmingAnchor(id);
    try {
      const anchor = await confirmSegmentationAnchor(
        sample.sample_id,
        currentProfile.id,
        id,
      );
      if (!mountedRef.current) return;
      const objectTarget =
        objectList.find((o) => o.object_id === id)?.target ??
        draft.prompts.find((p) => (p.object_id ?? 1) === id)?.target ??
        "protect";
      const next = anchorObject(
        draft,
        id,
        objectTarget,
        anchor.frame_index,
        anchor.mask_sha256,
      );
      // The open object's name as typed: it is saved with the rest of its
      // edit below.
      const objects = objectsFromDraft(
        next,
        workspace.objects,
        carriedNames,
      ).map((item) =>
        editingObject && item.object_id === objectId && objectName.trim()
          ? { ...item, name: objectName.trim() }
          : item,
      );
      setDraft(next);
      const wasEditing = editingObject;
      if (await persistObjects(objects)) {
        // The object being edited was saved with it, and stays open.
        forgetStoredEdit(objectId);
        if (wasEditing) setEditingObject(true);
        setConfirmedIds((current) => [...current, id]);
        const item = objects.find((o) => o.object_id === id);
        if (item) onObjectSaved?.(item);
      }
    } catch (error) {
      if (mountedRef.current)
        showFailure(errorText(error), setMessage, setShownFailure);
    } finally {
      if (mountedRef.current) setConfirmingAnchor(null);
    }
  }

  return {
    sample,
    sampleJob,
    setSampleJob,
    sampling,
    sampleView,
    setSampleView,
    confirmingAnchor,
    confirmedIds,
    generateSample,
    confirmAnchor,
  };
}
