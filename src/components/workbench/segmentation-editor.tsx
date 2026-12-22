"use client";

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import { LuCircleAlert, LuInfo, LuX } from "react-icons/lu";
import { useProfile } from "./profile-context";
import { EpisodeVideos, type VideoSeek } from "./segmentation/episode-videos";
import { ExportPanel } from "./segmentation/export-panel";
import { FrameCanvas } from "./segmentation/frame-canvas";
import {
  useCandidateShapes,
  useContextPhotos,
  type CandidateMark,
  type CandidatePointer,
} from "./segmentation/candidate-overlay";
import type { SampleFill } from "./segmentation/sample-fills";
import {
  FrameTimeline,
  type TimelineHints,
} from "./segmentation/frame-timeline";
import { InstructionPanel } from "./segmentation/instruction-panel";
import { LabelingPanel } from "./segmentation/labeling-panel";
import { MemberPicker } from "./segmentation/member-picker";
import {
  ObjectChips,
  isRobotBodyObject,
  type ImportableObject,
  type RebindCheck,
} from "./segmentation/object-chips";
import {
  emptyEditHistory,
  historyShortcut,
  recordEdit,
  redoEdit,
  undoEdit,
  type EditHistory,
} from "./segmentation/edit-history";
import { EditorApplySection } from "./segmentation/editor-apply-section";
import {
  EditorObjectButtons,
  EditorSaveBar,
} from "./segmentation/editor-object-buttons";
import {
  EditorObjectAdvanced,
  EditorObjectFields,
} from "./segmentation/editor-object-fields";
import { EditorPanelTabs } from "./segmentation/editor-panel-tabs";
import { EditorRecoveryNotices } from "./segmentation/editor-recovery-notices";
import {
  EditorSampleButton,
  EditorSampleControls,
} from "./segmentation/editor-sample-controls";
import { EditorSetupNotices } from "./segmentation/editor-setup-notices";
import { SampleBesidePicture } from "./segmentation/sample-result";
import { EditorSharedResult } from "./segmentation/editor-shared-result";
import { EditorSourceFields } from "./segmentation/editor-source-fields";
import {
  DISCARD_EDIT,
  askRebind,
  newObjectEdited,
  unsavedStoredEdits,
} from "./segmentation/editor-support";
import { useEditorCandidates } from "./segmentation/editor-use-candidates";
import { useEditorObjectActions } from "./segmentation/editor-use-object-actions";
import { useEditorPointer } from "./segmentation/editor-use-pointer";
import { useEditorReviewActions } from "./segmentation/editor-use-review-actions";
import { useEditorSample } from "./segmentation/editor-use-sample";
import { useEditorSharedApply } from "./segmentation/editor-use-shared-apply";
import { useEditorStoredEdit } from "./segmentation/editor-use-stored-edit";
import { useEditorWorkspaceActions } from "./segmentation/editor-use-workspace-actions";
import { LeaveDialog } from "./segmentation/leave-dialog";
import type { SharedApply } from "./segmentation/shared-apply";
import { useFrameColumnEnd } from "./segmentation/use-frame-column-end";
import {
  defaultSampleView,
  useSampleBeside,
} from "./segmentation/use-sample-beside";
import {
  useLineClearOfRows,
  useNoticeTimeout,
  useSideBySide,
} from "./segmentation/use-notice-placement";
import { useFrameSelection } from "./segmentation/use-frame-selection";
import { useUnsavedEditGuard } from "./segmentation/use-unsaved-edit-guard";
import {
  BACKGROUND_TYPES,
  MAX_BACKGROUND_BYTES,
  errorText,
  frameStepShortcut,
  objectDisplayNames,
  showFailure,
  readRawBase64,
  type EditorPanel,
  type Tool,
  type WorkspaceConflict,
} from "./segmentation/support";
import type { Job } from "@/lib/workbench-api";
import {
  cameraLabel,
  candidateGuidanceSignature,
  candidateInstructionSignature,
  instructionSignatureOf,
  objectTracking,
  isEngineObject,
  isKeepModelObject,
  confirmedObjectDraft,
  isEnginePrompt,
  objectHintFrames,
  emptySegmentationDraft,
  invalidateChangedMaskSelection,
  objectsFromDraft,
  promptFor,
  semanticPromptFor,
  updateSemanticPrompt,
  bindHintsToMember,
  unassignedHints,
  segmentationMaskSignature,
  updatePrompt,
  withObjectEdit,
  workspaceUsage,
  workspaceUsageLevel,
  type RetainedRequestKey,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import { isTypingTarget } from "@/lib/segmentation-review";
import { maskName, sampleFillIds } from "@/lib/sample-mask-fill";
import { candidateNumber } from "@/lib/candidate-shapes";
import { giveOpenedObjectName } from "@/lib/opened-object-name";
import type { StoredObjectEdit } from "@/lib/segmentation-unsaved";
import {
  getSegmentationWorkspace,
  sampleArtifactUrl,
  type SegmentationWorkspaceScope,
  type SegmentationWorkspace,
  type ConfirmedSegmentationObject,
  type SegmentationSampleResult,
  type SegmentationCapabilities,
  type SegmentationPreviewResult,
  type SegmentationScope,
  type SegmentationTarget,
} from "@/lib/segmentation-api";

type Props = {
  datasetId: string;
  datasetName: string;
  scope: SegmentationScope;
  capabilities: SegmentationCapabilities;
  initialEpisode?: number;
  initialVideoKey?: string;
  /** Read when the editor mounts only; another draft needs a new `key`. */
  initialDraft?: SegmentationDraft;
  initialPreview?: SegmentationPreviewResult | null;
  /**
   * Batch review of an edited item: its bound preview, neither shown nor
   * approvable. An apply whose mask inputs are those of `draft` (that
   * preview's own request) re-renders its masks instead of segmenting again.
   */
  reusablePreview?: {
    preview: SegmentationPreviewResult;
    draft: SegmentationDraft;
  } | null;
  workflowMode?: boolean;
  onDraftChange?: (videoKey: string, draft: SegmentationDraft) => void;
  onPreviewReady?: (preview: SegmentationPreviewResult) => Promise<void>;
  onApprove?: (preview: SegmentationPreviewResult) => Promise<void>;
  onReviewInvalidated?: () => void;
  /** An object was saved on this episode (batch review offers to share it). */
  onObjectSaved?: (object: ConfirmedSegmentationObject) => void;
  /** A workspace save revoked approvals of batch items (of any batch). */
  onBatchItemsRevoked?: () => void;
  /**
   * Batch review: asked before an output or candidate change revokes the
   * item's approval; false keeps everything as it is.
   */
  confirmReviewChange?: () => boolean;
  /** Batch review on screen: `A` approves the open preview. */
  reviewShortcuts?: boolean;
  /**
   * Batch review: the batch holds an approval for the open preview, so it
   * opens as approved (and stops being so when the approval is revoked).
   */
  approved?: boolean;
  /** One panel below every camera applies, shows results and approves. */
  sharedApply?: SharedApply;
  /**
   * Episode the initial draft was carried from (same camera). Its saved object
   * names label the carried objects until this episode saves its own.
   */
  nameSourceEpisode?: number | null;
  /** Template editing: say which objects a batch carries to other episodes. */
  showCarry?: boolean;
  /** Other cameras' objects that can be brought here as new objects. */
  importableObjects?: ImportableObject[];
  /** The objects in effect changed (other cameras offer them for import). */
  onObjectsChange?: (
    videoKey: string,
    objects: ConfirmedSegmentationObject[],
  ) => void;
  /**
   * Whether the editor is on screen (a camera tab of the workflow). Its frame
   * pictures are requested once it has been shown; the objects load at once.
   */
  active?: boolean;
  /** Bring this editor on screen (its tab), e.g. to open a result's frame. */
  onShow?: () => void;
  /**
   * The workflow's dock at the bottom of the screen, while this editor is
   * the one on screen: its message line shows there, above the workflow's
   * own. Without it the line sticks to the editor's bottom.
   */
  messageHost?: HTMLElement | null;
  /**
   * Step 1's editor on screen: while its object column stands beside the
   * frame, this receives the place for the workflow's own line in the
   * column's foot (above 저장·취소, under the editor's line), else null. The
   * editor's line then shows there too, not in `messageHost`.
   */
  noticeFoot?: Dispatch<SetStateAction<HTMLElement | null>>;
};

/**
 * Whether the editor's props stayed the same for a render. `initialDraft` is
 * read at mount only, so a new object for it (the workflow builds one each
 * render) is no change.
 */
function sameEditorProps(previous: Props, next: Props): boolean {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]) as Set<
    keyof Props
  >;
  for (const key of keys)
    if (key !== "initialDraft" && !Object.is(previous[key], next[key]))
      return false;
  return true;
}

