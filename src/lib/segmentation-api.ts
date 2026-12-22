import { notifyJobAccepted, requestJson, type Job } from "./workbench-api";

export type SegmentationTarget = "replace" | "protect";

export type SegmentationPoint = {
  x: number;
  y: number;
  label: 0 | 1;
};

export type SegmentationPrompt = {
  object_id?: number;
  frame_index: number;
  target: SegmentationTarget;
  text: string;
  confidence_threshold?: number | null;
  selected_candidates?: Array<{ sample_id: string; candidate_id: string }>;
  member_candidate_id?: string | null;
  points: SegmentationPoint[];
  box: [number, number, number, number] | null;
  /** A mask the user confirmed on this frame (see confirmSegmentationAnchor). */
  anchor_sha256?: string | null;
  /** How the object is followed; null lets the server choose (in/out with text). */
  tracking?: SegmentationTracking | null;
  /**
   * How the text object's proposals are chosen on episodes where nobody picked
   * candidates (every episode a template is applied to). null: a choice is
   * required unless only one object is plausible; "best": the most confident
   * proposal plus its re-entries; "all": every plausible proposal.
   */
  auto_select?: SegmentationAutoSelect | null;
  /**
   * "robot_body": the masks come from the robot state (URDF render + gripper
   * lookup + SAM 3 "robotic arm" fusion) instead of SAM tracking. Such a
   * prompt carries `robot` and nothing else (no text, points, box, anchor).
   */
  source?: "sam" | "robot_body" | "keep_model";
  robot?: RobotBodyRef | null;
  /** "keep_model": the masks are a trained YOLO keep model's prediction. */
  keep_model?: { model_id: string } | null;
};

export type RobotBodyRole = "head" | "left_wrist" | "right_wrist";

export type RobotBodyRef = {
  /** Robot profile id (e.g. "rby1m-v1.2-high-speed"), not a user profile. */
  profile_id: string;
  role: RobotBodyRole;
  calibration_id: string;
};

export type RobotBodyProfile = {
  id: string;
  label: string;
  state_dim: number;
  roles: RobotBodyRole[];
  default_torso_deg: number[];
  default_head_deg: number[];
  role_name_patterns: Record<string, string[]>;
  role_sizes: Record<string, [number, number]>;
};

export type RobotBodyCameras = {
  head: string;
  left_wrist?: string | null;
  right_wrist?: string | null;
};

export type RobotBodyCalibration = {
  id: string;
  profile_id: string;
  dataset_id: string;
  dataset_name?: string | null;
  dataset_fingerprint: string | null;
  robot_profile_id: string;
  angles: { torso_deg: number[]; head_deg: number[] };
  cameras: RobotBodyCameras;
  status: "running" | "succeeded" | "failed" | "cancelled" | string;
  scores: Record<string, number | null> | null;
  record_sha256: string | null;
  error: string | null;
  created_at: string;
  finished_at: string | null;
  job_status?: string;
  progress?: Record<string, unknown> | null;
};

export type RobotBodyCalibrationCreate = {
  profile_id: string;
  idempotency_key: string;
  dataset_id: string;
  fingerprint: string | null;
  robot_profile_id: string;
  torso_deg: number[];
  head_deg: number[];
  cameras: RobotBodyCameras;
};

/**
 * in_out (default with an Instruction): tracked by its Instruction; found
 *   again by text detection when tracking breaks.
 * continuous: tracked from its confirmed masks only.
 * fixed: found on every frame only inside the box around its confirmed mask
 *   (a wrist camera's gripper: it opens and closes but stays in place).
 */
export type SegmentationTracking = "in_out" | "continuous" | "fixed";

/** See SegmentationPrompt.auto_select. */
export type SegmentationAutoSelect = "best" | "all";

export type SegmentationCorrection = {
  member_candidate_id?: string | null;
  object_id?: number;
  frame_index: number;
  target: SegmentationTarget;
  operation: "add" | "erase";
  radius: number;
  points: Array<{ x: number; y: number }>;
};

export type RenderMode = "black" | "white" | "gray" | "image";

/** Output background names, shared by the selects and the result captions. */
export const RENDER_MODE_LABEL: Record<RenderMode, string> = {
  black: "검은 배경",
  white: "흰 배경",
  gray: "회색 배경",
  image: "사진 배경",
};

export type SegmentationSpec = {
  dataset_id: string;
  fingerprint: string | null;
  frame_token?: string;
  episode_index: number;
  video_key: string;
  mode: "replace_background" | "protect_foreground" | "object_selection";
  render_mode?: RenderMode;
  camera_mode?: "fixed" | "wrist";
  /** Pixels the selected objects grow by in the output; render-only. */
  edge_margin_px?: number;
  background_base64: string;
  manual_regions?: SegmentationManualRegion[];
  selected_candidate_ids?: string[];
  source_preview_id?: string;
  prompts: SegmentationPrompt[];
  corrections: SegmentationCorrection[];
};

