"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePathname, useSearchParams } from "next/navigation";
import { LuInfo } from "react-icons/lu";
import SegmentationEditor from "./segmentation-editor";
import {
  failedJobText,
  outputNameProblem,
  showFailure,
} from "./segmentation/support";
import { useSideLayoutSizes } from "./segmentation/use-side-layout-sizes";
import { canApprove, type SharedApply } from "./segmentation/shared-apply";
import { useProfile } from "./profile-context";
import { BandArrow, useBandHost } from "./workbench-band";
import { pollDelay, usePolling } from "@/lib/use-polling";
import { useBeforeUnloadWarning } from "@/lib/use-before-unload-warning";
import {
  cameraLabel,
  draftFromSegmentationSpec,
  importedObjectPrompt,
  orderWorkflowCameras,
  batchIsBusy,
  mergeBatchSummary,
  segmentationBatchCanExport,
  type SegmentationDraft,
} from "@/lib/segmentation-draft";
import {
  adjacentItem,
  adjacentShownItem,
  approvedEpisodeCount,
  BATCH_ITEM_FILTERS,
  BATCH_SIGNAL_FILTERS,
  batchItemCleanWaiting,
  batchItemMatches,
  batchItemNeedsDispatch,
  batchItemOpenable,
  batchItemRerunnable,
  batchItemSignalMatches,
  batchListRow,
  batchOutcomeText,
  batchPlan,
  batchSourceChanged,
  batchStartBlocker,
  defaultSegmentationOutputName,
  episodeCoverage,
  episodesPerBatch,
  newestUnfinishedBatch,
  orderBatchItems,
  pickCountInput,
  type BatchItemFilter,
  type BatchItemOrder,
  type BatchSignalFilter,
} from "@/lib/segmentation-review";
import {
  EMPTY_SEGMENTATION_LOCATION,
  initialSegmentationLocation,
  readSegmentationLocation,
  readStoredSegmentationLocation,
} from "@/lib/segmentation-location";
import {
  templateCamerasSignature,
  templateStanding,
} from "@/lib/segmentation-unsaved";
import { RobotBodyBar } from "./segmentation/robot-body-bar";
import type { ImportableObject } from "./segmentation/object-chips";
import { ConfirmQueue } from "./segmentation/confirm-queue";
import { BatchEstimate, type BulkRun } from "./segmentation/batch-progress";
import {
  SegmentationStepper,
  type SegmentationStep,
} from "./segmentation/stepper";
import {
  emptyRobotBodySettings,
  type RobotBodySettings,
} from "@/lib/segmentation-robot";
import {
  approveSegmentationBatchItem,
  attachSegmentationBatchPreview,
  compareSegmentationTemplate,
  checkSegmentationOutputName,
  createSegmentationBatch,
  type ConfirmedSegmentationObject,
  prepareSegmentationBatch,
  type ExportBackground,
  exportSegmentationBatch,
  getSegmentationBatch,
  getSegmentationPreview,
  invalidateSegmentationBatchItem,
  listSegmentationBatchExports,
  listSegmentationBatches,
  listSegmentationTemplates,
  SEGMENTATION_BATCH_PAGE,
  type SegmentationBatch,
  type SegmentationBatchItem,
  type SegmentationBatchRow,
  type SegmentationCapabilities,
  type SegmentationPreviewResult,
  type SegmentationScope,
  type SegmentationTemplate,
  type SegmentationTemplateInput,
} from "@/lib/segmentation-api";
import { WorkflowBatchPicker } from "./segmentation/workflow-batch-picker";
import { WorkflowBatchStart } from "./segmentation/workflow-batch-start";
import { WorkflowCameraTabs } from "./segmentation/workflow-camera-tabs";
import { WorkflowMessageDock } from "./segmentation/workflow-message-dock";
import { doneNotice } from "./segmentation/use-notice-placement";
import { WorkflowReadFailures } from "./segmentation/workflow-read-failures";
import { KeepModelPanel } from "./segmentation/keep-model-panel";
import { WorkflowOutputCard } from "./segmentation/workflow-output-card";
import {
  WorkflowOtherProfiles,
  WorkflowProfileBar,
} from "./segmentation/workflow-profile-bar";
import { WorkflowReviewBanner } from "./segmentation/workflow-review-banner";
import { WorkflowReviewFilters } from "./segmentation/workflow-review-filters";
import { WorkflowReviewList } from "./segmentation/workflow-review-list";
import { WorkflowReviewSummary } from "./segmentation/workflow-review-summary";
import { WorkflowScopeSelection } from "./segmentation/workflow-scope-selection";
import { WorkflowSideTabs } from "./segmentation/workflow-side-tabs";
import { WorkflowShareOffer } from "./segmentation/workflow-share-offer";
import { WorkflowShareRetry } from "./segmentation/workflow-share-retry";
import { WorkflowSharedApply } from "./segmentation/workflow-shared-apply";
import { WorkflowTemplatePicker } from "./segmentation/workflow-template-picker";
import { WorkflowTemplateSave } from "./segmentation/workflow-template-save";
import {
  createdMessage,
  rangeOf,
  textOnlyDraft,
  workflowTemplateInput,
  type Review,
} from "./segmentation/workflow-support";
import { useBatchRunActions } from "./segmentation/workflow-use-batch-run-actions";
import { useWorkflowHints } from "./segmentation/workflow-use-hints";
import { useSegmentationLocationSync } from "./segmentation/workflow-use-location-sync";
import { useReuseWarnings } from "./segmentation/workflow-use-reuse-warnings";
import { useReviewListKeys } from "./segmentation/workflow-use-review-keys";
import { useShareActions } from "./segmentation/workflow-use-share-actions";
import { useShareRetry } from "./segmentation/workflow-use-share-retry";
import { useWorkflowSharedApply } from "./segmentation/workflow-use-shared-apply";
import { useTemplateActions } from "./segmentation/workflow-use-template-actions";
import "./segmentation-workflow.css";
import { getJob, isTerminalJob, listJobs, type Job } from "@/lib/workbench-api";

/** A batch with waiting or running previews is followed closely. */
const BATCH_BUSY_POLL_MS = 2500;
const BATCH_IDLE_POLL_MS = 30_000;
const BATCH_ERROR_POLL_MS = 5000;
/** The batch preparation job (full-content source check) while it runs. */
const PREPARE_POLL_MS = 1500;
/** Export jobs of the open batch while one of them runs. */
const EXPORT_HISTORY_POLL_MS = 5000;