// Hidden camera editors stay mounted: they render again only when their own
// props change, not with every render of the workflow around them.
export default memo(SegmentationEditor, sameEditorProps);

function SegmentationEditor({
  datasetId,
  datasetName,
  scope,
  capabilities,
  initialEpisode,
  initialVideoKey,
  initialDraft,
  initialPreview,
  reusablePreview,
  workflowMode = false,
  onDraftChange,
  onPreviewReady,
  onApprove,
  onReviewInvalidated,
  onObjectSaved,
  onBatchItemsRevoked,
  confirmReviewChange,
  reviewShortcuts = false,
  approved,
  sharedApply,
  nameSourceEpisode,
  showCarry = false,
  importableObjects = [],
  onObjectsChange,
  active = true,
  onShow,
  messageHost = null,
  noticeFoot,
}: Props) {
  const { currentProfile, openProfileDialog } = useProfile();
  const firstEpisode = scope.episodes[0];
  const [episodeIndex, setEpisodeIndex] = useState(
    initialEpisode ?? firstEpisode?.episode_index ?? 0,
  );
  const [videoKey, setVideoKey] = useState(
    initialVideoKey ?? scope.video_keys[0] ?? "",
  );
  const [frameIndex, setFrameIndex] = useState(0);
  const [frameAspect, setFrameAspect] = useState(16 / 9);
  const [objectId, setObjectId] = useState(1);
  const [tool, setTool] = useState<Tool>("positive");
  const [brushRadius, setBrushRadius] = useState(0.025);
  const [brushOperation, setBrushOperation] = useState<"add" | "erase">("add");
  const edgeMarginHelpId = useId();
  const [draft, setDraft] = useState<SegmentationDraft>(
    initialDraft ?? emptySegmentationDraft,
  );
  const initialDraftRef = useRef(initialDraft);
  const initialPreviewRef = useRef(initialPreview);
  const nameSourceRef = useRef(nameSourceEpisode);
  const [carriedNames, setCarriedNames] = useState<Record<number, string>>({});
  const [candidateSample, setCandidateSample] =
    useState<SegmentationSampleResult | null>(null);
  const [candidateBusy, setCandidateBusy] = useState(false);
  const [candidateJob, setCandidateJob] = useState<Job | null>(null);
  // The candidate pointed at in the list or on the frame.
  const [candidatePointer, setCandidatePointer] =
    useState<CandidatePointer>(null);
  // Member a group correction refines. A single candidate needs no choice:
  // its corrections stay unassigned and bind to it at inference.
  const [chosenMember, setChosenMember] = useState("");
  const [memberAttention, setMemberAttention] = useState(0);
  const memberPickerRef = useRef<HTMLDivElement>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const candidateGeneration = useRef(0);
  const [confirmed, setConfirmed] = useState<SegmentationDraft>(
    initialDraft ?? emptySegmentationDraft,
  );
  const [workspace, setWorkspace] = useState<SegmentationWorkspace | null>(
    null,
  );
  const [savingObject, setSavingObject] = useState(false);
  const [objectName, setObjectName] = useState("객체 1");
  // The name the editor itself gave the object it opened (the default, a
  // name carried from the template's episode, this video's own saved name):
  // while the field still holds it, a better source may replace it; once
  // the person typed, nothing does. This video's saved name is the last
  // word, whichever answer arrives first.
  const objectNameRef = useRef(objectName);
  const givenNameRef = useRef("객체 1");
  const ownNameGivenRef = useRef(false);
  const giveOpenedName = (name: string, own: boolean) => {
    const next = giveOpenedObjectName(
      {
        current: objectNameRef.current,
        given: givenNameRef.current,
        ownGiven: ownNameGivenRef.current,
      },
      name,
      own,
    );
    if (!next) return;
    ownNameGivenRef.current = next.ownGiven;
    givenNameRef.current = next.given;
    objectNameRef.current = next.current;
    setObjectName(next.current);
  };
  const giveOpenedNameRef = useRef(giveOpenedName);
  useEffect(() => {
    objectNameRef.current = objectName;
    giveOpenedNameRef.current = giveOpenedName;
  });
  const [editingObject, setEditingObject] = useState(true);
  const [objectTargets, setObjectTargets] = useState<
    Record<number, SegmentationTarget>
  >({});
  const target: SegmentationTarget =
    objectTargets[objectId] ??
    draft.prompts.find((item) => (item.object_id ?? 1) === objectId)?.target ??
    draft.corrections.find((item) => (item.object_id ?? 1) === objectId)
      ?.target ??
    "protect";
  // A fixed object's region is its Labeling Box (the engine requires one).
  const fixedWithoutBox =
    objectTracking(draft, objectId) === "fixed" &&
    !draft.prompts.some(
      (item) => (item.object_id ?? 1) === objectId && item.box !== null,
    );
  // Objects in effect = the confirmed draft. In batch review this includes
  // the template's objects even before this episode has a saved workspace.
  const objectList = objectsFromDraft(
    confirmed,
    workspace?.objects,
    carriedNames,
  );
  // An unsaved edit: the open object's hints, its new name, or (a new
  // object, none of its own hints yet) a name or kind other than it opened
  // with.
  const dirty =
    (editingObject &&
      (!!workspace?.objects.find(
        (o) => o.object_id === objectId && o.name !== objectName,
      ) ||
        newObjectEdited(
          objectList.some((o) => o.object_id === objectId),
          objectId,
          objectName,
          target,
          carriedNames[objectId],
        ))) ||
    JSON.stringify(draft.prompts) !== JSON.stringify(confirmed.prompts) ||
    JSON.stringify(draft.corrections) !== JSON.stringify(confirmed.corrections);
  const usedObjectIds = new Set([
    objectId,
    ...Object.keys(objectTargets).map(Number),
    ...(workspace?.objects.map((item) => item.object_id) ?? []),
    ...objectList.map((item) => item.object_id),
    ...draft.prompts.map((item) => item.object_id ?? 1),
    ...draft.corrections.map((item) => item.object_id ?? 1),
  ]);
  const newObjectId = Array.from({ length: 32 }, (_, index) => index + 1).find(
    (id) => !usedObjectIds.has(id),
  );
  const [backgroundName, setBackgroundName] = useState("");
  const [panel, setPanel] = useState<EditorPanel>("instruction");
  // A robot body object has no SAM hints; the dataset-level robot body switch
  // (segmentation workflow) saves and removes it, so here it is read only.
  // A keep-model object (a trained YOLO's prediction) is read only the same way.
  const robotObject = isEngineObject(draft, objectId);
  const keepObject = isKeepModelObject(draft, objectId);
  // What a save sends (the saved objects with the one being edited as it is
  // now) against the server's limits for this episode camera.
  const editedObjects = editingObject
    ? [
        ...objectList.filter((o) => o.object_id !== objectId),
        {
          object_id: objectId,
          name: objectName.trim(),
          target,
          prompts: draft.prompts.filter((p) => (p.object_id ?? 1) === objectId),
          corrections: draft.corrections.filter(
            (p) => (p.object_id ?? 1) === objectId,
          ),
        },
      ]
    : objectList;
  const usage = workspaceUsage(editedObjects);
  const usageLevel = workspaceUsageLevel(usage);
  // The saved object on screen, unless it is the robot body (one per camera).
  const copyableObject = objectList.find(
    (item) => item.object_id === objectId && !isRobotBodyObject(item),
  );
  // Shown as "이름(번호)" wherever a result or a candidate names an object;
  // an unnamed object shows its Instruction words instead.
  const objectNames = objectDisplayNames(editedObjects);
  const savedRobotObject = objectList.find(isRobotBodyObject) ?? null;
  const savedRobotRef =
    savedRobotObject?.prompts.find((p) => p.source === "robot_body")?.robot ??
    null;
  const [pointRadius, setPointRadius] = useState(6);
  const [boxPreview, setBoxPreview] = useState<
    [number, number, number, number] | null
  >(null);
  const [message, setMessage] = useState<string | null>(null);
  // The last failure shown: the line is an alert while it shows it.
  const [shownFailure, setShownFailure] = useState<string | null>(null);
  // 되돌리기 of the object being edited (this browser only). It starts over
  // whenever the saved objects or the edited object change (not when only
  // the output settings do).
  const [history, setHistory] =
    useState<EditHistory<SegmentationDraft>>(emptyEditHistory);
  const draftRef = useRef(draft);
  useLayoutEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  const dragPointRef = useRef<number | null>(null);
  // The saved objects could not be read: the chips say so, not "loading".
  const [workspaceLoadFailed, setWorkspaceLoadFailed] = useState(false);
  const [saveConflict, setSaveConflict] = useState<WorkspaceConflict | null>(
    null,
  );
  const [rebindCheck, setRebindCheck] = useState<RebindCheck | null>(null);
  const [rebinding, setRebinding] = useState(false);
  /** Unsaved edits this browser kept for this episode camera (null until read). */
  const [storedEdits, setStoredEdits] = useState<StoredObjectEdit[] | null>(
    null,
  );
  const [deletedObject, setDeletedObject] =
    useState<ConfirmedSegmentationObject | null>(null);
  const workspaceScope = useMemo<SegmentationWorkspaceScope | null>(
    () =>
      currentProfile
        ? {
            profile_id: currentProfile.id,
            dataset_id: datasetId,
            episode_index: episodeIndex,
            video_key: videoKey,
          }
        : null,
    [currentProfile, datasetId, episodeIndex, videoKey],
  );
  // Step-1 editors remember their last applied result in this browser; a
  // batch item's result belongs to the batch.
  const remembersResultRef = useRef(
    !initialPreview && !reusablePreview && !onApprove,
  );
  // Preview/approval feedback; shown in the shared panel when there is one.
  const [applyMessage, setApplyMessage] = useState<string | null>(null);
  // The shared panel's last failure: shown as one while it is shown.
  const [applyFailure, setApplyFailure] = useState<string | null>(null);
  const sayApply = sharedApply ? setApplyMessage : setMessage;
  /** An apply or approval that failed, said where `sayApply` speaks. */
  const sayApplyFailure = (text: string) =>
    sharedApply
      ? showFailure(text, setApplyMessage, setApplyFailure)
      : showFailure(text, setMessage, setShownFailure);
  // A camera tab not opened yet asks for no frame pictures (or selection).
  const [framesOpened, setFramesOpened] = useState(active);
  useEffect(() => {
    if (active) setFramesOpened(true);
  }, [active]);
  // A selection or frame picture that did not load is a failure.
  const sayFrameFailure = useCallback(
    (text: string) => showFailure(text, setMessage, setShownFailure),
    [],
  );
  const {
    selection,
    selectionLoading,
    frameSource,
    shownFrame,
    frameLoading,
    loadError,
    setSelectionAttempt,
  } = useFrameSelection({
    datasetId,
    episodeIndex,
    videoKey,
    frameIndex,
    scope,
    setFrameIndex,
    setMessage,
    onFailure: sayFrameFailure,
    enabled: framesOpened,
  });
  const [previewJob, setPreviewJob] = useState<Job | null>(null);
  const [preview, setPreview] = useState<SegmentationPreviewResult | null>(
    initialPreview ?? null,
  );
  /**
   * The last applied result stays on screen after an object or output change
   * clears `preview`, so the frames that need fixing can still be found. It is
   * display-only: approval and export follow `preview` alone.
   */
  const [lastApplied, setLastApplied] = useState<{
    preview: SegmentationPreviewResult;
    renderMode: SegmentationDraft["render_mode"];
  } | null>(
    initialPreview
      ? { preview: initialPreview, renderMode: initialDraft?.render_mode }
      : null,
  );
  const [approvalToken, setApprovalToken] = useState<string | null>(
    approved ? "batch-approved" : null,
  );
  // The batch's approval follows the item: given back on reopen, cleared when revoked.
  useEffect(() => {
    if (approved === undefined) return;
    setApprovalToken((current) =>
      approved
        ? (current ?? "batch-approved")
        : current === "batch-approved"
          ? null
          : current,
    );
  }, [approved]);
  const [outputName, setOutputName] = useState(`${datasetName}-augmented`);
  const [exportJob, setExportJob] = useState<Job | null>(null);
  const [recomputeStatistics, setRecomputeStatistics] = useState(false);
  const [cacheSource, setCacheSource] = useState<{
    preview: SegmentationPreviewResult;
    signature: string;
  } | null>(
    initialPreview
      ? {
          preview: initialPreview,
          signature: segmentationMaskSignature(
            initialDraft ?? emptySegmentationDraft(),
          ),
        }
      : reusablePreview
        ? {
            preview: reusablePreview.preview,
            signature: segmentationMaskSignature(reusablePreview.draft),
          }
        : null,
  );
  const generationRef = useRef(0);
  const draftRevisionRef = useRef(0);
  const backgroundReadGenerationRef = useRef(0);
  const previewRequestKeyRef = useRef<RetainedRequestKey | null>(null);
  const exportRequestKeyRef = useRef<RetainedRequestKey | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    onDraftChange?.(videoKey, confirmed);
  }, [confirmed, videoKey, onDraftChange]);

  const episode =
    scope.episodes.find((item) => item.episode_index === episodeIndex) ??
    firstEpisode;
  // Before the selection arrives (a tab not opened yet) a result knows the
  // episode's length too.
  const maxFrame = Math.max(
    0,
    (selection?.length ||
      episode?.length ||
      (preview ?? lastApplied?.preview)?.frame_count ||
      1) - 1,
  );
  const scrollPendingRef = useRef(false);
  /**
   * Show `frame` here (from a result); a camera tab that is not on screen
   * comes on screen first. `scroll` also brings the frame into view.
   */
  const showFrame = (frame: number, scroll = false) => {
    setFrameIndex(Math.min(maxFrame, Math.max(0, frame)));
    if (active) {
      if (scroll)
        timelineRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
      return;
    }
    scrollPendingRef.current = scroll;
    onShow?.();
  };
  const editFrame = (frame: number) => showFrame(frame, true);
  // A review signal moves the source frame and the result videos together.
  const [videoSeek, setVideoSeek] = useState<
    (VideoSeek & { previewId: string }) | null
  >(null);
  const signalFrame = (frame: number) => {
    showFrame(frame);
    const shownId = (preview ?? lastApplied?.preview)?.preview_id;
    if (shownId)
      setVideoSeek((current) => ({
        frame: Math.min(maxFrame, Math.max(0, frame)),
        serial: (current?.serial ?? 0) + 1,
        previewId: shownId,
      }));
  };
  useEffect(() => {
    if (!active || !scrollPendingRef.current) return;
    scrollPendingRef.current = false;
    timelineRef.current?.scrollIntoView({
      behavior: "smooth",
      block: "center",
    });
  }, [active]);
  // One Instruction per object, shown on every frame; candidates belong to
  // the frame it was detected on.
  const instructionPrompt = semanticPromptFor(
    draft,
    objectId,
    target,
    frameIndex,
  );
  const memberIds = (instructionPrompt.selected_candidates ?? []).map(
    (ref) => ref.candidate_id,
  );
  const memberCandidate =
    memberIds.length > 1 && memberIds.includes(chosenMember)
      ? chosenMember
      : "";
  const memberRequired = memberIds.length > 1 && !memberCandidate;
  const prompt = useMemo(
    () =>
      promptFor(
        draft,
        frameIndex,
        target,
        objectId,
        memberCandidate || undefined,
      ),
    [draft, frameIndex, target, objectId, memberCandidate],
  );
  const corrections = draft.corrections.filter(
    (item) =>
      item.frame_index === frameIndex &&
      item.target === target &&
      (item.object_id ?? 1) === objectId &&
      (item.member_candidate_id ?? "") === memberCandidate,
  );
  const canUseCachedMask =
    cacheSource?.signature === segmentationMaskSignature(confirmed);
  const manualOnly =
    draft.mode === "protect_foreground" &&
    draft.prompts.length === 0 &&
    (draft.manual_regions?.length ?? 0) > 0;
  const canGenerate = capabilities.configured || canUseCachedMask || manualOnly;

  const invalidateReview = useCallback(() => {
    generationRef.current += 1;
    draftRevisionRef.current += 1;
    previewRequestKeyRef.current = null;
    exportRequestKeyRef.current = null;
    setPreviewJob(null);
    setPreview(null);
    setApprovalToken(null);
    setExportJob(null);
    onReviewInvalidated?.();
  }, [onReviewInvalidated]);

  /**
   * Edit the object being edited. Each call is one 되돌리기 step; calls with
   * the same `group` (one brush stroke, one point drag, typing in one field)
   * join the step they started.
   */
  const editDraft = useCallback(
    (
      update: (current: SegmentationDraft) => SegmentationDraft,
      group: string | null = null,
    ) => {
      if (!editingObject || savingObject || !workspace || workspace.stale)
        return;
      const before = draftRef.current;
      setHistory((current) => recordEdit(current, before, group));
      setDraft((current) =>
        invalidateChangedMaskSelection(current, update(current)),
      );
    },
    [editingObject, savingObject, workspace],
  );

  useEffect(() => {
    setHistory(emptyEditHistory());
  }, [confirmed.prompts, confirmed.corrections, objectId, editingObject]);

  /** Put back the object's prompts and corrections of an undo/redo step. */
  function stepHistory(direction: "undo" | "redo") {
    if (!editingObject || savingObject || dragPointRef.current !== null) return;
    const step =
      direction === "undo"
        ? undoEdit(history, draft)
        : redoEdit(history, draft);
    if (!step) return;
    setHistory(step.history);
    setDraft((current) => withObjectEdit(current, step.value, objectId));
    const mine = (item: { object_id?: number }) =>
      (item.object_id ?? 1) === objectId;
    const restoredTarget =
      step.value.prompts.find(mine)?.target ??
      step.value.corrections.find(mine)?.target;
    if (restoredTarget)
      setObjectTargets((current) => ({
        ...current,
        [objectId]: restoredTarget,
      }));
  }

  /** Ctrl+Z / Ctrl+Shift+Z and ←/→ while the editor (not a text field) has focus. */
  function handleEditorKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    // Text fields and players keep their own keys; the leave dialog is modal.
    if (
      event.defaultPrevented ||
      heldLeave ||
      isTypingTarget(event.target) ||
      (event.target instanceof Element &&
        event.target.closest("video, audio, dialog"))
    )
      return;
    const action = historyShortcut(event);
    if (action) {
      event.preventDefault();
      stepHistory(action);
      return;
    }
    const step = frameStepShortcut(event);
    if (step === null) return;
    event.preventDefault();
    setFrameIndex((current) => Math.min(maxFrame, Math.max(0, current + step)));
  }

  const editRender = useCallback(
    (update: (current: SegmentationDraft) => SegmentationDraft) => {
      if (savingObject) return;
      if (confirmReviewChange && !confirmReviewChange()) return;
      invalidateReview();
      setDraft(update);
      setConfirmed(update);
    },
    [savingObject, invalidateReview, confirmReviewChange],
  );

  const { restoreLastResult, generatePreview, approvePreview, exportDataset } =
    useEditorReviewActions({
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
    });

  const restoreLastResultRef = useRef(restoreLastResult);
  useEffect(() => {
    restoreLastResultRef.current = restoreLastResult;
  });

  useEffect(() => {
    if (!currentProfile) return;
    const controller = new AbortController();
    setWorkspace(null);
    setWorkspaceLoadFailed(false);
    setConfirmed(initialDraftRef.current ?? emptySegmentationDraft());
    setDraft(initialDraftRef.current ?? emptySegmentationDraft());
    setObjectTargets({});
    setObjectId(1);
    setObjectName("객체 1");
    objectNameRef.current = "객체 1";
    givenNameRef.current = "객체 1";
    ownNameGivenRef.current = false;
    setEditingObject(true);
    setCarriedNames({});
    setSaveConflict(null);
    setRebindCheck(null);
    setStoredEdits(null);
    setDeletedObject(null);
    const place = {
      profile_id: currentProfile.id,
      dataset_id: datasetId,
      episode_index: episodeIndex,
      video_key: videoKey,
    };
    const source = nameSourceRef.current;
    if (source !== undefined && source !== null && source !== episodeIndex)
      void getSegmentationWorkspace(
        {
          profile_id: currentProfile.id,
          dataset_id: datasetId,
          episode_index: source,
          video_key: videoKey,
        },
        controller.signal,
      )
        .then((value) => {
          if (controller.signal.aborted || value.stale) return;
          const names = Object.fromEntries(
            value.objects.map((item) => [item.object_id, item.name]),
          );
          setCarriedNames(names);
          // The first object opens for editing as "객체 1"; show its name
          // (unless this video has its own saved name for it: see below).
          if (names[1]) giveOpenedNameRef.current(names[1], false);
        })
        // Names are a convenience: without them objects read "객체 N".
        .catch(() => undefined);
    void getSegmentationWorkspace(place, controller.signal)
      .then((value) => {
        if (controller.signal.aborted) return;
        setWorkspace(value);
        if (value.stale) {
          // Its objects are listed read only until they are kept on the
          // current source or cleared; nothing of them runs meanwhile, and
          // no object is open for editing (an unsaved name would read as
          // an edit to leave).
          setConfirmed(emptySegmentationDraft());
          setDraft(emptySegmentationDraft());
          setEditingObject(false);
          void askRebind(place, value).then((check) => {
            if (!controller.signal.aborted) setRebindCheck(check);
          });
          return;
        }
        let opened = initialDraftRef.current ?? emptySegmentationDraft();
        if (value.revision > 0 && !initialPreviewRef.current) {
          opened = confirmedObjectDraft(opened, value.objects);
          setConfirmed(opened);
          setDraft(opened);
          setEditingObject(false);
        } else if (value.revision > 0) {
          // Opened on a result (review): the first object stays open for
          // editing, under THIS video's saved name. Under any other name
          // ("객체 1", or the name the template's episode gives object 1 when
          // that answer arrived first) it would read as a rename: leaving
          // would ask about an unsaved edit nobody made, and 「저장하고 계속」
          // would store that name over the saved one.
          const first = value.objects.find((item) => item.object_id === 1);
          if (first) giveOpenedNameRef.current(first.name, true);
        }
        setStoredEdits(unsavedStoredEdits(place, value.objects));
        if (remembersResultRef.current)
          void restoreLastResultRef.current(place, opened, controller.signal);
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        setWorkspaceLoadFailed(true);
        showFailure(errorText(error), setMessage, setShownFailure);
      });
    return () => controller.abort();
  }, [currentProfile, datasetId, episodeIndex, videoKey]);

  // Which edit this is, in this editor's dialog and in the other editors'.
  const editLabel = `Episode ${episodeIndex} · ${cameraLabel(videoKey)} · ${objectName.trim() || `객체 ${objectId}`}`;
  const editorRef = useRef<HTMLDivElement>(null);
  // Actions the guard repeats after its "저장하고 계속" (see below).
  const leaveActions = useRef<Record<string, () => void>>({});
  const heldLeave = useUnsavedEditGuard(
    dirty,
    savingObject,
    editingObject && dirty
      ? () => {
          // The dialog shows why a save from it failed: the message it sets.
          setMessage(null);
          return saveObject();
        }
      : undefined,
    editLabel,
    editorRef,
    leaveActions,
  );

  const { forgetStoredEdit, keepStoredEdit } = useEditorStoredEdit({
    workspaceScope,
    storedEdits,
    setStoredEdits,
    workspace,
    editingObject,
    dirty,
    objectId,
    objectName,
    target,
    draft,
  });

  const { persistObjects, rebindStaleObjects, reloadSavedObjects } =
    useEditorWorkspaceActions({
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
    });

  const {
    resumeStoredEdit,
    restoreDeletedObject,
    importObject,
    duplicateSavedObject,
    saveObject,
    beginObject,
  } = useEditorObjectActions({
    workspace,
    savingObject,
    confirmed,
    draft,
    dirty,
    objectId,
    objectName,
    target,
    objectList,
    newObjectId,
    frameIndex,
    robotObject,
    keepObject,
    deletedObject,
    setDeletedObject,
    setStoredEdits,
    setPanel,
    setMessage,
    setShownFailure,
    persistObjects,
    forgetStoredEdit,
    keepStoredEdit,
    onObjectSaved,
    setCandidateSample,
    setChosenMember,
    setDraft,
    setObjectId,
    setObjectName,
    setObjectTargets,
    setEditingObject,
    candidateGeneration,
    setFrameIndex,
    mountedRef,
  });
  // 객체 복제 held by the guard: once "저장하고 계속" has saved the object,
  // its button is gone (no object is open); the copy is of what was saved.
  useLayoutEffect(() => {
    leaveActions.current = {
      duplicate: () => {
        if (copyableObject) duplicateSavedObject(copyableObject);
      },
    };
  });

  const { findCandidates, cancelCandidates } = useEditorCandidates({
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
  });

  const resetSourceDraft = useCallback(() => {
    invalidateReview();
    setLastApplied(null);
    setDraft(emptySegmentationDraft());
    setConfirmed(emptySegmentationDraft());
    setObjectTargets({});
    setObjectId(1);
    setBackgroundName("");
    setFrameIndex(0);
    setMessage(null);
    setCacheSource(null);
  }, [invalidateReview]);

  function chooseEpisode(nextEpisode: number) {
    if (dirty) {
      if (!window.confirm(DISCARD_EDIT)) return;
      forgetStoredEdit(objectId);
    }
    setEpisodeIndex(nextEpisode);
    resetSourceDraft();
  }

  function chooseVideoKey(nextVideoKey: string) {
    if (dirty) {
      if (!window.confirm(DISCARD_EDIT)) return;
      forgetStoredEdit(objectId);
    }
    setVideoKey(nextVideoKey);
    resetSourceDraft();
  }

  function editCurrentPrompt(
    update: Parameters<typeof updatePrompt>[3],
    group: string | null = null,
  ) {
    editDraft(
      (current) =>
        updatePrompt(
          current,
          frameIndex,
          target,
          (p) => ({
            ...update(p),
            member_candidate_id: memberCandidate || null,
          }),
          objectId,
          memberCandidate || undefined,
        ),
      group,
    );
  }

  function editInstruction(
    update: Parameters<typeof updatePrompt>[3],
    group: string | null = null,
  ) {
    editDraft(
      (current) =>
        updateSemanticPrompt(current, objectId, target, frameIndex, update),
      group,
    );
  }

  const { grabPoint, handlePointerDown, handlePointerMove, handlePointerUp } =
    useEditorPointer({
      prompt,
      setMessage,
      editCurrentPrompt,
      brushRadius,
      editDraft,
      frameIndex,
      target,
      brushOperation,
      objectId,
      memberCandidate,
      robotObject,
      draft,
      editingObject,
      savingObject,
      workspace,
      memberRequired,
      dragPointRef,
      setMemberAttention,
      showMemberPicker: () => setPanel("labeling"),
      tool,
      setBoxPreview,
    });

  async function chooseBackground(file: File | undefined) {
    if (!file) return;
    if (confirmReviewChange && !confirmReviewChange()) return;
    const readGeneration = ++backgroundReadGenerationRef.current;
    invalidateReview();
    if (!BACKGROUND_TYPES.has(file.type)) {
      setMessage("PNG, JPEG, WebP 이미지만 배경으로 사용할 수 있습니다.");
      return;
    }
    if (file.size > MAX_BACKGROUND_BYTES) {
      setMessage("배경 이미지는 10 MiB 이하여야 합니다.");
      return;
    }
    try {
      const raw = await readRawBase64(file);
      if (
        !mountedRef.current ||
        backgroundReadGenerationRef.current !== readGeneration
      ) {
        return;
      }
      editRender((current) => ({ ...current, background_base64: raw }));
      setBackgroundName(file.name);
      setMessage(null);
    } catch (error) {
      showFailure(errorText(error), setMessage, setShownFailure);
    }
  }

  function draftRenderMode() {
    return draft.render_mode;
  }
  function draftBackground() {
    return draft.background_base64;
  }

  const shownBox = boxPreview ?? prompt.box;
  const shownResult = preview ?? lastApplied?.preview ?? null;
  const shownResultStale = !preview && !!shownResult;
  const appliedVideos = shownResult && (
    <>
      {shownResultStale && (
        <p className="segmentation-stale-result" role="note">
          이전 적용 결과입니다(객체·출력 설정을 바꾸기 전). 고칠 프레임을 찾는
          용도로 남겨 두며, 다시 적용하면 새 결과로 바뀝니다.
        </p>
      )}
      <EpisodeVideos
        preview={shownResult}
        episodeIndex={episodeIndex}
        videoKey={videoKey}
        renderMode={
          shownResultStale ? lastApplied?.renderMode : draft.render_mode
        }
        onEditFrame={editFrame}
        objectNames={objectNames}
        seek={
          videoSeek?.previewId === shownResult.preview_id ? videoSeek : null
        }
      />
    </>
  );

  const resultFirst = !!workflowMode && !sharedApply;
  const canvasRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLDivElement>(null);
  useFrameColumnEnd(canvasRef, inspectorRef);
  // Beside the frame, the notice lines have a place of their own in the
  // object column's foot, above 저장·취소: nothing lies
  // over the frame, its tools row or the save row. The standalone editor and
  // step 1's editor on screen use it; elsewhere the lines stay at the
  // window's foot.
  const inspectorScrollRef = useRef<HTMLDivElement>(null);
  const sideBySide = useSideBySide(inspectorScrollRef);
  const linesInFoot = sideBySide && (!workflowMode || !!noticeFoot);
  const [workflowFootSlot, setWorkflowFootSlot] = useState<HTMLElement | null>(
    null,
  );
  useEffect(() => {
    if (!noticeFoot) return;
    noticeFoot(linesInFoot ? workflowFootSlot : null);
    return () => noticeFoot(null);
  }, [noticeFoot, linesInFoot, workflowFootSlot]);

  const applyRunning = useEditorSharedApply({
    sharedApply,
    draft,
    editRender,
    workspace,
    workspaceScope,
    savingObject,
    dirty,
    objectList,
    persistObjects,
    savedRobotRef,
    newObjectId,
    generatePreview,
    approvePreview,
    videoKey,
    confirmed,
    previewJob,
    preview,
    approvalToken,
  });

  const {
    sample,
    sampleJob,
    setSampleJob,
    sampling,
    sampleView: chosenSampleView,
    setSampleView,
    confirmingAnchor,
    confirmedIds,
    generateSample,
    confirmAnchor,
  } = useEditorSample({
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
  });
  // The sample's picture stands beside the frame when the frame column has room
  // there, else below it. Beside, it opens on the mask; below, on the
  // composite; a view the person chose stays until the next sample.
  const sampleControlsRef = useRef<HTMLDivElement>(null);
  const sampleBeside = useSampleBeside(
    canvasRef,
    sampleControlsRef,
    !!sample && !!currentProfile,
  );
  const sampleView = chosenSampleView ?? defaultSampleView(!!sampleBeside);

  // Other cameras offer this camera's objects for import.
  const objectsSignature = JSON.stringify(objectList);
  useEffect(() => {
    onObjectsChange?.(
      videoKey,
      JSON.parse(objectsSignature) as ConfirmedSegmentationObject[],
    );
  }, [objectsSignature, videoKey, onObjectsChange]);

  const hintFrames = objectHintFrames(draft);
  const timelineHints: TimelineHints[] = [...hintFrames].map(
    ([id, frames]) => ({
      objectId: id,
      name:
        editingObject && id === objectId
          ? objectName
          : (objectList.find((o) => o.object_id === id)?.name ?? `객체 ${id}`),
      frames,
      current: editingObject && id === objectId,
    }),
  );
  const isOtherObject = (item: { object_id?: number; frame_index: number }) =>
    (item.object_id ?? 1) !== objectId && item.frame_index === frameIndex;
  const otherPrompts = draft.prompts.filter(
    (item) => isOtherObject(item) && !isEnginePrompt(item),
  );
  const otherCorrections = draft.corrections.filter(isOtherObject);
  // The last sample's objects, filled over the frame it ran on in their
  // kind's colour. The kind is the one the sample ran with (the open object's
  // as edited); an id that is not an object here is not drawn.
  const sampleFills: SampleFill[] =
    sample && currentProfile && sample.source_frame_index === frameIndex
      ? sampleFillIds(sample).flatMap((id) => {
          const item = editedObjects.find((o) => o.object_id === id);
          if (!item) return [];
          const current = editingObject && id === objectId;
          return [
            {
              id,
              url: sampleArtifactUrl(
                sample.sample_id,
                maskName(id),
                currentProfile.id,
              ),
              target: item.target,
              name: current ? objectName : item.name,
              current,
            },
          ];
        })
      : [];
  // The Instruction's candidates are listed while they are this frame's
  // result for the words on screen; the frame then shows them too.
  const candidatesShown =
    !!candidateSample &&
    candidateSample.selection_signature ===
      candidateGuidanceSignature(draft, objectId, frameIndex);
  // The Labeling tab keeps them while only Labeling's own hints (points, a
  // Box, brush strokes) or the choice changed since: same object, frame,
  // words and score.
  const candidatesLabeled =
    candidatesShown ||
    (!!candidateSample &&
      instructionSignatureOf(candidateSample.selection_signature) ===
        candidateInstructionSignature(draft, objectId, frameIndex));
  // One read of the masks for both tabs: switching decodes nothing again.
  const candidateShapes = useCandidateShapes(
    candidatesLabeled ? candidateSample : null,
    currentProfile?.id ?? "",
  );
  const contextPhotos = useContextPhotos(
    shownFrame === frameIndex ? frameSource : "",
    candidateShapes,
  );
  // The candidate Labeling's hints go to: the picked member, or the only
  // chosen one.
  const correctionTarget =
    memberIds.length === 1 ? memberIds[0] : memberCandidate || null;
  const candidateMarks: CandidateMark[] =
    candidateSample &&
    (panel === "instruction" ? candidatesShown : candidatesLabeled)
      ? candidateSample.candidates.flatMap((item, index) => {
          const shape = candidateShapes[item.candidate_id];
          return shape
            ? [
                {
                  id: item.candidate_id,
                  number: candidateNumber(item.candidate_id, index),
                  shape,
                  chosen: memberIds.includes(item.candidate_id),
                  target:
                    panel === "labeling" &&
                    item.candidate_id === correctionTarget,
                },
              ]
            : [];
        })
      : [];
  // On both tabs of an open object the frame shows them. On the Instruction
  // tab a press chooses one; the "choose the member to correct" hint is
  // Labeling's (there it would only cover the candidates). On the Labeling
  // tab a badge or, while it must be picked, a chosen one picks the target.
  const candidateLayer =
    editingObject && !robotObject && candidateMarks.length > 0;
  /**
   * Make a shown candidate the one Labeling corrects: chosen first when it
   * is not (its check box's step, so 되돌리기 takes it back), then picked as
   * in 「Labeling이 보정할 후보」.
   */
  function pickCandidate(candidateId: string) {
    if (!memberIds.includes(candidateId)) {
      if (!candidateSample) return;
      const sampleId = candidateSample.sample_id;
      const numberOf = (id: string) =>
        candidateNumber(
          id,
          Math.max(
            candidateSample.candidates.findIndex(
              (item) => item.candidate_id === id,
            ),
            0,
          ),
        );
      // With one candidate the hints name none (they are its). Before a
      // second joins they are given to it, in the same history step, so they
      // stay its corrections and on screen instead of belonging to no
      // candidate (which a sample or an apply refuses).
      const first = memberIds.length === 1 ? memberIds[0] : null;
      const loose = first ? unassignedHints(draft, objectId) : null;
      const kept = !!loose && loose.points + loose.boxes + loose.strokes > 0;
      editDraft(
        (current) =>
          updateSemanticPrompt(
            first ? bindHintsToMember(current, objectId, first) : current,
            objectId,
            target,
            frameIndex,
            (p) => ({
              ...p,
              selected_candidates: [
                ...(p.selected_candidates ?? []),
                { sample_id: sampleId, candidate_id: candidateId },
              ],
            }),
          ),
        null,
      );
      // A slip beside a point would add a candidate unnoticed: say it.
      setMessage(
        `후보 ${numberOf(candidateId)}: 이 객체에 추가하고 보정 대상으로 골랐습니다.` +
          (kept && first
            ? ` 앞서 넣은 점·Box·브러시는 후보 ${numberOf(first)}의 보정으로 남습니다(번호 ${numberOf(first)}을 누르면 보입니다).`
            : "") +
          " 잘못 눌렀으면 되돌리기(Ctrl+Z)로 취소하세요.",
      );
    }
    setChosenMember(candidateId);
  }
  /** Choose a shown candidate or let it go (its check box, or a press on the frame). */
  function chooseCandidate(candidateId: string, chosen: boolean) {
    if (!candidateSample) return;
    const sampleId = candidateSample.sample_id;
    editInstruction((p) => ({
      ...p,
      selected_candidates: chosen
        ? [
            ...(p.selected_candidates ?? []),
            { sample_id: sampleId, candidate_id: candidateId },
          ]
        : (p.selected_candidates ?? []).filter(
            (r) => r.candidate_id !== candidateId,
          ),
    }));
  }
  const editable =
    editingObject && !savingObject && !!workspace && !workspace.stale;
  const failureShown = message === shownFailure;
  // A notice closes by itself, a failure stays; the line stands off
  // 저장·취소 and the frame's tools row (the workflow's dock does the same).
  useNoticeTimeout(message, failureShown, setMessage);
  const stickyLineRef = useRef<HTMLDivElement>(null);
  useLineClearOfRows(stickyLineRef, !!message && !messageHost && !linesInFoot);
  // A failure and a notice are separate elements: a live region never
  // changes its role.
  const messageLine = (
    <div
      key={failureShown ? "failure" : "notice"}
      className="segmentation-message"
      role={failureShown ? "alert" : "status"}
    >
      {failureShown ? <LuCircleAlert aria-hidden /> : <LuInfo aria-hidden />}
      <p>{message}</p>
      <button
        type="button"
        className="icon-button"
        aria-label="안내 닫기"
        onClick={() => setMessage(null)}
      >
        <LuX aria-hidden />
      </button>
    </div>
  );

  return (
    // The editor: notices, then the frame column (stepping, frame, viewing)
    // beside the object column (chips, form). Its width sizes the frame.
    <div
      ref={editorRef}
      className="segmentation-editor"
      data-object-editor
      onKeyDown={handleEditorKey}
    >
      <LeaveDialog
        held={heldLeave}
        camera={cameraLabel(videoKey)}
        what={editLabel}
        failure={message}
      />
      <EditorSetupNotices
        capabilities={capabilities}
        draft={draft}
        editDraft={editDraft}
      />
      <EditorSourceFields
        workflowMode={workflowMode}
        episodeIndex={episodeIndex}
        chooseEpisode={chooseEpisode}
        scope={scope}
        videoKey={videoKey}
        chooseVideoKey={chooseVideoKey}
      />
      <div
        className="segmentation-editor__body"
        style={{ "--frame-aspect": frameAspect } as CSSProperties}
      >
        <div className="segmentation-editor__canvas" ref={canvasRef}>
          {/* Reviewing an applied item: its videos come first, so their play
              controls are in the first screen; the frame editor follows. */}
          {resultFirst && appliedVideos}
          <div ref={timelineRef}>
            <FrameTimeline
              frameIndex={frameIndex}
              maxFrame={maxFrame}
              setFrameIndex={setFrameIndex}
              hints={timelineHints}
            />
          </div>
          <FrameCanvas
            selectionLoading={selectionLoading}
            frameLoading={frameLoading}
            loadError={loadError}
            frameSource={frameSource}
            shownFrame={shownFrame}
            setSelectionAttempt={setSelectionAttempt}
            datasetName={datasetName}
            episodeIndex={episodeIndex}
            videoKey={videoKey}
            frameIndex={frameIndex}
            setFrameAspect={setFrameAspect}
            frameAspect={frameAspect}
            blockedHint={
              !workspace || draft.mode !== "object_selection"
                ? null
                : workspace.stale
                  ? "저장된 객체를 현재 원본에 다시 묶은 뒤 편집할 수 있습니다"
                  : !editingObject
                    ? "편집할 객체 칩을 누르거나 '+ 객체 추가'를 누르세요"
                    : memberRequired && !candidateLayer
                      ? "보정할 후보를 먼저 고르세요"
                      : memberRequired && panel === "labeling"
                        ? "보정할 후보를 고르세요: 프레임에서 고른 후보의 안쪽이나 번호를 누릅니다"
                        : null
            }
            handlePointerDown={handlePointerDown}
            handlePointerMove={handlePointerMove}
            handlePointerUp={handlePointerUp}
            shownBox={shownBox}
            target={target}
            corrections={corrections}
            prompt={prompt}
            pointRadius={pointRadius}
            otherPrompts={otherPrompts}
            otherCorrections={otherCorrections}
            maskFills={sampleFills}
            pointsDraggable={
              editable &&
              !robotObject &&
              !memberRequired &&
              (tool === "positive" || tool === "negative")
            }
            onPointGrab={grabPoint}
            candidates={
              candidateLayer
                ? {
                    look: panel === "labeling" ? "label" : "choose",
                    marks: candidateMarks,
                    pointed: candidatePointer,
                    onPoint: (id) =>
                      setCandidatePointer(id ? { id, from: "frame" } : null),
                    onToggle: (id) =>
                      chooseCandidate(id, !memberIds.includes(id)),
                    onPick: pickCandidate,
                    interactive: editable,
                    drawsBeside: !memberRequired,
                  }
                : null
            }
            tools={
              <EditorSampleButton
                frameSource={frameSource}
                frameLoading={frameLoading}
                canGenerate={canGenerate}
                draft={draft}
                generateSample={generateSample}
                sampleJob={sampleJob}
                sampling={sampling}
              />
            }
          />
          {sampleBeside && sample && currentProfile && (
            <section
              className="segmentation-sample-beside"
              aria-label={`프레임 ${sample.source_frame_index} 샘플 그림`}
              style={{
                top: sampleBeside.top,
                left: sampleBeside.left,
                width: sampleBeside.width,
                height: sampleBeside.height,
              }}
            >
              <SampleBesidePicture
                sample={sample}
                profileId={currentProfile.id}
                sampleView={sampleView}
                setSampleView={setSampleView}
                objectNames={objectNames}
                frameIndex={frameIndex}
                width={sampleBeside.picture}
                controlsRef={sampleControlsRef}
              />
            </section>
          )}
          <EditorSampleControls
            sampleJob={sampleJob}
            currentProfile={currentProfile}
            setSampleJob={setSampleJob}
            sample={sample}
            sampleView={sampleView}
            setSampleView={setSampleView}
            objectNames={objectNames}
            workspace={workspace}
            confirmAnchor={confirmAnchor}
            confirmingAnchor={confirmingAnchor}
            confirmedIds={confirmedIds}
            pictureBeside={!!sampleBeside}
          />
          {!sharedApply && !resultFirst && appliedVideos}
          {!workflowMode && (
            <p className="segmentation-note">
              보라: 남길 객체 · 빨강: 제거할 객체. 표시한 점·박스·브러시는 SAM이
              객체 경계를 찾기 위한 힌트입니다.
            </p>
          )}
        </div>

        <div className="segmentation-editor__inspector" ref={inspectorRef}>
          {/* Beside the frame this box scrolls by itself (stacked, it flows
              with the page); the save bar stays at its foot. */}
          <div
            className="segmentation-editor__inspector-scroll"
            ref={inspectorScrollRef}
          >
            <ObjectChips
              workspace={workspace}
              loadFailed={workspaceLoadFailed}
              objectList={objectList}
              objectId={objectId}
              editingObject={editingObject}
              savingObject={savingObject}
              newObjectId={newObjectId}
              beginObject={beginObject}
              persistObjects={persistObjects}
              showCarry={showCarry}
              rebindCheck={rebindCheck}
              rebinding={rebinding}
              onRebind={() => void rebindStaleObjects()}
              importable={importableObjects}
              onImport={importObject}
            />
            <EditorRecoveryNotices
              storedEdits={storedEdits}
              workspace={workspace}
              objectList={objectList}
              savingObject={savingObject}
              resumeStoredEdit={resumeStoredEdit}
              forgetStoredEdit={forgetStoredEdit}
              deletedObject={deletedObject}
              restoreDeletedObject={restoreDeletedObject}
              setDeletedObject={setDeletedObject}
            />
            <div
              inert={draft.mode !== "object_selection" ? true : undefined}
              className="segmentation-object-form"
            >
              {/* No object open (first open, or after a save): no object's
                  fields or tools, the same in both cases; a chip opens one. */}
              {editingObject && (
                <EditorObjectFields
                  objectName={objectName}
                  editingObject={editingObject}
                  savingObject={savingObject}
                  setObjectName={setObjectName}
                  editable={editable}
                  objectId={objectId}
                  target={target}
                  setObjectTargets={setObjectTargets}
                  editDraft={editDraft}
                  keepObject={keepObject}
                  robotObject={robotObject}
                  fixedWithoutBox={fixedWithoutBox}
                />
              )}
              <EditorObjectButtons
                advanced={
                  editingObject &&
                  !robotObject && (
                    <EditorObjectAdvanced
                      editable={editable}
                      objectId={objectId}
                      editDraft={editDraft}
                      draft={draft}
                      instructionPrompt={instructionPrompt}
                      fixedWithoutBox={fixedWithoutBox}
                    />
                  )
                }
                saveConflict={saveConflict}
                savingObject={savingObject}
                reloadSavedObjects={reloadSavedObjects}
                usageLevel={usageLevel}
                usage={usage}
                editable={editable}
                forgetStoredEdit={forgetStoredEdit}
                objectId={objectId}
                history={history}
                stepHistory={stepHistory}
                objectList={objectList}
                persistObjects={persistObjects}
                setDeletedObject={setDeletedObject}
                copyableObject={copyableObject}
                workspace={workspace}
                newObjectId={newObjectId}
                duplicateSavedObject={duplicateSavedObject}
                editingObject={editingObject}
              />
              {editingObject && !robotObject && (
                <>
                  <EditorPanelTabs panel={panel} setPanel={setPanel} />
                  {/* Which chosen candidate Labeling refines: asked where it matters,
                      so choosing candidates on the Instruction tab moves nothing. */}
                  {memberIds.length > 0 && panel === "labeling" && (
                    <MemberPicker
                      ref={memberPickerRef}
                      candidates={instructionPrompt.selected_candidates ?? []}
                      value={
                        memberIds.length === 1 ? memberIds[0] : memberCandidate
                      }
                      onChange={setChosenMember}
                      candidateSample={candidateSample}
                      profileId={currentProfile?.id ?? ""}
                      attention={memberAttention}
                      photos={contextPhotos}
                      objectNames={objectNames}
                    />
                  )}
                  <InstructionPanel
                    panel={panel}
                    instructionPrompt={instructionPrompt}
                    editInstruction={editInstruction}
                    editingObject={editingObject}
                    candidateBusy={candidateBusy}
                    frameSource={frameSource}
                    frameLoading={frameLoading}
                    findCandidates={findCandidates}
                    cancelCandidates={cancelCandidates}
                    frameIndex={frameIndex}
                    setFrameIndex={setFrameIndex}
                    candidateJob={candidateJob}
                    onCandidateJobUpdate={setCandidateJob}
                    candidateSample={candidateSample}
                    candidatesShown={candidatesShown}
                    chooseCandidate={chooseCandidate}
                    contextPhotos={contextPhotos}
                    candidatePointer={candidatePointer}
                    setCandidatePointer={setCandidatePointer}
                    objectId={objectId}
                    profileId={currentProfile?.id ?? ""}
                    objectNames={objectNames}
                  />
                  <LabelingPanel
                    panel={panel}
                    tool={tool}
                    setTool={setTool}
                    pointRadius={pointRadius}
                    setPointRadius={setPointRadius}
                    prompt={prompt}
                    editCurrentPrompt={editCurrentPrompt}
                    brushRadius={brushRadius}
                    setBrushRadius={setBrushRadius}
                    brushOperation={brushOperation}
                    setBrushOperation={setBrushOperation}
                    editDraft={editDraft}
                    frameIndex={frameIndex}
                    target={target}
                    objectId={objectId}
                    memberCandidate={memberCandidate}
                  />
                </>
              )}
            </div>
            {/* The column's foot: the notice lines (beside the frame), then
                저장·취소. Stacked, it adds no box: the bar sticks to the
                window's foot and the lines stay there too. */}
            <div className="segmentation-inspector-foot">
              <div className="segmentation-inspector-foot__lines">
                {message && linesInFoot && messageLine}
                <div
                  ref={setWorkflowFootSlot}
                  className="segmentation-inspector-foot__workflow"
                />
              </div>
              <EditorSaveBar
                inert={draft.mode !== "object_selection"}
                savingObject={savingObject}
                editable={editable}
                objectName={objectName}
                fixedWithoutBox={fixedWithoutBox}
                robotObject={robotObject}
                saveObject={saveObject}
                dirty={dirty}
                forgetStoredEdit={forgetStoredEdit}
                objectId={objectId}
                setDraft={setDraft}
                confirmed={confirmed}
                editingObject={editingObject}
                setEditingObject={setEditingObject}
                setObjectTargets={setObjectTargets}
              />
            </div>
          </div>
        </div>
      </div>

      {sharedApply
        ? sharedApply.host &&
          (previewJob || shownResult || applyMessage || cacheSource) &&
          createPortal(
            <EditorSharedResult
              videoKey={videoKey}
              previewJob={previewJob}
              applyRunning={applyRunning}
              currentProfile={currentProfile}
              setPreviewJob={setPreviewJob}
              applyMessage={applyMessage}
              applyFailure={applyFailure}
              appliedVideos={appliedVideos}
              cacheSource={cacheSource}
              confirmed={confirmed}
              draft={draft}
              editRender={editRender}
              objectNames={objectNames}
              preview={preview}
              maxFrame={maxFrame}
              showFrame={signalFrame}
              approvalToken={approvalToken}
            />,
            sharedApply.host,
          )
        : null}
      {!sharedApply && (
        <EditorApplySection
          draft={draft}
          editRender={editRender}
          edgeMarginHelpId={edgeMarginHelpId}
          chooseBackground={chooseBackground}
          backgroundName={backgroundName}
          canGenerate={canGenerate}
          scope={scope}
          selection={selection}
          previewJob={previewJob}
          generatePreview={generatePreview}
          cacheSource={cacheSource}
          currentProfile={currentProfile}
          setPreviewJob={setPreviewJob}
          confirmed={confirmed}
          objectNames={objectNames}
          preview={preview}
          maxFrame={maxFrame}
          jumpToFrame={signalFrame}
          approvalToken={approvalToken}
          approvePreview={approvePreview}
          reviewShortcuts={reviewShortcuts}
          onApprove={onApprove}
        />
      )}

      {!workflowMode && (
        <>
          <div className="segmentation-section-title">
            <h2>전체 데이터셋 작업본</h2>
            <p>
              결과는 별도 이름의 FULL 데이터셋입니다. 선택한 episode/camera만
              합성하고 나머지 episode와 camera는 원본 그대로 복사합니다.
            </p>
          </div>
          <ExportPanel
            recomputeStatistics={recomputeStatistics}
            setRecomputeStatistics={setRecomputeStatistics}
            outputName={outputName}
            onOutputNameChange={(name) => {
              exportRequestKeyRef.current = null;
              setExportJob(null);
              setOutputName(name);
            }}
            exportJob={exportJob}
            approvalToken={approvalToken}
            exportDataset={exportDataset}
          />
        </>
      )}
      {message &&
        !linesInFoot &&
        (messageHost ? (
          createPortal(messageLine, messageHost)
        ) : (
          // Kept in view at the bottom while the editor scrolls.
          <div ref={stickyLineRef} className="segmentation-message--sticky">
            {messageLine}
          </div>
        ))}
    </div>
  );
}