export type SegmentationManualRegion = {
  box?: [number, number, number, number];
  points?: Array<{ x: number; y: number }>;
  frame_index?: number;
};

export type SegmentationCapabilities = {
  configured: boolean;
  model: string;
  message: string;
  /** Longest episode a preview or batch accepts (frames); optional in the
   * answer. */
  max_frames?: number;
};

export type SegmentationScope = {
  metadata_revision?: string;
  fingerprint: string;
  frame_token: string;
  video_keys: string[];
  episodes: Array<{ episode_index: number; length: number }>;
};

export type SegmentationPreviewResult = {
  preview_id: string;
  recipe_hash: string;
  fingerprint: string;
  frame_count: number;
  model: string;
  model_provenance?: Record<string, unknown>;
  candidates?: Array<{
    candidate_id: string;
    detection_score?: number | null;
    score_source?: "text_detection" | null;
    manually_refined?: boolean;
    object_id: number;
    sam_object_id: number;
    target: SegmentationTarget;
    frame_index: number;
    area_pixels: number;
    artifact_name: string;
    /** Chosen automatically: the only plausible object for its Instruction. */
    auto_selected?: boolean;
    /** First appeared after the prompt frame (entered or re-entered view). */
    late_track?: boolean;
    reentry?: boolean;
    first_visible_frame?: number;
    visible_ranges?: Array<[number, number]>;
  }>;
  selection_required?: boolean;
  warnings?: string[];
  review_signals?: Array<{
    frame_index: number;
    reason:
      | "empty_mask"
      | "full_frame_mask"
      | "abrupt_area_change"
      | "reentry"
      | "auto_selected"
      | "object_gap"
      | "candidate_fallback"
      | "chosen_missing_at_prompt"
      | "object_not_found"
      | "anchor_mismatch"
      | "robot_unsupported"
      | "keep_low_confidence"
      | "keep_mask_jump";
    candidate_id?: string;
    /** chosen_missing_at_prompt: the object's chosen members ("2-5") whose candidate's place the result does not hold */
    candidate_ids?: string[];
    object_id?: number;
    missing_frames?: number;
    /** robot_unsupported / keep_low_confidence / keep_mask_jump: consecutive frames in the run */
    frames?: number;
    iou?: number;
  }>;
  /** Frames on which each kept/removed object was actually detected. */
  object_coverage?: Array<{
    object_id: number;
    target: SegmentationTarget;
    visible_frames: number;
    frame_count: number;
    missing_ranges: Array<[number, number]>;
  }>;
  review_blocked?: boolean;
  /**
   * `review_signals` as counts per reason: what a summary poll carries instead
   * of the signals (full results may hold them too).
   */
  review_signal_counts?: Record<string, number>;
};

export function isSegmentationPreviewResult(
  value: unknown,
): value is SegmentationPreviewResult {
  if (!value || typeof value !== "object") return false;
  const result = value as Record<string, unknown>;
  return (
    typeof result.preview_id === "string" &&
    typeof result.recipe_hash === "string" &&
    typeof result.fingerprint === "string" &&
    typeof result.frame_count === "number" &&
    typeof result.model === "string"
  );
}

/**
 * A batch answer is no job, yet the batch queued preview jobs: the job dock
 * hears it as accepted work and looks again at once.
 */
async function queuedPreviews<T>(request: Promise<T>): Promise<T> {
  const answer = await request;
  notifyJobAccepted();
  return answer;
}

export function getSegmentationCapabilities() {
  return requestJson<SegmentationCapabilities>(
    "/api/v1/segmentation/capabilities",
  );
}

export function segmentationFrameUrl(
  datasetId: string,
  episodeIndex: number,
  videoKey: string,
  frameIndex: number,
  frameToken: string,
) {
  const query = new URLSearchParams({
    episode_index: String(episodeIndex),
    video_key: videoKey,
    frame_index: String(frameIndex),
    frame_token: frameToken,
  });
  return `/api/v1/segmentation/datasets/${encodeURIComponent(datasetId)}/frame?${query}`;
}

export function createSegmentationPreview(
  profileId: string,
  idempotencyKey: string,
  spec: SegmentationSpec,
) {
  const { background_base64, ...maskSpec } = spec;
  const wireSpec =
    (spec.render_mode && spec.render_mode !== "image") ||
    (!spec.render_mode && !background_base64)
      ? maskSpec
      : { ...maskSpec, background_base64 };
  return requestJson<Job>("/api/v1/segmentation/previews", {
    method: "POST",
    body: JSON.stringify({
      profile_id: profileId,
      idempotency_key: idempotencyKey,
      spec: wireSpec,
    }),
    // A re-render first hashes the earlier preview's files.
    ...(spec.source_preview_id ? { timeoutMs: FILE_CHECK_TIMEOUT_MS } : {}),
  });
}

export function segmentationArtifactUrl(previewId: string, artifact: string) {
  return `/api/v1/segmentation/previews/${encodeURIComponent(previewId)}/artifacts/${encodeURIComponent(artifact)}`;
}