type Props = {
  datasetId: string;
  datasetName: string;
  scope: SegmentationScope;
  capabilities: SegmentationCapabilities;
};
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export default function SegmentationWorkflow({
  datasetId,
  datasetName,
  scope,
  capabilities,
}: Props) {
  const { currentProfile, openProfileDialog } = useProfile();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // Step, batch and camera tab: the address first, then this tab's memory.
  const [initialPlace] = useState(() =>
    initialSegmentationLocation(
      readSegmentationLocation(searchParams.toString()),
      currentProfile
        ? readStoredSegmentationLocation(currentProfile.id, datasetId)
        : EMPTY_SEGMENTATION_LOCATION,
    ),
  );
  // The place is written back only after the batch it names was opened.
  const [placeRestored, setPlaceRestored] = useState(false);
  const restoreStarted = useRef(false);
  const [templates, setTemplates] = useState<SegmentationTemplate[]>([]);
  // Put away by "보관"; loaded when their list is opened.
  const [archivedTemplates, setArchivedTemplates] = useState<
    SegmentationTemplate[] | null
  >(null);
  const [templateId, setTemplateId] = useState("");
  const [templateName, setTemplateName] = useState(`${datasetName} 작업 영역`);
  const [cameraDrafts, setCameraDrafts] = useState<
    Record<string, SegmentationDraft>
  >({});
  const [episodeDrafts, setEpisodeDrafts] = useState<
    Record<string, SegmentationDraft>
  >({});
  const [cameraSourceEpisodes, setCameraSourceEpisodes] = useState<
    Record<string, number>
  >({});
  /** Objects in effect per camera editor of step 1 (other cameras import them). */
  const [cameraObjects, setCameraObjects] = useState<
    Record<string, ConfirmedSegmentationObject[]>
  >({});
  const reportCameraObjects = useCallback(
    (videoKey: string, objects: ConfirmedSegmentationObject[]) =>
      setCameraObjects((current) => ({ ...current, [videoKey]: objects })),
    [],
  );
  const [representative, setRepresentative] = useState(
    scope.episodes[0]?.episode_index ?? 0,
  );
  const [editorRevision, setEditorRevision] = useState(0);
  const [episodes, setEpisodes] = useState<number[]>(
    scope.episodes.slice(0, 10).map((episode) => episode.episode_index),
  );
  // The episode grid looks each one up (thousands of checkboxes).
  const chosenEpisodes = useMemo(() => new Set(episodes), [episodes]);
  const [cameras, setCameras] = useState<string[]>(
    orderWorkflowCameras(scope.video_keys).slice(0, 1),
  );
  const [sameSetup, setSameSetup] = useState(false);
  // Robot body (state-driven) masks: one switch and one recording pose per dataset.
  const [robotSettings, setRobotSettings] = useState<RobotBodySettings>(
    emptyRobotBodySettings,
  );
  const {
    sharedRender,
    setSharedRender,
    applyHosts,
    applyStates,
    applyMessage,
    setApplyMessage,
    applyHandles,
    registerApply,
    reportApply,
    applyRobot,
    robotRelease,
    applyHostRef,
  } = useWorkflowSharedApply();
  const [batches, setBatches] = useState<SegmentationBatchRow[]>([]);
  // Offset of the next older page of the batch list, null when all are loaded.
  const [batchCursor, setBatchCursor] = useState<number | null>(null);
  const [batch, setBatch] = useState<SegmentationBatch | null>(null);
  // Bumped by every full batch from an action (approve, attach, stop …): the
  // summary poll in flight is dropped so it cannot undo that answer.
  const [batchRevision, setBatchRevision] = useState(0);
  const applyBatch = (next: SegmentationBatch) => {
    setBatch(next);
    setBatchRevision((value) => value + 1);
  };
  const [review, setReview] = useState<Review | null>(null);
  // The item open now, for a request that ends after the person moved on.
  const openReview = useRef<Review | null>(null);
  useEffect(() => {
    openReview.current = review;
  }, [review]);
  const [dirtyItems, setDirtyItems] = useState<Set<string>>(new Set());
  const [outputName, setOutputName] = useState(() =>
    defaultSegmentationOutputName(datasetName),
  );
  // Until the name is typed, it follows the open batch's episode range.
  const [outputNameEdited, setOutputNameEdited] = useState(false);
  const [outputTaken, setOutputTaken] = useState<string | null>(null);
  const [exportScope, setExportScope] = useState<"batch" | "group">("batch");
  const [approvedOnly, setApprovedOnly] = useState(false);
  const [exportHistory, setExportHistory] = useState<Job[]>([]);
  const [recomputeStatistics, setRecomputeStatistics] = useState(false);
  const [exportEpisodes, setExportEpisodes] = useState<"processed" | "all">(
    "processed",
  );
  const [includeAnnotations, setIncludeAnnotations] = useState(false);
  const [exportBackground, setExportBackground] =
    useState<ExportBackground>("preview");
  // One edge margin for every approved preview; null keeps each one's own.
  const [exportMargin, setExportMargin] = useState<number | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // The last failure shown: the line is an alert while it shows it.
  const [shownFailure, setShownFailure] = useState<string | null>(null);
  // Where the editor on screen puts its own line: in the dock at the bottom,
  // above this screen's line, so both stay in view.
  const [editorMessageHost, setEditorMessageHost] =
    useState<HTMLElement | null>(null);
  // Step 1 with the object column beside the frame: both lines go to that
  // column's foot, above 저장·취소, where they cover nothing. The
  // editor on screen sets it (null when stacked or in another step).
  const [footMessageHost, setFootMessageHost] = useState<HTMLElement | null>(
    null,
  );
  /** Say a failed request on the line, as a failure (stable for children). */
  const sayFailure = useCallback(
    (text: string) => showFailure(text, setMessage, setShownFailure),
    [],
  );
  // A failed batch status check: shown in the review step, not over the
  // message line, and cleared by the next check that works.
  const [batchPollError, setBatchPollError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The batch-prepare job (full-content source check) while it runs.
  const [prepareJob, setPrepareJob] = useState<Job | null>(null);
  // The prepare job whose end was handled (its batch opened or failure said).
  const handledPrepare = useRef<string | null>(null);
  const [exportQueued, setExportQueued] = useState(false);
  // The export request is on its way: the button says so until it answers.
  const [exportPending, setExportPending] = useState(false);
  const [itemFilter, setItemFilter] = useState<BatchItemFilter>("all");
  const [cameraFilter, setCameraFilter] = useState("");
  const [signalFilter, setSignalFilter] = useState<BatchSignalFilter>("all");
  const [itemOrder, setItemOrder] = useState<BatchItemOrder>("batch");
  // After an approval the next unapproved row opens.
  const [advanceAfterApprove, setAdvanceAfterApprove] = useState(true);
  // Bulk approval, an object shared to many episodes or a group stop, while
  // it runs (startedAt: Date.now() at its start, for the remaining time).
  const [bulk, setBulk] = useState<BulkRun | null>(null);
  const bulkStop = useRef(false);
  const bulkAbort = useRef<AbortController | null>(null);
  /** Show a bulk run's progress; the returned function reports `done`. */
  const startBulk = (label: string, total: number) => {
    const startedAt = Date.now();
    bulkStop.current = false;
    setBulk({ label, done: 0, total, startedAt });
    return (done: number) => {
      if (mounted.current) setBulk({ label, done, total, startedAt });
    };
  };
  // Whether step 1 would save the open template unchanged (null: unknown).
  const [templateMatches, setTemplateMatches] = useState<boolean | null>(null);
  // The version of the open template step 1 took (opened or saved it as),
  // to tell its own changes from the template's (a step 3 share saves it).
  const [templateBase, setTemplateBase] = useState<{
    id: string;
    signature: string;
  } | null>(null);
  const [episodeText, setEpisodeText] = useState("");
  const [episodeTextError, setEpisodeTextError] = useState<string | null>(null);
  // Episodes per "다음 N개"/"무작위 N개"; null follows one batch's worth.
  // What the person typed in step 2's 개수 field; null shows the default.
  const [pickText, setPickText] = useState<string | null>(null);
  // One step on screen at a time; every step stays mounted so editors, polling and
  // the per-camera apply handles keep working while another step is shown.
  const [step, setStep] = useState<SegmentationStep>(initialPlace.step ?? 1);
  // The step's forward move lives in the page band (moved, one element).
  const bandHost = useBandHost();
  const [activeCamera, setActiveCamera] = useState(() => {
    const ordered = orderWorkflowCameras(scope.video_keys);
    return initialPlace.camera && ordered.includes(initialPlace.camera)
      ? initialPlace.camera
      : (ordered[0] ?? "");
  });
  // Step 1 side by side: the settings' height and the camera tabs' size, for
  // the stylesheet (they are mounted again when a review closes).
  const sampleStepRef = useRef<HTMLElement | null>(null);
  useSideLayoutSizes(sampleStepRef, !review);
  const reviewDrafts = useRef<Record<string, SegmentationDraft>>({});
  // The whole list's order when the open row was approved (before that
  // approval), until another row opens: [ / ] go on from its place there.
  const approvedOrder = useRef<{
    batchId: string;
    itemId: string;
    order: BatchItemOrder;
    ids: string[];
  } | null>(null);
  // An object just saved on the reviewed episode, offered to the template and
  // to this batch's other episodes of the same camera.
  const [sharable, setSharable] = useState<{
    item: SegmentationBatchItem;
    object: ConfirmedSegmentationObject;
  } | null>(null);
  const invalidationRequests = useRef(new Set<string>());
  // Items whose approval the user agreed to give up in this review.
  const revocationConfirmed = useRef(new Set<string>());
  const batchRequest = useRef<{ signature: string; key: string } | null>(null);
  const exportRequest = useRef<{ signature: string; key: string } | null>(null);
  const mounted = useRef(true);
  const loadGeneration = useRef(0);
  // What the screen could not read (a list on opening, a batch it opened):
  // each says so with 「다시 시도」, which reads it again.
  const [readFailures, setReadFailures] = useState<{
    templates?: string;
    batches?: string;
    batch?: { id: string; reason: string };
  }>({});
  const [readAttempts, setReadAttempts] = useState({
    templates: 0,
    batches: 0,
  });

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // The list load below runs once; it opens a batch through the latest handler.
  const selectBatchRef = useRef(selectBatch);
  useEffect(() => {
    selectBatchRef.current = selectBatch;
  });
  // The template and batch lists are read apart: one failing leaves the
  // other, and the failure says which list with 「다시 시도」.
  useEffect(() => {
    if (!currentProfile) return;
    let active = true;
    void listSegmentationTemplates(currentProfile.id)
      .then((templateResult) => {
        if (!active) return;
        setTemplates(
          templateResult.templates.filter(
            (item) => item.dataset_id === datasetId,
          ),
        );
        setReadFailures((current) => ({ ...current, templates: undefined }));
      })
      .catch((error) => {
        if (active)
          setReadFailures((current) => ({
            ...current,
            templates: errorMessage(error),
          }));
      });
    return () => {
      active = false;
    };
  }, [currentProfile, datasetId, readAttempts.templates]);
  useEffect(() => {
    if (!currentProfile) return;
    let active = true;
    void listSegmentationBatches(currentProfile.id, datasetId)
      .then((batchResult) => {
        if (!active) return;
        const rows = batchResult.batches.filter(
          (item) => item.dataset_id === datasetId,
        );
        setBatches(rows);
        setBatchCursor(
          batchResult.batches.length >= SEGMENTATION_BATCH_PAGE
            ? SEGMENTATION_BATCH_PAGE
            : null,
        );
        setReadFailures((current) => ({ ...current, batches: undefined }));
        // Reopening the page returns to the batch it had open, or else to
        // the newest batch with unapproved videos (once, also after a retry).
        if (restoreStarted.current) return;
        restoreStarted.current = true;
        const wanted =
          initialPlace.batch ?? newestUnfinishedBatch(rows)?.id ?? null;
        if (wanted)
          void selectBatchRef
            .current(wanted)
            .finally(() => setPlaceRestored(true));
        else setPlaceRestored(true);
      })
      .catch((error) => {
        if (active)
          setReadFailures((current) => ({
            ...current,
            batches: errorMessage(error),
          }));
      });
    return () => {
      active = false;
    };
  }, [currentProfile, datasetId, initialPlace, readAttempts.batches]);
  useEffect(() => {
    if (!currentProfile) return;
    let active = true;
    // A preparation still running for this dataset (the page was reloaded or
    // left meanwhile) is followed again and opens its batch when done.
    void listJobs(currentProfile.id, undefined, {
      limit: 1,
      datasetId,
      kind: "segmentation.batch_prepare",
      activeOnly: true,
    })
      .then(([job]) => {
        // A job just started here wins; another profile's job is dropped.
        if (active)
          setPrepareJob((current) =>
            current?.profile_id === currentProfile.id ? current : (job ?? null),
          );
      })
      .catch((error) => {
        if (active)
          showFailure(errorMessage(error), setMessage, setShownFailure);
      });
    return () => {
      active = false;
    };
  }, [currentProfile, datasetId, initialPlace]);

  // Coverage marks (step 2) and other users' work on this dataset are hints:
  // without them the controls still work, so a failure only leaves them out.
  const { coverage, activity, setHintsRevision } = useWorkflowHints(
    currentProfile,
    datasetId,
  );

  // The preparation is followed outside `busy`: steps, review and other
  // batches stay usable while the source is checked.
  const preparingId =
    prepareJob && !isTerminalJob(prepareJob.status) ? prepareJob.id : "";
  usePolling(
    async () => {
      if (!preparingId) return null;
      const job = await getJob(preparingId);
      if (!mounted.current) return null;
      setPrepareJob(job);
      if (!isTerminalJob(job.status)) return PREPARE_POLL_MS;
      await finishPrepare(job);
      return null;
    },
    preparingId,
    Boolean(preparingId && currentProfile),
  );

  // Summary polls (statuses, progress, review fields) every 2.5 s while
  // previews wait or run, every 30 s otherwise, never while the tab is hidden.
  // Specs and full results load when an item is opened.
  const batchId = batch?.id;
  usePolling(
    async (signal) => {
      if (!batchId || !currentProfile) return null;
      try {
        const summary = await getSegmentationBatch(batchId, currentProfile.id, {
          detail: "summary",
          signal,
        });
        if (signal.aborted) return null;
        setBatchPollError(null);
        setBatch((current) =>
          current ? mergeBatchSummary(current, summary) : current,
        );
        return pollDelay(
          batchIsBusy(summary),
          BATCH_BUSY_POLL_MS,
          BATCH_IDLE_POLL_MS,
        );
      } catch (error) {
        if (signal.aborted) return null;
        setBatchPollError(errorMessage(error));
        return BATCH_ERROR_POLL_MS;
      }
    },
    `${batchId ?? ""}:${currentProfile?.id ?? ""}:${batchRevision}`,
    Boolean(batchId && currentProfile),
  );

  // The open batch's approvals also update its row in the batch list.
  useEffect(() => {
    if (!batch) return;
    const approvedNow = batch.items.filter(
      (item) => item.review_status === "approved",
    ).length;
    setBatches((items) => {
      const index = items.findIndex((row) => row.id === batch.id);
      if (
        index === -1 ||
        items[index].approved_count === undefined ||
        items[index].approved_count === approvedNow
      )
        return items;
      const next = [...items];
      next[index] = { ...items[index], approved_count: approvedNow };
      return next;
    });
  }, [batch]);

  // The end of a batch's mask generation is said once, with its outcome
  // (a stopped batch already said so when it was stopped).
  const batchWasBusy = useRef<{ id: string; busy: boolean } | null>(null);
  useEffect(() => {
    if (!batch) {
      batchWasBusy.current = null;
      return;
    }
    const busyNow = batchIsBusy(batch);
    const before = batchWasBusy.current;
    batchWasBusy.current = { id: batch.id, busy: busyNow };
    if (before?.id === batch.id && before.busy && !busyNow && !batch.stopped_at)
      setMessage(
        `작업 묶음의 마스크 생성이 모두 끝났습니다 · ${batchOutcomeText(
          batch.items,
          (item) => dirtyItems.has(item.id) || !!item.edited_at,
        )}`,
      );
  }, [batch, dirtyItems]);

  // Export jobs that included this batch, followed while one runs.
  const [historyRevision, setHistoryRevision] = useState(0);
  const exportsRunning = useRef<Set<string>>(new Set());
  usePolling(
    async (signal) => {
      if (!batchId || !currentProfile) return null;
      const jobs = await listSegmentationBatchExports(
        batchId,
        currentProfile.id,
      );
      if (signal.aborted) return null;
      setExportHistory(jobs);
      // An export that ended may have found the source's files changed:
      // the batch is read again now, not at the next idle poll.
      const running = new Set(
        jobs.filter((job) => !isTerminalJob(job.status)).map((job) => job.id),
      );
      if ([...exportsRunning.current].some((id) => !running.has(id)))
        setBatchRevision((value) => value + 1);
      exportsRunning.current = running;
      return running.size > 0 ? EXPORT_HISTORY_POLL_MS : null;
    },
    `${batchId ?? ""}:${currentProfile?.id ?? ""}:${historyRevision}`,
    Boolean(batchId && currentProfile),
  );
  useEffect(() => {
    setExportHistory([]);
    exportsRunning.current = new Set();
    setExportScope("batch");
    setApprovedOnly(false);
    // A name typed for another batch does not carry over.
    setOutputNameEdited(false);
  }, [batchId]);
  // What a share left undone on the open batch: kept from before (the page
  // was left mid-share, or reloaded), and told when a share of it ends.
  const openProfileId = currentProfile?.id;
  const [shareRetry, setShareRetry] = useShareRetry(batchId, openProfileId);

  // The step, open batch and camera tab go into the address (a reload or a
  // shared link returns here) and this tab's memory (the rail's links keep
  // only the dataset). Written once the place from the address was opened.
  useSegmentationLocationSync({
    placeRestored,
    currentProfile,
    datasetId,
    step,
    batchId,
    activeCamera,
    pathname,
    searchParams,
  });

  // A share or bulk approval runs from this page: leaving asks first.
  useBeforeUnloadWarning(bulk !== null);

  // Warnings the batch would carry (objects that only the representative
  // episode gets), read before "생성" rather than after.
  const cameraSelection = JSON.stringify(cameras);
  const activeTemplate = templates.find((item) => item.id === templateId);
  const templateRevision = activeTemplate?.updated_at;
  const openTemplateCameras = activeTemplate?.cameras;
  const templateSignature = useMemo(
    () =>
      openTemplateCameras
        ? templateCamerasSignature(openTemplateCameras)
        : null,
    [openTemplateCameras],
  );
  // Step 1 against the open template: its own unsaved changes, or a template
  // saved since by a step 3 share (which step 1 may not show).
  const standing = templateStanding(
    templateMatches,
    templateBase?.id === templateId ? templateBase.signature : null,
    templateSignature,
  );
  const reuseWarnings = useReuseWarnings(
    templateId,
    templateRevision,
    currentProfile,
    cameraSelection,
    sameSetup,
  );

  const captureDraft = useCallback(
    (videoKey: string, draft: SegmentationDraft) => {
      if (review) reviewDrafts.current[review.item.id] = draft;
      else {
        setCameraSourceEpisodes((current) => ({
          ...current,
          [videoKey]: representative,
        }));
        setEpisodeDrafts((current) => ({
          ...current,
          [`${videoKey}:${representative}`]: draft,
        }));
        setCameraDrafts((current) =>
          current[videoKey] === draft
            ? current
            : { ...current, [videoKey]: draft },
        );
      }
    },
    [review, representative],
  );

  const invalidateReview = useCallback(() => {
    if (!review || !batch || !currentProfile) return;
    const itemId = review.item.id;
    setDirtyItems((current) => new Set(current).add(itemId));
    setExportQueued(false);
    if (invalidationRequests.current.has(itemId)) return;
    invalidationRequests.current.add(itemId);
    void invalidateSegmentationBatchItem(batch.id, itemId, currentProfile.id)
      .then((next) => {
        if (mounted.current) applyBatch(next);
      })
      .catch((error) => {
        invalidationRequests.current.delete(itemId);
        if (mounted.current)
          showFailure(errorMessage(error), setMessage, setShownFailure);
      });
  }, [review, batch?.id, currentProfile]); // eslint-disable-line react-hooks/exhaustive-deps -- bind only the current review identity

  // An output or candidate change on an approved item revokes its approval:
  // asked once per item until it is approved again.
  const reviewItemId = review?.item.id;
  const reviewApproved =
    batch?.items.find((item) => item.id === reviewItemId)?.review_status ===
    "approved";
  const confirmReviewChange = useCallback(() => {
    if (
      !reviewItemId ||
      !reviewApproved ||
      revocationConfirmed.current.has(reviewItemId)
    )
      return true;
    const confirmed = window.confirm(
      "이 영상은 승인된 상태입니다. 출력 배경·경계 여유·후보 선택을 바꾸면 승인이 해제되고, 다시 적용해서 승인해야 내보낼 수 있습니다. 바꿀까요?",
    );
    if (confirmed) revocationConfirmed.current.add(reviewItemId);
    return confirmed;
  }, [reviewItemId, reviewApproved]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (error) {
      if (mounted.current)
        showFailure(errorMessage(error), setMessage, setShownFailure);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  /** Step 1 as a template save; null while no camera has objects. */
  const templateInput = useMemo(
    () =>
      workflowTemplateInput(
        currentProfile,
        scope,
        cameraDrafts,
        templateName,
        datasetId,
        cameraSourceEpisodes,
        representative,
      ),
    [
      currentProfile,
      scope,
      cameraDrafts,
      templateName,
      datasetId,
      cameraSourceEpisodes,
      representative,
    ],
  );

  // Whether step 1 holds changes the saved template does not (the batch runs
  // the saved one). Asked shortly after the last change; reads no file.
  const templateInputText = useMemo(
    () => (templateInput ? JSON.stringify(templateInput) : ""),
    [templateInput],
  );
  useEffect(() => {
    setTemplateMatches(null);
    if (!templateId || !templateInputText) return;
    const input = JSON.parse(templateInputText) as SegmentationTemplateInput;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void compareSegmentationTemplate(
        templateId,
        { ...input, name: input.name || "템플릿" },
        controller.signal,
      )
        .then((answer) => {
          if (!controller.signal.aborted) setTemplateMatches(answer.matches);
        })
        // A hint only: without an answer no warning is shown.
        .catch(() => undefined);
    }, 600);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [templateId, templateRevision, templateInputText]);

  const {
    applyTemplate,
    saveTemplate,
    archiveTemplate,
    loadArchivedTemplates,
    restoreTemplate,
  } = useTemplateActions({
    standing,
    templates,
    templateId,
    templateName,
    activeTemplate,
    templateInput,
    archivedTemplates,
    currentProfile,
    openProfileDialog,
    scope,
    datasetId,
    mounted,
    run,
    setTemplates,
    setArchivedTemplates,
    setTemplateId,
    setTemplateName,
    setTemplateMatches,
    setTemplateBase,
    setCameraDrafts,
    setEpisodeDrafts,
    setRepresentative,
    setEditorRevision,
    setCameras,
    setSameSetup,
    setSharedRender,
    setReview,
    setMessage,
    setShownFailure,
  });

  function openBatch(next: SegmentationBatch) {
    applyBatch(next);
    setStep(3);
    setReview(null);
    setDirtyItems(new Set());
    setExportQueued(false);
  }

  async function reloadBatches() {
    if (!currentProfile) return;
    const result = await listSegmentationBatches(currentProfile.id, datasetId);
    if (!mounted.current) return;
    setBatches(result.batches.filter((item) => item.dataset_id === datasetId));
    setBatchCursor(
      result.batches.length >= SEGMENTATION_BATCH_PAGE
        ? SEGMENTATION_BATCH_PAGE
        : null,
    );
  }

  /** "이전 묶음 더 보기": the next older page of the batch list. */
  async function loadMoreBatches() {
    if (!currentProfile || batchCursor === null) return;
    const offset = batchCursor;
    await run(async () => {
      const result = await listSegmentationBatches(
        currentProfile.id,
        datasetId,
        { offset },
      );
      setBatches((items) => [
        ...items,
        ...result.batches.filter(
          (row) =>
            row.dataset_id === datasetId &&
            !items.some((item) => item.id === row.id),
        ),
      ]);
      setBatchCursor(
        result.batches.length >= SEGMENTATION_BATCH_PAGE
          ? offset + SEGMENTATION_BATCH_PAGE
          : null,
      );
    });
  }

  function selectBatch(id: string): Promise<void> {
    setReview(null);
    setDirtyItems(new Set());
    setExportQueued(false);
    if (!id || !currentProfile) {
      setBatch(null);
      return Promise.resolve();
    }
    return run(async () => {
      let loaded: SegmentationBatch;
      try {
        loaded = await getSegmentationBatch(id, currentProfile.id);
      } catch (error) {
        // Said once, beside 「다시 시도」, which reads it again.
        if (mounted.current)
          setReadFailures((current) => ({
            ...current,
            batch: { id, reason: errorMessage(error) },
          }));
        return;
      }
      setReadFailures((current) => ({ ...current, batch: undefined }));
      if (loaded.dataset_id !== datasetId)
        throw new Error(
          "링크의 작업 묶음은 다른 데이터셋의 작업입니다. 왼쪽 레일에서 그 데이터셋을 고르세요.",
        );
      applyBatch(loaded);
      // A group's batch from an older page joins the list.
      setBatches((items) =>
        items.some((item) => item.id === loaded.id)
          ? items
          : [...items, batchListRow(loaded)],
      );
    });
  }

  /**
   * The preparation job ended: open its batch, or say why it failed. Once per
   * job, whether the poll or the cancel control saw the end first.
   */
  async function finishPrepare(job: Job) {
    if (!currentProfile || handledPrepare.current === job.id) return;
    handledPrepare.current = job.id;
    const createdId = job.result?.batch_id;
    if (job.status !== "succeeded" || typeof createdId !== "string") {
      if (job.status === "cancelled")
        setMessage("일괄 작업 준비를 취소했습니다.");
      else
        showFailure(
          `일괄 작업 준비 실패: ${failedJobText(job)}`,
          setMessage,
          setShownFailure,
        );
      return;
    }
    try {
      const created = await getSegmentationBatch(createdId, currentProfile.id);
      if (!mounted.current) return;
      const ids = job.result?.batch_ids;
      const count = Array.isArray(ids) ? ids.length : 1;
      setPrepareJob(null);
      setHintsRevision((value) => value + 1);
      if (count > 1) await reloadBatches();
      else
        setBatches((items) => [
          batchListRow(created),
          ...items.filter((item) => item.id !== created.id),
        ]);
      if (review) {
        setMessage(
          `작업 묶음${count > 1 ? ` ${count}개(그룹)` : ""}을 등록했습니다. 검토 중인 영상을 마친 뒤 작업 묶음 목록에서 여세요.`,
        );
        return;
      }
      openBatch(created);
      setMessage(createdMessage(created, count));
    } catch (error) {
      if (mounted.current)
        showFailure(errorMessage(error), setMessage, setShownFailure);
    }
  }

  async function startBatch() {
    if (!currentProfile) {
      openProfileDialog();
      return;
    }
    const planned = batchPlan(episodes.length, cameras.length);
    // A group queues every preview at once on the shared GPU queue.
    if (
      planned.batches > 1 &&
      !window.confirm(
        `영상 ${planned.items}개를 작업 묶음 ${planned.batches}개(묶음당 에피소드 최대 ${planned.perBatch}개)로 나눠 GPU 대기열에 한꺼번에 등록합니다. 모두 끝날 때까지 편집기의 '선택 에피소드 전체 적용' 같은 다른 영상 전체 미리보기는 이 작업들 뒤에서 기다립니다(한 프레임 샘플은 먼저 처리됩니다). 잘못 등록했다면 3단계의 '그룹 전체 중지'로 한 번에 멈출 수 있습니다. 등록할까요?`,
      )
    )
      return;
    await run(async () => {
      const input = {
        profile_id: currentProfile.id,
        template_id: templateId,
        dataset_id: datasetId,
        fingerprint: scope.fingerprint,
        episode_indices: [...episodes].sort((a, b) => a - b),
        video_keys: cameras,
        same_camera_setup_confirmed: sameSetup,
      };
      const signature = JSON.stringify(input);
      if (batchRequest.current?.signature !== signature)
        batchRequest.current = { signature, key: crypto.randomUUID() };
      if (
        scope.metadata_revision &&
        (!scope.fingerprint || planned.batches > 1)
      ) {
        // A job checks the whole source and registers the batch (a group of
        // them past one batch); it is followed outside `busy`.
        const { fingerprint: _fingerprint, ...pending } = input;
        void _fingerprint;
        const job = await prepareSegmentationBatch({
          ...pending,
          metadata_revision: scope.metadata_revision,
          idempotency_key: batchRequest.current.key,
        });
        // Asked again (the same request key), a finished job reopens its batch.
        handledPrepare.current = null;
        setPrepareJob(job);
        if (isTerminalJob(job.status)) await finishPrepare(job);
        else
          setMessage(
            "원본 확인과 작업 묶음 등록을 시작했습니다. 기다리는 동안 다른 단계를 볼 수 있고, 끝나면 묶음이 열립니다.",
          );
        return;
      }
      const created = await createSegmentationBatch({
        ...input,
        idempotency_key: batchRequest.current.key,
      });
      setBatches((items) => [
        batchListRow(created),
        ...items.filter((item) => item.id !== created.id),
      ]);
      setHintsRevision((value) => value + 1);
      openBatch(created);
      setMessage(createdMessage(created, 1));
    });
  }

  const { stopBatch, stopGroup, rerunStopped, rerunItems, approveClean } =
    useBatchRunActions({
      batch,
      currentProfile,
      review,
      dirtyItems,
      run,
      applyBatch,
      startBulk,
      bulkStop,
      bulkAbort,
      mounted,
      reviewDrafts,
      invalidationRequests,
      setBatch,
      setBatchRevision,
      setBulk,
      setDirtyItems,
      setReview,
      setMessage,
      setShownFailure,
    });

  const isDirty = (item: SegmentationBatchItem) =>
    dirtyItems.has(item.id) || !!item.edited_at;
  // The list as shown; [ / ] and "승인 후 다음" follow the same order.
  const visibleOf = (items: SegmentationBatchItem[]) =>
    orderBatchItems(
      items.filter(
        (item) =>
          batchItemMatches(item, isDirty(item), itemFilter) &&
          batchItemSignalMatches(item, isDirty(item), signalFilter) &&
          (!cameraFilter || item.video_key === cameraFilter),
      ),
      itemOrder,
      isDirty,
    );

  /**
   * Open the previous or next row of the list as shown, counted from the open
   * row's place in the whole list: an approval can take it out of the shown
   * rows ("검토 대기") or move it ("의심 항목 먼저"), so its place then is the
   * one it had when it was approved.
   */
  function openAdjacent(step: 1 | -1) {
    if (!batch || busy) return;
    const remembered = approvedOrder.current;
    const byId = new Map(batch.items.map((item) => [item.id, item]));
    const order =
      remembered?.batchId === batch.id &&
      remembered.itemId === review?.item.id &&
      remembered.order === itemOrder
        ? remembered.ids
            .map((id) => byId.get(id))
            .filter((item): item is SegmentationBatchItem => !!item)
        : orderBatchItems(batch.items, itemOrder, isDirty);
    const next = adjacentShownItem(
      order,
      visibleOf(batch.items),
      review?.item.id,
      step,
      batchItemOpenable,
    );
    if (next) void loadItem(next);
    else
      setMessage(
        step === 1 ? "목록의 마지막 영상입니다." : "목록의 첫 영상입니다.",
      );
  }
  const reviewList = useReviewListKeys(openAdjacent, step, reviewItemId);

  const reviewBannerRef = useRef<HTMLDivElement>(null);
  const revealReview = useRef(false);
  const reviewKey = review?.key;
  useEffect(() => {
    if (!reviewKey || !revealReview.current) return;
    revealReview.current = false;
    const banner = reviewBannerRef.current;
    if (!banner) return;
    banner.scrollIntoView({ block: "start" });
    banner.focus({ preventScroll: true });
  }, [reviewKey]);

  /**
   * Open a batch item in the review editor. `reveal` (「열어 검토」, the
   * confirm queue's 「편집기에서 열기」) scrolls the editor into view and
   * moves focus to it; moves from the editor itself leave the page where it is.
   */
  async function loadItem(item: SegmentationBatchItem, reveal = false) {
    if (!currentProfile || !batch) return;
    approvedOrder.current = null;
    const generation = ++loadGeneration.current;
    await run(async () => {
      let spec = item.spec;
      let preview = item.result ?? null;
      if (item.preview_id && item.job_status === "succeeded") {
        const loaded = await getSegmentationPreview(
          item.preview_id,
          currentProfile.id,
        );
        spec = loaded.spec;
        preview = loaded.result;
      }
      // Summary polls carry no specs: read the item's from the full batch.
      if (!spec)
        spec = (
          await getSegmentationBatch(batch.id, currentProfile.id)
        ).items.find((entry) => entry.id === item.id)?.spec;
      if (!spec)
        throw new Error(
          "이 영상의 작업 설정을 읽지 못했습니다. 실패 항목 재시도 후 다시 확인하세요.",
        );
      if (!mounted.current || generation !== loadGeneration.current) return;
      const draft =
        reviewDrafts.current[item.id] ?? draftFromSegmentationSpec(spec);
      // An edited item opens on its saved objects, not on the outdated
      // preview. That preview's masks still serve an apply with its mask
      // inputs (an output-only change, also after a reload): a re-render,
      // not a new segmentation.
      const dirty = isDirty(item);
      setReview({
        item,
        draft,
        preview: dirty ? null : preview,
        reusable:
          dirty && preview && item.job_status === "succeeded"
            ? { preview, draft: draftFromSegmentationSpec(spec) }
            : null,
        key: `${batch.id}:${item.id}:${generation}`,
      });
      revealReview.current = reveal;
      setStep(3);
      setMessage(null);
    });
  }

  /**
   * The batch in full, if it is still the open one: summary answers and
   * polls carry no group counts, which a share or a workspace save that
   * revoked approvals changed. The summary poll restarts from it.
   */
  async function reloadBatch(batchId: string, profileId: string) {
    if (!mounted.current) return;
    try {
      const full = await getSegmentationBatch(batchId, profileId);
      if (mounted.current)
        setBatch((current) => (current?.id === full.id ? full : current));
    } catch {
      // The summary poll still follows the items.
    }
    if (mounted.current) setBatchRevision((value) => value + 1);
  }
  // Kept while the open batch and profile stay (the editors are memoized);
  // reloadBatch reads only refs and state setters.
  const reloadOpenBatch = useCallback(() => {
    if (batchId && openProfileId) void reloadBatch(batchId, openProfileId);
  }, [batchId, openProfileId]);

  const { shareObject, retryShare } = useShareActions({
    batch,
    currentProfile,
    templates,
    sharable,
    shareRetry,
    run,
    startBulk,
    reloadBatch,
    bulkStop,
    mounted,
    reviewDrafts,
    setBatch,
    setBulk,
    setTemplates,
    setSharable,
    setMessage,
  });

  async function onPreviewReady(preview: SegmentationPreviewResult) {
    if (!batch || !review || !currentProfile) return;
    const next = await attachSegmentationBatchPreview(
      batch.id,
      review.item.id,
      currentProfile.id,
      preview.preview_id,
    );
    applyBatch(next);
    invalidationRequests.current.delete(review.item.id);
    setDirtyItems((current) => {
      const nextDirty = new Set(current);
      nextDirty.delete(review.item.id);
      return nextDirty;
    });
  }

  async function approveItem(preview: SegmentationPreviewResult) {
    if (!batch || !review || !currentProfile) return;
    const name = `Episode ${review.item.episode_index} · ${cameraLabel(review.item.video_key)}`;
    // The person may move on (] or another row's 열어 검토) while it waits,
    // also away and back to this video: each opening is a new review, and
    // its editor did not ask for this approval.
    const movedOn = () => openReview.current !== review;
    let response: Awaited<ReturnType<typeof approveSegmentationBatchItem>>;
    try {
      response = await approveSegmentationBatchItem(
        batch.id,
        review.item.id,
        currentProfile.id,
        preview.recipe_hash,
      );
    } catch (error) {
      // The editor that asked shows another video now: say it here, with
      // the video's name. Still on it, its editor says.
      if (!movedOn()) throw error;
      showFailure(
        `${name} 승인 실패: ${errorMessage(error)}`,
        setMessage,
        setShownFailure,
      );
      return;
    }
    applyBatch(response.batch);
    revocationConfirmed.current.delete(review.item.id);
    if (movedOn()) {
      // Approved late: the video on screen stays (no jump to the next).
      setMessage(doneNotice(`${name} 승인 완료`));
      return;
    }
    approvedOrder.current = {
      batchId: batch.id,
      itemId: review.item.id,
      order: itemOrder,
      ids: orderBatchItems(batch.items, itemOrder, isDirty).map(
        (item) => item.id,
      ),
    };
    const label = `Episode ${review.item.episode_index} · ${cameraLabel(review.item.video_key)} 승인 완료`;
    // The next row of the list as it was shown (an approved row can leave a
    // "검토 대기" view), in its state after this approval.
    const fresh = new Map(response.batch.items.map((item) => [item.id, item]));
    const next = advanceAfterApprove
      ? adjacentItem(
          visibleOf(batch.items).map((item) => fresh.get(item.id) ?? item),
          review.item.id,
          1,
          (item) =>
            batchItemOpenable(item) && item.review_status !== "approved",
        )
      : null;
    setMessage(
      next
        ? `${label} · 다음: Episode ${next.episode_index} · ${cameraLabel(next.video_key)}`
        : label,
    );
    if (next) void loadItem(next);
  }

  /**
   * A batch whose source changed cannot be exported: step 2 is filled with
   * its template, episodes and cameras to make it again on the new source.
   * Approvals do not carry over (they were given on the old content).
   */
  function prepareAgain(source: SegmentationBatch) {
    const template = templates.find((item) => item.id === source.template_id);
    // The template already open keeps step 1 as it is.
    if (template && template.id !== templateId && !applyTemplate(template.id))
      return;
    const wanted = source.episode_indices ?? [
      ...new Set(source.items.map((item) => item.episode_index)),
    ];
    const kept = wanted.filter((episode) => allEpisodes.includes(episode));
    setEpisodes(kept);
    setCameras(
      (
        source.video_keys ?? [
          ...new Set(source.items.map((item) => item.video_key)),
        ]
      ).filter((key) => scope.video_keys.includes(key)),
    );
    setSameSetup(source.same_camera_setup_confirmed ?? false);
    setStep(2);
    setMessage(
      [
        "2단계에 이전 묶음의 에피소드와 카메라를 채웠습니다. 확인한 뒤 생성하세요. 이전 묶음의 승인은 옮겨지지 않아 새 묶음에서 다시 승인해야 합니다.",
        template
          ? null
          : "이 묶음의 템플릿이 목록에 없습니다(보관됨). 1단계에서 템플릿을 고르거나 '보관된 템플릿'에서 되살리세요.",
        kept.length < wanted.length
          ? `원본에 없는 에피소드 ${wanted.length - kept.length}개는 뺐습니다.`
          : null,
      ]
        .filter(Boolean)
        .join(" "),
    );
  }

  async function exportBatch() {
    if (!batch || !currentProfile) return;
    const target = groupScope ? "group" : "batch";
    await run(async () => {
      const signature = JSON.stringify([
        batch.id,
        currentProfile.id,
        outputName.trim(),
        recomputeStatistics,
        exportEpisodes,
        includeAnnotations,
        exportBackground,
        exportMargin,
        target,
        approvedOnly,
      ]);
      if (exportRequest.current?.signature !== signature)
        exportRequest.current = { signature, key: crypto.randomUUID() };
      setExportPending(true);
      try {
        await exportSegmentationBatch(
          batch.id,
          currentProfile.id,
          exportRequest.current.key,
          outputName.trim(),
          recomputeStatistics,
          exportEpisodes,
          includeAnnotations,
          exportBackground,
          { scope: target, approvedOnly, edgeMarginPx: exportMargin },
        );
      } finally {
        if (mounted.current) setExportPending(false);
      }
      setExportQueued(true);
      setHistoryRevision((value) => value + 1);
      setMessage(
        "하나의 전체 데이터셋 생성 작업을 등록했습니다. 출력 카드의 '이전 출력'이나 작업 기록에서 진행 상황을 확인하세요.",
      );
    });
  }

  const workflowCameras = useMemo(
    () => orderWorkflowCameras(scope.video_keys),
    [scope.video_keys],
  );
  /**
   * What each step-1 editor gets for its camera, kept as it was while nothing
   * in it changes: the editors are memoized, so one camera's edits or a batch
   * poll do not render the other cameras' editors again.
   */
  const cameraEditorProps = useMemo(
    () =>
      Object.fromEntries(
        workflowCameras.map((key) => {
          const sharedApply: SharedApply = {
            host: applyHosts[key] ?? null,
            render: sharedRender,
            register: registerApply,
            onState: reportApply,
          };
          // Other cameras' Instruction objects, offered as new objects (only
          // the Instruction goes: points and boxes belong to the other view).
          const importableObjects: ImportableObject[] = workflowCameras
            .filter((other) => other !== key)
            .flatMap((other) =>
              (cameraObjects[other] ?? [])
                .filter((object) => importedObjectPrompt(object, 1, 0) !== null)
                .map((object) => ({
                  label: `${cameraLabel(other)} · ${object.name}`,
                  object,
                })),
            );
          const onShow = () => setActiveCamera(key);
          return [key, { sharedApply, importableObjects, onShow }];
        }),
      ),
    [
      workflowCameras,
      applyHosts,
      sharedRender,
      registerApply,
      reportApply,
      cameraObjects,
    ],
  );
  const configuredCameras = workflowCameras.filter(
    (key) => applyStates[key]?.configured,
  );
  const applying = configuredCameras.some((key) => applyStates[key]?.running);
  /** Cameras are applied one at a time, so approve whatever is ready. */
  const approvableCameras = configuredCameras.filter(
    (key) => canApprove(applyStates[key]) && !applyStates[key]?.approved,
  );
  const allApproved =
    configuredCameras.length > 0 &&
    configuredCameras.every((key) => applyStates[key]?.approved);

  /** Apply to the given cameras; the ones without saved objects are skipped. */
  async function applyCameras(keys: readonly string[]) {
    const targets = keys.filter((key) => configuredCameras.includes(key));
    if (!targets.length) {
      setApplyMessage(
        "객체를 저장한 카메라가 없습니다. 먼저 객체를 설정하세요.",
      );
      return;
    }
    const skipped = keys.filter((key) => !targets.includes(key));
    setApplyMessage(
      skipped.length
        ? `객체가 없는 카메라는 건너뜁니다: ${skipped.map(cameraLabel).join(", ")}`
        : null,
    );
    // Each camera is its own GPU job; idle GPU workers take them in parallel.
    await Promise.all(targets.map((key) => applyHandles.current[key]?.apply()));
  }

  async function approveReadyCameras() {
    setApplyMessage(null);
    for (const key of approvableCameras)
      await applyHandles.current[key]?.approve();
  }
  const missingCameras = cameras.filter(
    (key) => !activeTemplate?.cameras.some((item) => item.video_key === key),
  );
  const count = episodes.length * cameras.length;
  const plan = batchPlan(episodes.length, cameras.length);
  // Past one batch, a prepared selection becomes a group of batches.
  const canGroup = !!scope.metadata_revision;
  const selectionTooLarge = plan.tooLarge || (plan.batches > 1 && !canGroup);
  const preparing = !!preparingId;
  const allEpisodes = scope.episodes.map((item) => item.episode_index);
  const coverageMarks = episodeCoverage(coverage, cameras);
  const coveredCount = allEpisodes.filter(
    (episode) => coverageMarks.get(episode) === "all",
  ).length;
  const pick = pickCountInput(
    pickText,
    episodesPerBatch(cameras.length),
    allEpisodes.length,
  );
  const otherProfiles = activity.filter(
    (entry) => entry.profile_id !== currentProfile?.id,
  );
  const manualOnlyBatch =
    cameras.length > 0 &&
    cameras.every((key) => {
      const template = activeTemplate?.cameras.find(
        (item) => item.video_key === key,
      );
      return (
        template?.camera_mode === "fixed" &&
        template.prompts.length === 0 &&
        template.manual_regions.length > 0
      );
    });
  const legacySetupUnconfirmed =
    !sameSetup &&
    !!activeTemplate?.cameras.some(
      (item) =>
        cameras.includes(item.video_key) &&
        item.camera_mode === "fixed" &&
        item.reuse_policy !== "text_by_default",
    );
  // Why "생성" is off; a too large selection and cameras missing from the
  // template have their own warnings.
  const startBlocker = batchStartBlocker({
    busy,
    preparing,
    modelConfigured: capabilities.configured,
    manualOnly: manualOnlyBatch,
    modelMessage: capabilities.message,
    templateId,
    episodes: episodes.length,
    cameras: cameras.length,
    legacySetupUnconfirmed,
  });
  const approved =
    batch?.items.filter((item) => item.review_status === "approved").length ??
    0;
  const stoppedItems =
    batch?.items.filter((item) => item.job_status === "cancelled").length ?? 0;
  const failedRerunnable =
    batch?.items.filter(
      (item) => batchItemRerunnable(item) && item.job_status !== "cancelled",
    ) ?? [];
  const guidanceFailures =
    batch?.items.filter(
      (item) =>
        (item.job_status === "failed" || item.job_status === "interrupted") &&
        item.error_code === "segmentation_guidance",
    ).length ?? 0;
  const needsDispatch = batch?.items.some(batchItemNeedsDispatch) ?? false;
  const filterCounts = Object.fromEntries(
    BATCH_ITEM_FILTERS.map(([value]) => [
      value,
      batch?.items.filter((item) =>
        batchItemMatches(item, isDirty(item), value),
      ).length ?? 0,
    ]),
  ) as Record<BatchItemFilter, number>;
  const cleanWaiting =
    batch?.items.filter((item) => batchItemCleanWaiting(item, isDirty(item)))
      .length ?? 0;
  const signalCounts = Object.fromEntries(
    BATCH_SIGNAL_FILTERS.map(([value]) => [
      value,
      batch?.items.filter((item) =>
        batchItemSignalMatches(item, isDirty(item), value),
      ).length ?? 0,
    ]),
  ) as Record<BatchSignalFilter, number>;
  const visibleItems = batch ? visibleOf(batch.items) : [];
  const batchCameras = orderWorkflowCameras([
    ...new Set(batch?.items.map((item) => item.video_key) ?? []),
  ]);
  // A group exports as one dataset; counts then cover all its batches.
  const group = batch?.group_id ? batch.group : undefined;
  const groupScope =
    exportScope === "group" && !!group && group.batches.length > 1;
  const exportTotal = groupScope
    ? group.item_count
    : (batch?.items.length ?? 0);
  const exportApproved = groupScope ? group.approved_count : approved;
  const exportEpisodeCount = groupScope
    ? group.approved_episode_count
    : approvedEpisodeCount(batch?.items ?? []);
  const canExport =
    !!batch &&
    dirtyItems.size === 0 &&
    !batch.source_stale &&
    (approvedOnly
      ? exportEpisodeCount > 0
      : groupScope
        ? exportApproved === exportTotal
        : segmentationBatchCanExport(batch));
  const [exportMin, exportMax] = groupScope
    ? rangeOf(
        group.batches.flatMap((entry) =>
          entry.episode_min === null || entry.episode_max === null
            ? []
            : [entry.episode_min, entry.episode_max],
        ),
      )
    : rangeOf(batch?.items.map((item) => item.episode_index) ?? []);
  // The default name carries the episode range until a name is typed.
  useEffect(() => {
    if (outputNameEdited || !batchId) return;
    setOutputName(
      defaultSegmentationOutputName(datasetName, exportMin, exportMax),
    );
  }, [outputNameEdited, batchId, datasetName, exportMin, exportMax]);
  const nameProblem = outputNameProblem(outputName);
  // An existing dataset of that name is reported before any verification.
  useEffect(() => {
    const name = outputName.trim();
    setOutputTaken(null);
    if (!batchId || outputNameProblem(name)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void checkSegmentationOutputName(name, controller.signal)
        .then((answer) => {
          if (!controller.signal.aborted && !answer.available)
            setOutputTaken(answer.name);
        })
        // The export request checks the name again; this is only a hint.
        .catch(() => undefined);
    }, 400);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [outputName, batchId]);
  const nameTaken = outputTaken !== null && outputTaken === outputName.trim();
  return (
    <div className="segmentation-workflow">
      {/* The strip on the ground: the page's steps, then who works here. */}
      <div className="segmentation-strip">
        <SegmentationStepper
          step={step}
          onStep={setStep}
          hints={{
            1: activeTemplate
              ? `템플릿 ${activeTemplate.name}`
              : "템플릿 저장 전",
            2: `에피소드 ${episodes.length}개 · 카메라 ${cameras.length}개`,
            3: batch
              ? `승인 ${approved} / ${batch.items.length}`
              : batches.length
                ? `묶음 ${batches.length}${batchCursor !== null ? "+" : ""}개 · 선택 전`
                : readFailures.batches !== undefined
                  ? "목록을 불러오지 못함"
                  : "작업 묶음 없음",
          }}
        />
        <WorkflowProfileBar
          currentProfile={currentProfile}
          openProfileDialog={openProfileDialog}
        />
      </div>
      <WorkflowOtherProfiles otherProfiles={otherProfiles} />
      <WorkflowReadFailures
        busy={busy}
        failures={[
          ...(readFailures.templates !== undefined
            ? [
                {
                  key: "templates",
                  what: "저장된 템플릿 목록",
                  reason: readFailures.templates,
                  retry: () =>
                    setReadAttempts((current) => ({
                      ...current,
                      templates: current.templates + 1,
                    })),
                },
              ]
            : []),
          ...(readFailures.batches !== undefined
            ? [
                {
                  key: "batches",
                  what: "작업 묶음 목록",
                  reason: readFailures.batches,
                  retry: () =>
                    setReadAttempts((current) => ({
                      ...current,
                      batches: current.batches + 1,
                    })),
                },
              ]
            : []),
          ...(readFailures.batch
            ? [
                {
                  key: "batch",
                  what: "작업 묶음",
                  reason: readFailures.batch.reason,
                  retry: () => {
                    const id = readFailures.batch?.id;
                    if (id) void selectBatch(id);
                  },
                },
              ]
            : []),
        ]}
      />
      {/* Step 1 is a stack of sheets: setup, editor, foot. In a window 1340px
          or wider the stylesheet draws the setup sheet inside the editor
          sheet, on top of the object column (same DOM, same Tab order). */}
      <section
        ref={sampleStepRef}
        className="segmentation-step"
        id="segmentation-sample"
        role="region"
        aria-label="1단계 영역 설정"
        hidden={step !== 1}
        // Side by side (1340px or wider) the settings sheet is drawn at the
        // top of the object column; while a review pauses the editor there
        // is no editor sheet to draw it in.
        data-editor-layout={review ? undefined : ""}
      >
        <div className="segmentation-sheet segmentation-setup">
          <div className="segmentation-setup__template">
            <WorkflowTemplatePicker
              templateId={templateId}
              applyTemplate={applyTemplate}
              templates={templates}
              busy={busy}
              review={review}
              archiveTemplate={archiveTemplate}
              representative={representative}
              setRepresentative={setRepresentative}
              setEditorRevision={setEditorRevision}
              scope={scope}
              loadArchivedTemplates={loadArchivedTemplates}
              archivedTemplates={archivedTemplates}
              restoreTemplate={restoreTemplate}
            />
          </div>
          <RobotBodyBar
            datasetId={datasetId}
            datasetFingerprint={scope.fingerprint || null}
            videoKeys={workflowCameras}
            profileId={currentProfile?.id ?? null}
            configured={capabilities.configured}
            settings={robotSettings}
            onChange={setRobotSettings}
            cameras={applyStates}
            applyRobot={applyRobot}
            robotRelease={robotRelease}
            // Step 1 only: steps 2 and 3 (and a review) never save robot
            // objects or ask about approvals.
            paused={step !== 1 || !!review}
          />
        </div>
        {review && (
          <p className="segmentation-notice" role="status">
            <LuInfo aria-hidden />
            <span>
              Episode {review.item.episode_index} ·{" "}
              {cameraLabel(review.item.video_key)}을(를) 검토하는 동안 템플릿
              편집은 멈춥니다.{" "}
            </span>
            <button
              type="button"
              className="workbench-button"
              onClick={() => setStep(3)}
            >
              검토로 이동
            </button>
          </p>
        )}
        {review ? null : (
          <>
            <div className="segmentation-sheet segmentation-editor-sheet">
              <WorkflowCameraTabs
                workflowCameras={workflowCameras}
                activeCamera={activeCamera}
                setActiveCamera={setActiveCamera}
                cameraObjects={cameraObjects}
                applyStates={applyStates}
              />
              {workflowCameras.map((key) => (
                <section
                  key={key}
                  id={`camera-panel-${key}`}
                  role="tabpanel"
                  className="segmentation-camera-editor"
                  aria-label={`${cameraLabel(key)} 카메라 설정`}
                  hidden={activeCamera !== key}
                >
                  <SegmentationEditor
                    key={`template:${key}:${representative}:${editorRevision}`}
                    datasetId={datasetId}
                    datasetName={datasetName}
                    scope={scope}
                    capabilities={capabilities}
                    initialEpisode={representative}
                    initialVideoKey={key}
                    initialDraft={
                      episodeDrafts[`${key}:${representative}`] ??
                      textOnlyDraft(cameraDrafts[key])
                    }
                    workflowMode
                    onDraftChange={captureDraft}
                    onBatchItemsRevoked={reloadOpenBatch}
                    sharedApply={cameraEditorProps[key].sharedApply}
                    nameSourceEpisode={cameraSourceEpisodes[key]}
                    showCarry
                    importableObjects={cameraEditorProps[key].importableObjects}
                    onObjectsChange={reportCameraObjects}
                    active={step === 1 && activeCamera === key}
                    onShow={cameraEditorProps[key].onShow}
                    messageHost={
                      step === 1 && activeCamera === key
                        ? editorMessageHost
                        : null
                    }
                    noticeFoot={
                      step === 1 && activeCamera === key
                        ? setFootMessageHost
                        : undefined
                    }
                  />
                </section>
              ))}
            </div>
            <div className="segmentation-sheet segmentation-step-foot">
              <WorkflowSharedApply
                sharedRender={sharedRender}
                setSharedRender={setSharedRender}
                workflowCameras={workflowCameras}
                applyStates={applyStates}
                applyCameras={applyCameras}
                applying={applying}
                configuredCameras={configuredCameras}
                allApproved={allApproved}
                approvableCameras={approvableCameras}
                approveReadyCameras={approveReadyCameras}
                applyMessage={applyMessage}
                applyHostRef={applyHostRef}
              />
              <WorkflowTemplateSave
                templateName={templateName}
                setTemplateName={setTemplateName}
                busy={busy}
                saveTemplate={saveTemplate}
                standing={standing}
              />
            </div>
          </>
        )}
        {step === 1 &&
          bandHost &&
          createPortal(
            <button
              type="button"
              className="workbench-button workbench-button--primary workbench-band__move"
              onClick={() => setStep(2)}
            >
              다음: 범위 선택
              <BandArrow />
            </button>,
            bandHost,
          )}
      </section>

      {/* Step 2 is a stack too: episodes | cameras, the options with their
          save row, the preparation job, then the way back. */}
      <section
        className="segmentation-step"
        id="segmentation-batch"
        role="region"
        aria-label="2단계 범위 선택"
        hidden={step !== 2}
      >
        <WorkflowScopeSelection
          episodes={episodes}
          setEpisodes={setEpisodes}
          allEpisodes={allEpisodes}
          episodeText={episodeText}
          setEpisodeText={setEpisodeText}
          episodeTextError={episodeTextError}
          setEpisodeTextError={setEpisodeTextError}
          pick={pick}
          setPickText={setPickText}
          coverageMarks={coverageMarks}
          coveredCount={coveredCount}
          scope={scope}
          chosenEpisodes={chosenEpisodes}
          cameras={cameras}
          setCameras={setCameras}
          workflowCameras={workflowCameras}
        />
        <WorkflowBatchStart
          sameSetup={sameSetup}
          setSameSetup={setSameSetup}
          missingCameras={missingCameras}
          templateId={templateId}
          standing={standing}
          activeTemplate={activeTemplate}
          setStep={setStep}
          reuseWarnings={reuseWarnings}
          plan={plan}
          selectionTooLarge={selectionTooLarge}
          cameras={cameras}
          startBlocker={startBlocker}
          startBatch={startBatch}
          preparing={preparing}
          count={count}
          prepareJob={prepareJob}
          currentProfile={currentProfile}
          setPrepareJob={setPrepareJob}
          finishPrepare={finishPrepare}
        />
        <div className="segmentation-step-nav">
          <button
            type="button"
            className="workbench-button"
            onClick={() => setStep(1)}
          >
            이전: 영역 설정
          </button>
        </div>
        {step === 2 &&
          bandHost &&
          createPortal(
            <button
              type="button"
              className="workbench-button workbench-band__move"
              onClick={() => setStep(3)}
            >
              검토·출력 보기
              <BandArrow />
            </button>,
            bandHost,
          )}
      </section>

      {/* Step 3: the batch's setup sheet; with an item open, its notice row
          and editor sheet; then the list sheet beside the pinned side
          column. */}
      <section
        className="segmentation-step"
        id="segmentation-review"
        role="region"
        aria-label="3단계 검토·출력"
        hidden={step !== 3}
      >
        <div className="segmentation-sheet segmentation-review-setup">
          {batch && batchPollError && (
            <p className="segmentation-warning" role="status">
              묶음 상태를 새로 확인하지 못했습니다: {batchPollError} 마지막으로
              확인한 상태를 보여 주며 잠시 뒤 다시 확인합니다.
            </p>
          )}
          <WorkflowBatchPicker
            batch={batch}
            selectBatch={selectBatch}
            batches={batches}
            batchCursor={batchCursor}
            busy={busy}
            loadMoreBatches={loadMoreBatches}
            group={group}
            stopGroup={stopGroup}
          />
          {batch && batchSourceChanged(batch) && (
            <p className="segmentation-warning" role="status">
              이 작업 묶음을 만든 뒤 원본 데이터셋 내용이 바뀌었습니다. 여기서
              승인한 결과는 이전 내용에 대한 것이라, 원본을 되돌리지 않으면 이
              묶음으로 데이터셋을 만들 수 없습니다. 출력 카드에서 바뀐 내용을
              보고 &apos;같은 범위로 새 묶음 준비&apos;를 누르세요.
            </p>
          )}
          {batch && <BatchEstimate items={batch.items} active={step === 3} />}
        </div>
        {batch && (
          <>
            {review && (
              <WorkflowReviewBanner
                review={review}
                busy={busy}
                openAdjacent={openAdjacent}
                advanceAfterApprove={advanceAfterApprove}
                setAdvanceAfterApprove={setAdvanceAfterApprove}
                setReview={setReview}
                setStep={setStep}
                bannerRef={reviewBannerRef}
              />
            )}
            <div
              className="segmentation-sheet segmentation-editor-sheet segmentation-review-editor"
              data-review-editor
            >
              {review && sharable?.item.id === review.item.id && (
                <WorkflowShareOffer
                  batch={batch}
                  sharable={sharable}
                  busy={busy}
                  shareObject={shareObject}
                  setSharable={setSharable}
                />
              )}
              {shareRetry?.batchId === batch.id && (
                <WorkflowShareRetry
                  shareRetry={shareRetry}
                  busy={busy}
                  retryShare={retryShare}
                  currentProfile={currentProfile}
                  setShareRetry={setShareRetry}
                />
              )}
              {review && (
                <SegmentationEditor
                  key={review.key}
                  datasetId={datasetId}
                  datasetName={datasetName}
                  scope={scope}
                  capabilities={capabilities}
                  initialEpisode={review.item.episode_index}
                  initialVideoKey={review.item.video_key}
                  initialDraft={review.draft}
                  initialPreview={review.preview}
                  reusablePreview={review.reusable}
                  nameSourceEpisode={
                    templates
                      .find((entry) => entry.id === batch?.template_id)
                      ?.cameras.find(
                        (camera) => camera.video_key === review.item.video_key,
                      )?.source_episode_index
                  }
                  workflowMode
                  onDraftChange={captureDraft}
                  onPreviewReady={onPreviewReady}
                  onApprove={approveItem}
                  onReviewInvalidated={invalidateReview}
                  onBatchItemsRevoked={reloadOpenBatch}
                  confirmReviewChange={confirmReviewChange}
                  reviewShortcuts={step === 3}
                  approved={reviewApproved && !dirtyItems.has(review.item.id)}
                  onObjectSaved={(object) =>
                    setSharable({ item: review.item, object })
                  }
                  messageHost={step === 3 ? editorMessageHost : null}
                />
              )}
            </div>
            <div className="segmentation-review-layout">
              <div className="segmentation-review-main">
                {currentProfile &&
                  batch.items.some(
                    (item) =>
                      item.job_status === "succeeded" &&
                      item.result?.selection_required &&
                      !dirtyItems.has(item.id),
                  ) && (
                    <ConfirmQueue
                      key={batch.id}
                      batch={batch}
                      profileId={currentProfile.id}
                      busy={busy}
                      // Its keys rest while an episode is open in the editor
                      // above: they would act on a queue entry off screen.
                      active={step === 3 && !review}
                      onBatch={(next, itemId) => {
                        applyBatch(next);
                        delete reviewDrafts.current[itemId];
                        invalidationRequests.current.delete(itemId);
                      }}
                      onOpenItem={(itemId) => {
                        const item = batch.items.find(
                          (entry) => entry.id === itemId,
                        );
                        if (item) void loadItem(item, true);
                      }}
                      onMessage={setMessage}
                      onFailure={sayFailure}
                    />
                  )}
                {/* The list sheet: the batch's counts and actions, then the
                    filters as its toolbar, then the rows in their own
                    scroll box. */}
                <div className="segmentation-sheet segmentation-review-sheet">
                  <div className="segmentation-review-toolbar">
                    <WorkflowReviewSummary
                      approved={approved}
                      batch={batch}
                      isDirty={isDirty}
                      needsDispatch={needsDispatch}
                      busy={busy}
                      currentProfile={currentProfile}
                      run={run}
                      applyBatch={applyBatch}
                      stopBatch={stopBatch}
                      stoppedItems={stoppedItems}
                      rerunStopped={rerunStopped}
                      failedRerunnable={failedRerunnable}
                      rerunItems={rerunItems}
                      cleanWaiting={cleanWaiting}
                      approveClean={approveClean}
                      bulk={bulk}
                      step={step}
                      bulkStop={bulkStop}
                      bulkAbort={bulkAbort}
                      guidanceFailures={guidanceFailures}
                    />
                    <WorkflowReviewFilters
                      itemFilter={itemFilter}
                      setItemFilter={setItemFilter}
                      filterCounts={filterCounts}
                      cameraFilter={cameraFilter}
                      setCameraFilter={setCameraFilter}
                      batchCameras={batchCameras}
                      signalFilter={signalFilter}
                      setSignalFilter={setSignalFilter}
                      signalCounts={signalCounts}
                      itemOrder={itemOrder}
                      setItemOrder={setItemOrder}
                      visibleItems={visibleItems}
                      batch={batch}
                    />
                  </div>
                  {batch.warnings?.map((warning) => (
                    <p
                      key={warning}
                      className="workbench-live-message"
                      role="alert"
                    >
                      {warning}
                    </p>
                  ))}
                  <WorkflowReviewList
                    reviewList={reviewList}
                    visibleItems={visibleItems}
                    isDirty={isDirty}
                    review={review}
                    busy={busy}
                    rerunItems={rerunItems}
                    loadItem={loadItem}
                  />
                </div>
              </div>
              <WorkflowSideTabs
                exportPanel={
                  <WorkflowOutputCard
                    outputName={outputName}
                    setOutputName={setOutputName}
                    setOutputNameEdited={setOutputNameEdited}
                    nameProblem={nameProblem}
                    nameTaken={nameTaken}
                    group={group}
                    batch={batch}
                    exportScope={exportScope}
                    setExportScope={setExportScope}
                    approvedOnly={approvedOnly}
                    setApprovedOnly={setApprovedOnly}
                    exportEpisodes={exportEpisodes}
                    setExportEpisodes={setExportEpisodes}
                    recomputeStatistics={recomputeStatistics}
                    setRecomputeStatistics={setRecomputeStatistics}
                    includeAnnotations={includeAnnotations}
                    setIncludeAnnotations={setIncludeAnnotations}
                    exportBackground={exportBackground}
                    setExportBackground={setExportBackground}
                    exportMargin={exportMargin}
                    setExportMargin={setExportMargin}
                    sharedRender={sharedRender}
                    datasetName={datasetName}
                    groupScope={groupScope}
                    exportApproved={exportApproved}
                    exportTotal={exportTotal}
                    exportEpisodeCount={exportEpisodeCount}
                    exportMin={exportMin}
                    exportMax={exportMax}
                    canExport={canExport}
                    dirtyItems={dirtyItems}
                    busy={busy}
                    prepareAgain={prepareAgain}
                    exportQueued={exportQueued}
                    exportPending={exportPending}
                    setExportQueued={setExportQueued}
                    exportBatch={exportBatch}
                    currentProfile={currentProfile}
                    exportHistory={exportHistory}
                  />
                }
                keepPanel={
                  currentProfile ? (
                    <KeepModelPanel
                      profileId={currentProfile.id}
                      batch={batch}
                      datasetEpisodes={scope?.episodes.length}
                      onPrepareJob={(job) => {
                        // Asked again, a finished job reopens its batch.
                        handledPrepare.current = null;
                        setPrepareJob(job);
                        if (isTerminalJob(job.status)) void finishPrepare(job);
                      }}
                    />
                  ) : null
                }
              />
            </div>
          </>
        )}
      </section>
      {/* Kept in view at the bottom while a long step scrolls: the
          editor's line, then this screen's. Closing a line never
          touches an unsaved object edit. */}
      <WorkflowMessageDock
        setEditorMessageHost={setEditorMessageHost}
        footHost={footMessageHost}
        message={message}
        shownFailure={shownFailure}
        setMessage={setMessage}
      />
    </div>
  );
}