/**
 * The preview's own frame where a candidate is largest, cut around the
 * candidate with its surroundings, the candidate tinted and outlined, so it
 * reads as which of several look-alikes it is.
 */
export function segmentationCandidateTintUrl(
  previewId: string,
  candidateId: string,
  frameIndex: number,
) {
  return `/api/v1/segmentation/previews/${encodeURIComponent(previewId)}/candidates/${encodeURIComponent(candidateId)}/thumbnail?frame_index=${frameIndex}&style=tint`;
}

/**
 * Requests the server answers only after it has hashed a preview's files or
 * walked the source dataset (an approval, opening a preview, a dataset export,
 * re-running or retrying a batch's items, a re-render of an earlier preview):
 * on a large preview or a cold source that takes minutes, so they get ten
 * minutes instead of the read or write default. A late answer is then used
 * (giving up after a minute or two would read as a failure while the server
 * still does it).
 */
export const FILE_CHECK_TIMEOUT_MS = 600_000;
/** The same limit for approvals. */
export const APPROVE_TIMEOUT_MS = FILE_CHECK_TIMEOUT_MS;

export function approveSegmentationPreview(
  previewId: string,
  profileId: string,
  recipeHash: string,
) {
  return requestJson<{ approval_token: string }>(
    `/api/v1/segmentation/previews/${encodeURIComponent(previewId)}/approve`,
    {
      method: "POST",
      body: JSON.stringify({ profile_id: profileId, recipe_hash: recipeHash }),
      timeoutMs: FILE_CHECK_TIMEOUT_MS,
    },
  );
}

/** Read only: whether the profile still holds its approval of the preview. */
export function getSegmentationApprovalState(
  previewId: string,
  profileId: string,
) {
  return requestJson<{ approved: boolean }>(
    `/api/v1/segmentation/previews/${encodeURIComponent(previewId)}/approval?${new URLSearchParams({ profile_id: profileId })}`,
  );
}

export function exportSegmentationDataset(
  profileId: string,
  idempotencyKey: string,
  previewId: string,
  approvalToken: string,
  outputName: string,
  recomputeStatistics = false,
) {
  return requestJson<Job>("/api/v1/segmentation/exports", {
    method: "POST",
    body: JSON.stringify({
      profile_id: profileId,
      idempotency_key: idempotencyKey,
      preview_id: previewId,
      approval_token: approvalToken,
      output_name: outputName,
      recompute_statistics: recomputeStatistics,
    }),
    // The approval is checked against the preview's files first.
    timeoutMs: FILE_CHECK_TIMEOUT_MS,
  });
}

export type SegmentationCameraTemplate = {
  reuse_policy?: "legacy" | "text_by_default";
  source_episode_index?: number | null;
  mode?: SegmentationSpec["mode"];
  video_key: string;
  camera_mode: "fixed" | "wrist";
  edge_margin_px?: number;
  prompts: SegmentationPrompt[];
  corrections: SegmentationCorrection[];
  manual_regions: SegmentationManualRegion[];
};

export type SegmentationTemplate = {
  id: string;
  profile_id: string;
  name: string;
  dataset_id: string;
  fingerprint: string | null;
  metadata_revision?: string;
  cameras: SegmentationCameraTemplate[];
  created_at: string;
  updated_at: string;
  /** Set by "보관"; archived templates are listed apart and can be restored. */
  archived_at?: string | null;
};

/** What a template save sends (the server refuses any other field). */
export type SegmentationTemplateInput = Omit<
  SegmentationTemplate,
  "id" | "created_at" | "updated_at" | "archived_at"
>;

export type SegmentationBatchItem = {
  id: string;
  episode_index: number;
  video_key: string;
  preview_id: string | null;
  job_status: string;
  review_status: "pending" | "approved";
  dispatch_error?: string | null;
  /** The bound preview job's error code and message. */
  error_code?: string | null;
  error_message?: string | null;
  /** The preview job's queue ("gpu", "io" or "io-rerender"). */
  queue_name?: string | null;
  result?: SegmentationPreviewResult | null;
  spec?: SegmentationSpec;
  started_at?: string | null;
  finished_at?: string | null;
  progress?: { overall?: number; elapsed_seconds?: number } | null;
  approved_at?: string | null;
  /** Its review was invalidated by an edit; cleared by a new preview or an approval. */
  edited_at?: string | null;
};

/** A batch group's batches in episode order, with counts (full batch detail only). */
export type SegmentationBatchGroup = {
  id: string;
  batches: Array<{
    id: string;
    group_index: number | null;
    item_count: number;
    approved_count: number;
    episode_min: number | null;
    episode_max: number | null;
    episode_count: number;
  }>;
  item_count: number;
  approved_count: number;
  episode_count: number;
  /** Episodes whose every camera item is approved. */
  approved_episode_count: number;
};

/** What a job found when it hashed a batch's source (`source_change`). */
export type SegmentationSourceChange = {
  /** When a job first found it (UTC). */
  detected_at: string;
  /**
   * Whether the version's files were recorded when it verified, so the
   * change is listed; false when they were not (for example with
   * DATASETUI_SEGMENTATION_SOURCE_FILE_RECORDS=0).
   */
  files_recorded: boolean;
  changed_count?: number;
  added_count?: number;
  removed_count?: number;
  /** Paths relative to the dataset, up to 100 of each kind. */
  changed?: string[];
  added?: string[];
  removed?: string[];
  /**
   * The batch's items whose video or parquet file changed or went away (or
   * whose episode is gone); null when the files could not be matched to
   * episodes.
   */
  affected_item_ids?: string[] | null;
};

export type SegmentationBatch = {
  id: string;
  dataset_id: string;
  fingerprint: string;
  template_id: string;
  items: SegmentationBatchItem[];
  ready_to_export: boolean;
  /** The source dataset changed or became unavailable after the batch was made. */
  source_stale?: boolean;
  /**
   * Why: "unavailable" (missing) or "not_ready" come back by themselves;
   * "changed" (other content) needs a new batch.
   */
  source_stale_reason?: "unavailable" | "not_ready" | "changed" | null;
  /**
   * A job hashed the source and found other files than the batch was made on
   * (the registry, meta/info.json only, may not show it). Export is not locked
   * by it: the files may have been put back, and the export job hashes the
   * source again. Left out when no job found a change.
   */
  source_change?: SegmentationSourceChange | null;
  /** The request the batch was made from. */
  episode_indices?: number[];
  video_keys?: string[];
  same_camera_setup_confirmed?: boolean;
  created_at?: string;
  /** Objects that cannot be carried to other episodes by text re-detection. */
  warnings?: string[];
  /** Set while the batch is stopped ("묶음 중지"); a retry clears it. */
  stopped_at?: string | null;
  /** "summary": items carry no spec and only the review fields of the result. */
  detail?: "full" | "summary";
  /** A batch made by splitting a larger selection, and its place in the group. */
  group_id?: string | null;
  group_index?: number | null;
  group?: SegmentationBatchGroup;
  /** The template as the batch was made (full detail only); the list shows its name. */
  template_snapshot?: { name?: string | null };
};

/**
 * A row of the batch list: counts in place of items (`compact`). A batch sent
 * whole carries `items` instead.
 */
export type SegmentationBatchRow = {
  id: string;
  dataset_id: string;
  fingerprint: string;
  template_id: string;
  created_at?: string;
  stopped_at?: string | null;
  item_count?: number;
  approved_count?: number;
  status_counts?: Record<string, number>;
  items?: SegmentationBatchItem[];
  group_id?: string | null;
  group_index?: number | null;
  /** Batches in the row's group. */
  group_size?: number | null;
  template_name?: string | null;
  video_keys?: string[];
  episode_min?: number | null;
  episode_max?: number | null;
  episode_count?: number;
};

/** Rows per batch list page; a full page means older batches exist. */
export const SEGMENTATION_BATCH_PAGE = 100;

/** The profile's templates, or with `archived` the ones put away by "보관". */
export function listSegmentationTemplates(
  profileId: string,
  options: { archived?: boolean } = {},
) {
  const query = new URLSearchParams({ profile_id: profileId });
  if (options.archived) query.set("archived", "true");
  return requestJson<{ templates: SegmentationTemplate[] }>(
    `/api/v1/segmentation/templates?${query}`,
  );
}

/** "보관": the template leaves the list; batches keep their own copy of it. */
export function archiveSegmentationTemplate(id: string, profileId: string) {
  return requestJson<{ archived: boolean }>(
    `/api/v1/segmentation/templates/${encodeURIComponent(id)}/archive`,
    { method: "POST", body: JSON.stringify({ profile_id: profileId }) },
  );
}

/** "되살리기": an archived template is listed again as it was. */
export function restoreSegmentationTemplate(id: string, profileId: string) {
  return requestJson<SegmentationTemplate>(
    `/api/v1/segmentation/templates/${encodeURIComponent(id)}/restore`,
    { method: "POST", body: JSON.stringify({ profile_id: profileId }) },
  );
}

/** Whether saving `input` would leave the template's cameras as they are. */
export function compareSegmentationTemplate(
  id: string,
  input: SegmentationTemplateInput,
  signal?: AbortSignal,
) {
  return requestJson<{ matches: boolean }>(
    `/api/v1/segmentation/templates/${encodeURIComponent(id)}/compare`,
    { method: "POST", body: JSON.stringify(input), signal },
  );
}

/** The warnings a batch of these cameras would carry, before it is made. */
export function getSegmentationReuseWarnings(
  templateId: string,
  profileId: string,
  videoKeys: readonly string[],
  sameCameraSetupConfirmed: boolean,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({ profile_id: profileId });
  for (const key of videoKeys) query.append("video_keys", key);
  if (sameCameraSetupConfirmed)
    query.set("same_camera_setup_confirmed", "true");
  return requestJson<{ warnings: string[] }>(
    `/api/v1/segmentation/templates/${encodeURIComponent(templateId)}/reuse-warnings?${query}`,
    { signal },
  );
}

export function saveSegmentationTemplate(
  input: SegmentationTemplateInput,
  id?: string,
) {
  return requestJson<SegmentationTemplate>(
    `/api/v1/segmentation/templates${id ? `/${encodeURIComponent(id)}` : ""}`,
    { method: id ? "PATCH" : "POST", body: JSON.stringify(input) },
  );
}

export function createSegmentationBatch(input: {
  profile_id: string;
  idempotency_key: string;
  template_id: string;
  dataset_id: string;
  fingerprint: string;
  episode_indices: number[];
  video_keys: string[];
  same_camera_setup_confirmed: boolean;
}) {
  return queuedPreviews(
    requestJson<SegmentationBatch>("/api/v1/segmentation/batches", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  );
}

/** The profile's batches of one dataset, as compact rows, newest first. */
export function listSegmentationBatches(
  profileId: string,
  datasetId: string,
  options: { offset?: number } = {},
) {
  const query = new URLSearchParams({
    profile_id: profileId,
    dataset_id: datasetId,
    compact: "true",
    limit: String(SEGMENTATION_BATCH_PAGE),
  });
  if (options.offset) query.set("offset", String(options.offset));
  return requestJson<{ batches: SegmentationBatchRow[] }>(
    `/api/v1/segmentation/batches?${query}`,
  );
}

/** Episodes of the dataset already in one of the profile's batches, per camera. */
export function getSegmentationCoverage(profileId: string, datasetId: string) {
  const query = new URLSearchParams({
    profile_id: profileId,
    dataset_id: datasetId,
  });
  return requestJson<{
    dataset_id: string;
    video_keys: Record<string, number[]>;
  }>(`/api/v1/segmentation/coverage?${query}`);
}

export type SegmentationProfileActivity = {
  profile_id: string;
  profile_name: string;
  templates: number;
  batches: number;
  last_batch_at: string | null;
};

/** Read only: profiles with templates or batches for the dataset. */
export function getSegmentationActivity(datasetId: string) {
  return requestJson<{ profiles: SegmentationProfileActivity[] }>(
    `/api/v1/segmentation/activity?${new URLSearchParams({ dataset_id: datasetId })}`,
  );
}

/** Whether a dataset of this name can still be created. */
export function checkSegmentationOutputName(
  name: string,
  signal?: AbortSignal,
) {
  return requestJson<{ name: string; available: boolean }>(
    `/api/v1/segmentation/output-name?${new URLSearchParams({ name })}`,
    { signal },
  );
}

/** Dataset-creation jobs that included the batch, newest first. */
export function listSegmentationBatchExports(
  batchId: string,
  profileId: string,
) {
  return requestJson<Job[]>(
    `/api/v1/segmentation/batches/${encodeURIComponent(batchId)}/exports?${new URLSearchParams({ profile_id: profileId })}`,
  );
}

export function getSegmentationBatch(
  id: string,
  profileId: string,
  options: { detail?: "full" | "summary"; signal?: AbortSignal } = {},
) {
  const query = new URLSearchParams({ profile_id: profileId });
  if (options.detail) query.set("detail", options.detail);
  return requestJson<SegmentationBatch>(
    `/api/v1/segmentation/batches/${encodeURIComponent(id)}?${query}`,
    { signal: options.signal },
  );
}

/** Stop a batch: queued previews are cancelled, a running one is asked to stop. */
export function cancelSegmentationBatch(id: string, profileId: string) {
  return requestJson<{
    cancelled: number;
    stopping: number;
    batch: SegmentationBatch;
  }>(`/api/v1/segmentation/batches/${encodeURIComponent(id)}/cancel`, {
    method: "POST",
    body: JSON.stringify({ profile_id: profileId }),
  });
}

/** Run a batch's cancelled previews again, each with its own settings. */
export function rerunStoppedSegmentationBatch(id: string, profileId: string) {
  return queuedPreviews(
    requestJson<{ rerun: number; batch: SegmentationBatch }>(
      `/api/v1/segmentation/batches/${encodeURIComponent(id)}/rerun-stopped`,
      // Registering the previews first checks the whole source.
      {
        method: "POST",
        body: JSON.stringify({ profile_id: profileId }),
        timeoutMs: FILE_CHECK_TIMEOUT_MS,
      },
    ),
  );
}

/** Run the given failed, stopped or interrupted items again, each with its own settings. */
export function rerunSegmentationBatchItems(
  id: string,
  profileId: string,
  itemIds: string[],
) {
  return queuedPreviews(
    requestJson<{ rerun: number; batch: SegmentationBatch }>(
      `/api/v1/segmentation/batches/${encodeURIComponent(id)}/rerun`,
      {
        method: "POST",
        body: JSON.stringify({ profile_id: profileId, item_ids: itemIds }),
        timeoutMs: FILE_CHECK_TIMEOUT_MS,
      },
    ),
  );
}

export function retrySegmentationBatch(id: string, profileId: string) {
  return queuedPreviews(
    requestJson<SegmentationBatch>(
      `/api/v1/segmentation/batches/${encodeURIComponent(id)}/retry`,
      {
        method: "POST",
        body: JSON.stringify({ profile_id: profileId }),
        timeoutMs: FILE_CHECK_TIMEOUT_MS,
      },
    ),
  );
}

export type SegmentationConfirmQueueCandidate = {
  candidate_id: string;
  detection_score: number | null;
  area_pixels: number;
  /** Frame where the candidate is largest; the thumbnail shows it. */
  frame_index: number;
  first_visible_frame?: number | null;
  visible_ranges: Array<[number, number]>;
  late_track: boolean;
  reentry: boolean;
  /** Same-origin JPEG of the frame cropped around the candidate, mask tinted. */
  thumbnail: string;
};

export type SegmentationConfirmQueueObject = {
  object_id: number;
  /** The name saved for the object on this camera (or the template's episode). */
  name?: string | null;
  text: string;
  target: SegmentationTarget;
  candidates: SegmentationConfirmQueueCandidate[];
};

export type SegmentationConfirmQueueItem = {
  item_id: string;
  episode_index: number;
  video_key: string;
  preview_id: string;
  frame_count: number | null;
  objects: SegmentationConfirmQueueObject[];
};

/** Objects of a batch still waiting for a candidate choice (one click each). */
export type SegmentationConfirmQueue = {
  batch_id: string;
  total_objects: number;
  items: SegmentationConfirmQueueItem[];
};

export function getSegmentationConfirmQueue(
  batchId: string,
  profileId: string,
) {
  return requestJson<SegmentationConfirmQueue>(
    `/api/v1/segmentation/batches/${encodeURIComponent(batchId)}/confirm-queue?profile_id=${encodeURIComponent(profileId)}`,
  );
}

/**
 * Request key of a new preview for one batch item ("반영", a confirmed
 * candidate). It lies in the batch's key range, like the previews the server
 * registers for the batch, so job lists keep it in the batch's row even after
 * a newer preview replaced it, and "묶음 중지" stops it while it waits.
 */
export function batchItemPreviewKey(batchId: string, itemId: string): string {
  return `seg-batch:${batchId}:${itemId}:${crypto.randomUUID()}`;
}

export function attachSegmentationBatchPreview(
  batchId: string,
  itemId: string,
  profileId: string,
  previewId: string,
  /** "summary": the answer carries the summary batch (binding many items). */
  detail: "full" | "summary" = "full",
) {
  return requestJson<SegmentationBatch>(
    `/api/v1/segmentation/batches/${encodeURIComponent(batchId)}/items/${encodeURIComponent(itemId)}/preview${detail === "summary" ? "?detail=summary" : ""}`,
    {
      method: "POST",
      body: JSON.stringify({ profile_id: profileId, preview_id: previewId }),
    },
  );
}

export function approveSegmentationBatchItem(
  batchId: string,
  itemId: string,
  profileId: string,
  recipeHash: string,
  /** "summary": the answer carries the summary batch (bulk approval). */
  detail: "full" | "summary" = "full",
  /** Bulk approval's 멈추기 ends the wait (the server may still approve). */
  signal?: AbortSignal,
) {
  return requestJson<{ batch: SegmentationBatch; approval_token: string }>(
    `/api/v1/segmentation/batches/${encodeURIComponent(batchId)}/items/${encodeURIComponent(itemId)}/approve${detail === "summary" ? "?detail=summary" : ""}`,
    {
      method: "POST",
      body: JSON.stringify({ profile_id: profileId, recipe_hash: recipeHash }),
      timeoutMs: FILE_CHECK_TIMEOUT_MS,
      signal,
    },
  );
}

export function invalidateSegmentationBatchItem(
  batchId: string,
  itemId: string,
  profileId: string,
) {
  return requestJson<SegmentationBatch>(
    `/api/v1/segmentation/batches/${encodeURIComponent(batchId)}/items/${encodeURIComponent(itemId)}/invalidate`,
    { method: "POST", body: JSON.stringify({ profile_id: profileId }) },
  );
}

export function getSegmentationPreview(previewId: string, profileId: string) {
  return requestJson<{
    spec: SegmentationSpec;
    result: SegmentationPreviewResult;
  }>(
    `/api/v1/segmentation/previews/${encodeURIComponent(previewId)}?${new URLSearchParams({ profile_id: profileId })}`,
    // The server hashes the preview's files before it answers.
    { timeoutMs: FILE_CHECK_TIMEOUT_MS },
  );
}

export function exportSegmentationBatch(
  batchId: string,
  profileId: string,
  idempotencyKey: string,
  outputName: string,
  recomputeStatistics = false,
  /** "processed": only the batch's episodes; "all": others as original bytes. */
  episodes: "processed" | "all" = "processed",
  /** Apply the profile's episode annotations (task override, language atoms); processed-only exports. */
  includeAnnotations = false,
  /** Pixels outside the masks: each preview's approved background, or a solid colour. */
  background: ExportBackground = "preview",
  options: {
    /** "group": every batch of the batch's group as one dataset. */
    scope?: "batch" | "group";
    /** Only episodes whose every camera item is approved. */
    approvedOnly?: boolean;
    /** One edge margin for every approved preview; null keeps each preview's own. */
    edgeMarginPx?: number | null;
  } = {},
) {
  return requestJson<Job>(
    `/api/v1/segmentation/batches/${encodeURIComponent(batchId)}/exports`,
    {
      method: "POST",
      body: JSON.stringify({
        profile_id: profileId,
        idempotency_key: idempotencyKey,
        output_name: outputName,
        recompute_statistics: recomputeStatistics,
        episodes,
        include_annotations: includeAnnotations,
        background,
        ...(options.scope === "group" ? { scope: "group" } : {}),
        ...(options.approvedOnly ? { approved_only: true } : {}),
        ...(options.edgeMarginPx != null
          ? { edge_margin_px: options.edgeMarginPx }
          : {}),
      }),
    },
  );
}

export type ExportBackground = "preview" | "white" | "gray" | "black";

export type SegmentationCatalog = {
  metadata_revision: string;
  total_episodes: number;
  video_keys: string[];
  fps: number;
};
export type SegmentationSelection = {
  metadata_revision: string;
  frame_token: string;
  episode_index: number;
  video_key: string;
  length: number;
  fps: number;
};
export function getSegmentationCatalog(
  datasetId: string,
  signal?: AbortSignal,
) {
  return requestJson<SegmentationCatalog>(
    `/api/v1/segmentation/datasets/${encodeURIComponent(datasetId)}/catalog`,
    { signal },
  );
}
export function getSegmentationSelection(
  datasetId: string,
  episode: number,
  camera: string,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({
    episode_index: String(episode),
    video_key: camera,
  });
  return requestJson<SegmentationSelection>(
    `/api/v1/segmentation/datasets/${encodeURIComponent(datasetId)}/selection?${query}`,
    { signal },
  );
}
export type SegmentationSampleResult = {
  selection_signature?: string;
  result_type: "segmentation.sample";
  sample_id: string;
  frame_count: 1;
  source_frame_index: number;
  candidates: NonNullable<SegmentationPreviewResult["candidates"]>;
  artifacts: Record<string, string>;
  /** Objects chosen on another frame: checked by playing the episode result. */
  omitted_objects?: number[];
  /** Objects SAM did not find on this frame (the sample still renders). */
  missing_objects?: number[];
  review_signals?: SegmentationPreviewResult["review_signals"];
  /** Pixel area of each decided object's mask on this frame (confirmable). */
  object_masks?: Record<string, number>;
  /** Robot body objects rendered from the frame's robot state (not confirmable). */
  robot_objects?: Array<{
    object_id: number;
    role: RobotBodyRole;
    calibration_id: string;
    area_pixels: number;
    sam_support: number | null;
    dark_fallback: boolean;
    big_unsupported: boolean;
  }>;
};

export type SegmentationAnchor = {
  mask_sha256: string;
  object_id: number;
  frame_index: number;
  area_pixels: number;
};

/** Confirm an object's mask in a finished sample; episode runs start from it. */
export function confirmSegmentationAnchor(
  sampleId: string,
  profileId: string,
  objectId: number,
) {
  return requestJson<SegmentationAnchor>(
    `/api/v1/segmentation/samples/${encodeURIComponent(sampleId)}/anchors`,
    {
      method: "POST",
      body: JSON.stringify({ profile_id: profileId, object_id: objectId }),
    },
  );
}
export function createSegmentationSample(
  profileId: string,
  key: string,
  spec: Omit<
    SegmentationSpec,
    "fingerprint" | "source_preview_id" | "selected_candidate_ids"
  > & { frame_token: string; frame_index: number },
  signal?: AbortSignal,
) {
  return requestJson<Job>("/api/v1/segmentation/samples", {
    method: "POST",
    body: JSON.stringify({ profile_id: profileId, idempotency_key: key, spec }),
    signal,
  });
}
export function sampleArtifactUrl(
  sampleId: string,
  name: string,
  profileId: string,
) {
  return `/api/v1/segmentation/samples/${encodeURIComponent(sampleId)}/artifacts/${encodeURIComponent(name)}?profile_id=${encodeURIComponent(profileId)}`;
}

export function prepareSegmentationBatch(
  input: Omit<Parameters<typeof createSegmentationBatch>[0], "fingerprint"> & {
    metadata_revision: string;
  },
) {
  return requestJson<Job>("/api/v1/segmentation/batches/prepare", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export type ConfirmedSegmentationObject = {
  object_id: number;
  name: string;
  target: SegmentationTarget;
  prompts: SegmentationPrompt[];
  corrections: SegmentationCorrection[];
};
export type SegmentationWorkspace = {
  revision: number;
  metadata_revision: string;
  stale: boolean;
  objects: ConfirmedSegmentationObject[];
};
export type SegmentationWorkspaceScope = {
  profile_id: string;
  dataset_id: string;
  episode_index: number;
  video_key: string;
};
export function getSegmentationWorkspace(
  scope: SegmentationWorkspaceScope,
  signal?: AbortSignal,
) {
  const query = new URLSearchParams({
    ...scope,
    episode_index: String(scope.episode_index),
  });
  return requestJson<SegmentationWorkspace>(
    `/api/v1/segmentation/workspace?${query}`,
    { signal },
  );
}
/** A workspace as a save (or a rebind) left it. */
export type SavedSegmentationWorkspace = SegmentationWorkspace & {
  /** Approvals this save revoked (previews made from other objects). */
  revoked?: { approvals: number; batch_items: number };
};
export function saveSegmentationWorkspace(
  scope: SegmentationWorkspaceScope,
  workspace: SegmentationWorkspace,
  objects: ConfirmedSegmentationObject[],
) {
  return requestJson<SavedSegmentationWorkspace>(
    "/api/v1/segmentation/workspace",
    {
      method: "PUT",
      body: JSON.stringify({
        ...scope,
        expected_revision: workspace.revision,
        metadata_revision: workspace.metadata_revision,
        objects,
      }),
    },
  );
}

/** Whether stale objects can be kept on the current source (and the result). */
export type SegmentationWorkspaceRebind = {
  compatible: boolean;
  /** Why not, in words (null when they can be kept). */
  reason: string | null;
  /**
   * The workspace saved again under the current metadata (apply only), with
   * the approvals that save revoked, as any save.
   */
  workspace: SavedSegmentationWorkspace | null;
};

/**
 * Objects saved before meta/info.json changed: with `apply` false, whether
 * this episode camera's video is still the one they were saved on; with
 * `apply`, the same objects saved again under the current metadata.
 */
export function rebindSegmentationWorkspace(
  scope: SegmentationWorkspaceScope,
  workspace: SegmentationWorkspace,
  apply: boolean,
) {
  return requestJson<SegmentationWorkspaceRebind>(
    "/api/v1/segmentation/workspace/rebind",
    {
      method: "POST",
      body: JSON.stringify({
        ...scope,
        expected_revision: workspace.revision,
        apply,
      }),
    },
  );
}

export type SegmentationWorkspaceImpact = {
  /** Single-preview approvals the save would revoke. */
  approved_previews: number;
  /** Batch items whose approval the save would revoke, in `batches` batches. */
  approved_items: number;
  batches: number;
  /** Whether `previewId` was made from these objects (null without one). */
  preview_matches: boolean | null;
};

/** What saving these objects would revoke, without saving. */
export function getSegmentationWorkspaceImpact(
  scope: SegmentationWorkspaceScope,
  workspace: SegmentationWorkspace,
  objects: ConfirmedSegmentationObject[],
  previewId?: string,
) {
  return requestJson<SegmentationWorkspaceImpact>(
    "/api/v1/segmentation/workspace/impact",
    {
      method: "POST",
      body: JSON.stringify({
        ...scope,
        expected_revision: workspace.revision,
        metadata_revision: workspace.metadata_revision,
        objects,
        ...(previewId ? { preview_id: previewId } : {}),
      }),
    },
  );
}

// ---------------------------------------------------------------------------
// Robot body (state-driven robot masks): profiles and per-dataset calibrations.

export function listRobotBodyProfiles() {
  return requestJson<{ profiles: RobotBodyProfile[] }>(
    "/api/v1/segmentation/robot-body/profiles",
  ).then((body) => (Array.isArray(body?.profiles) ? body.profiles : []));
}

export function listRobotBodyCalibrations(
  profileId: string,
  filter: { datasetId?: string; robotProfileId?: string } = {},
) {
  const query = new URLSearchParams({ profile_id: profileId });
  if (filter.datasetId) query.set("dataset_id", filter.datasetId);
  if (filter.robotProfileId)
    query.set("robot_profile_id", filter.robotProfileId);
  return requestJson<{ calibrations: RobotBodyCalibration[] }>(
    `/api/v1/segmentation/robot-body/calibrations?${query}`,
  ).then((body) =>
    Array.isArray(body?.calibrations) ? body.calibrations : [],
  );
}

export function getRobotBodyCalibration(
  calibrationId: string,
  profileId: string,
) {
  const query = new URLSearchParams({ profile_id: profileId });
  return requestJson<{
    calibration: RobotBodyCalibration;
    record: Record<string, unknown>;
  }>(`/api/v1/segmentation/robot-body/calibrations/${calibrationId}?${query}`);
}

export function createRobotBodyCalibration(input: RobotBodyCalibrationCreate) {
  return requestJson<Job>("/api/v1/segmentation/robot-body/calibrations", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export function robotBodySheetUrl(calibrationId: string, profileId: string) {
  const query = new URLSearchParams({ profile_id: profileId });
  return `/api/v1/segmentation/robot-body/calibrations/${calibrationId}/sheet.jpg?${query}`;
}
