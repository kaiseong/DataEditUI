import type { LanguageAtom } from "@/types/language.types";
import { formatDuration } from "./job-presentation";
import { OUTPUT_NAME_PATTERN } from "./name-rules";
import {
  isUnreadableDetail,
  knownDetailMessage,
  NETWORK_ERROR_MESSAGE,
  statusMessage,
  timeoutMessage,
  validationMessage,
} from "./request-errors";

export type Profile = {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
};

export type DatasetReadiness =
  | "ready"
  | "incomplete"
  | "unsupported"
  | "invalid";

export type DatasetSummary = {
  id: string;
  storage_area: "raw" | "derived";
  relative_path: string;
  name: string;
  codebase_version: string | null;
  readiness: DatasetReadiness;
  robot_type: string | null;
  total_episodes: number | null;
  total_frames: number | null;
  total_tasks: number | null;
  fps: number | null;
  fingerprint: string;
  scan_error: string | null;
  first_seen_at: string;
  last_seen_at: string;
  available: boolean;
  /** Bytes of every file, from the last scan; null until a scan records it. */
  total_bytes?: number | null;
  /** Data and video files of the last scan against meta/info.json. */
  file_check?: DatasetFileCheck | null;
};

/**
 * A count that does not match the dataset's metadata: v2.x (`exact`) keeps
 * one file per episode; v3.0 must have every file its meta/episodes points
 * to (`basis` "episodes"), or at least one file per kind when the server
 * does not read meta/episodes. `what` "episodes" counts the episodes
 * meta/episodes lists against info.json. A warning only: readiness stays as
 * it is.
 */
export type DatasetFileProblem = {
  what: "data" | "video" | "episodes";
  /** The camera (video feature key); null for data files and episodes. */
  key: string | null;
  files: number;
  expected: number;
  exact: boolean;
  /** What `expected` comes from; left out: the info.json counts. */
  basis?: "info" | "episodes";
  /** Data files there whose end is not a parquet footer (cut short). */
  cut?: number;
};

export type DatasetFileCheck = {
  data_files: number;
  video_files: Record<string, number>;
  problems: DatasetFileProblem[];
};

/** Totals of the rows a list request with the same filters can return. */
export type DatasetCounts = {
  total: number;
  /** Readable and present (readiness ready, not missing). */
  ready: number;
  raw: number;
  derived: number;
  missing: number;
};

export type DatasetWorkCounts = {
  flags: number;
  annotations: number;
  recipes: number;
};

/** Work kept with a dataset (read-only counts, nothing is linked or moved). */
export type DatasetUsage = {
  dataset_id: string;
  /** Saved segmentation workspaces, batches and templates, per profile. */
  segmentation: {
    profile_id: string;
    profile_name: string | null;
    workspaces: number;
    batches: number;
    /** Templates (not put away) made from the dataset; may be left out. */
    templates?: number;
  }[];
  /** Flags, annotations and recipes under the current meta/info.json. */
  current_version: DatasetWorkCounts;
  /** Kept under an earlier meta/info.json: not shown with the dataset. */
  previous_versions: DatasetWorkCounts;
  /** For a missing dataset: registered ones with the same metadata. */
  same_content: {
    id: string;
    name: string;
    storage_area: "raw" | "derived";
    relative_path: string;
  }[];
};

export type DatasetTrashState =
  | "moving"
  | "trashed"
  | "restoring"
  | "recovery_required"
  | "purge_queued"
  | "purging"
  | "purged";

export type DatasetTrashEntry = {
  dataset: DatasetSummary;
  original_relative_path: string;
  trashed_at: string | null;
  state: DatasetTrashState;
  /** Who asked for the last move or restore (the restorer while restoring). */
  requested_by_profile_id: string;
  requested_by_profile_name?: string | null;
  /** Who moved the dataset to the trash (null when no record says). */
  trashed_by_profile_id?: string | null;
  trashed_by_profile_name?: string | null;
};

export type EpisodeFlags = {
  dataset_id: string;
  dataset_fingerprint: string;
  profile_id: string;
  revision: number;
  episode_indices: number[];
  updated_at: string | null;
};

export type EpisodeFlagChange = {
  episode_index: number;
  flagged: boolean;
};

export type EpisodeAnnotations = {
  dataset_id: string;
  dataset_fingerprint: string;
  profile_id: string;
  episode_index: number;
  revision: number;
  task_override: string | null;
  atoms: LanguageAtom[];
  updated_at: string | null;
};

export type CurationSelectionMode = "all" | "flagged" | "unflagged";
export type CurationOperation =
  | "subset"
  | "delete_flagged"
  | "train_eval_split";

export type TrimConfig = {
  enabled: boolean;
  recompute_statistics?: boolean;
  method: "legacy_motion" | "stationary";
  state_epsilon: number;
  threshold: number;
  hold_time_s: number;
  margin_s: number;
  start_hold_time_s?: number | null;
  end_hold_time_s?: number | null;
  start_margin_s?: number | null;
  end_margin_s?: number | null;
  dimensions: string[];
  episode_overrides: Record<string, { start_frame: number; end_frame: number }>;
};

export type RelativeActionConfig = {
  enabled: boolean;
  dimensions: string[];
  chunk_size: number;
};

export type TrimPreviewEpisode = {
  episode_index: number;
  length: number | null;
  start_frame: number | null;
  end_frame: number | null;
  method: string | null;
  error: string | null;
};

export type RelativeScratch = {
  limit_bytes: number;
  // Recorded length per episode index; empty when the source keeps none.
  episode_lengths: Record<string, number>;
};

export type TrainEvalSplitConfig = {
  method: "flagged" | "random" | "explicit";
  eval_percent: number;
  seed: number;
  eval_episode_indices?: number[];
};

export type CurationRecipe = {
  id: string;
  dataset_id: string;
  dataset_fingerprint: string;
  profile_id: string;
  name: string;
  selection_mode: CurationSelectionMode;
  operation: CurationOperation;
  trim_config: TrimConfig;
  include_annotations: boolean;
  relative_action: RelativeActionConfig;
  split_config: TrainEvalSplitConfig;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
};

export type CurationRecipeSnapshot = {
  id: string;
  recipe_id: string;
  dataset_id: string;
  dataset_fingerprint: string;
  profile_id: string;
  recipe_name: string;
  selection_mode: CurationSelectionMode;
  operation: CurationOperation;
  trim_config: TrimConfig;
  include_annotations: boolean;
  relative_action: RelativeActionConfig;
  split_config: TrainEvalSplitConfig;
  annotation_episode_indices: number[];
  flag_revision: number;
  flagged_episode_indices: number[];
  selected_episode_indices: number[];
  eval_episode_indices: number[];
  created_at: string;
};

export type JobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "interrupted";

export type Job = {
  progress?: {
    stage: string;
    completed: number;
    total: number;
    unit: string;
    elapsed_seconds: number;
    current_item?: string;
    output_name?: string;
    /** Whole-job fraction 0..1 when the job reports a weighted plan. */
    overall?: number;
  } | null;
  id: string;
  kind: string;
  queue_name: string;
  status: JobStatus;
  profile_id: string;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  /** "summary" when the list request dropped large lists from `result`. */
  result_detail?: "full" | "summary";
  error_code: string | null;
  error_message: string | null;
  idempotency_key: string;
  rq_job_id: string | null;
  created_at: string;
  enqueued_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  cancellation_requested: boolean;
  cancellation_requested_at: string | null;
  cancellation_guarded_at: string | null;
  validation_job_id?: string | null;
  wait_reason?: string | null;
  queue_position?: number | null;
  profile_name?: string | null;
  /** Runs started so far; a worker-lost retry adds one. */
  attempt?: number;
  /** When the owner marked this failure as seen ("확인함"). */
  acknowledged_at?: string | null;
  /** Name of the dataset the job works on, attached by the server. */
  dataset_name?: string | null;
  /**
   * Set on the one row that stands for a folded segmentation batch; that row's
   * `status` is the batch's (running while any preview runs).
   */
  batch_summary?: JobBatchSummary | null;
  /** What a queued job waits behind: the job ahead, or the one its worker runs. */
  queue_ahead?: JobAhead | null;
};

export type JobBatchSummary = {
  batch_id: string;
  /** The batch's state, also sent as the row's `status`. */
  status?: JobStatus;
  total: number;
  /** Per status, over the previews the review list shows (corrections in). */
  counts: Partial<Record<JobStatus, number>>;
  /** Failed or interrupted previews nobody has acknowledged yet. */
  attention: number;
};

export type JobAhead = {
  kind: string;
  status: string;
  profile_name?: string | null;
};

export type JobEvent = {
  sequence: number;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: string;
};

export type ValidationMode = "quick" | "full" | "export_gate";

export type ValidationCheckStatus =
  | "pending"
  | "running"
  | "passed"
  | "warning"
  | "failed"
  | "skipped";

export type ValidationCheck = {
  id: string;
  label: string;
  status: ValidationCheckStatus;
  failures: number;
  warnings: number;
  detail?: string;
};

export type ValidationProgressSnapshot = {
  stage: "metadata" | "data" | "video" | "statistics" | "complete";
  completed: number;
  total: number;
  decoded_frames: number;
  elapsed_seconds: number;
  checks: ValidationCheck[];
};

export type ValidationResult = {
  validator_policy?: string;
  mode: ValidationMode;
  passed: boolean;
  checked_episodes: number;
  total_episodes: number;
  checked_frames: number;
  failures: number;
  warnings: number;
  checks?: ValidationCheck[];
  issues: Array<{
    severity: "WARN" | "FAIL";
    code: string;
    message: string;
    episode_index?: number;
  }>;
  /** Summary lists keep the first issues only; this is the full count. */
  issues_total?: number;
};

export type ValidationRun = {
  job_id: string;
  dataset_id: string;
  dataset_fingerprint: string;
  mode: ValidationMode;
  created_at: string;
  started_at?: string | null;
  status: JobStatus;
  progress?: ValidationProgressSnapshot | null;
  result: ValidationResult | null;
  /** The stored result as text; null without a result or with "summary". */
  result_json?: string | null;
  error_code: string | null;
  error_message: string | null;
  finished_at: string | null;
  /** "summary": `result.issues` holds only the first issues. */
  result_detail?: "full" | "summary";
  /**
   * Whether the result was checked under the server's current validator policy,
   * the only results a delivery reuses. Null without a result; may be left out.
   */
  current_policy?: boolean | null;
};

export type QueueWorkers = {
  queue: string;
  workers: number;
  /** false: new jobs of this queue wait until a worker (or the adaptive pool) runs */
  served: boolean;
};

export type MaintenanceNotice = { message: string; until: string };

export type SystemHealth = {
  ok: boolean;
  service: string;
  database: "ok" | "error";
  queue: "ok" | "error";
  schema_versions: number[];
  // Optional: a server may leave these out.
  version?: { release: string; commit: string };
  queues?: QueueWorkers[];
  notice?: MaintenanceNotice | null;
};

export type SystemResources = {
  enabled: boolean;
  healthy: boolean;
  sampled_at: string | null;
  cpu_available_percent: number | null;
  memory_available_percent: number | null;
  iowait_percent: number | null;
  active_jobs: number;
  max_parallel_jobs: number;
  queued_jobs: number;
  reserved_worker_slots: number;
  managed_running_jobs: number;
  minimum_available_percent: number;
  decision:
    | "ready"
    | "no_jobs"
    | "resource_wait"
    | "limit"
    | "warming_up"
    | "unavailable";
  message: string;
  // Optional: a server may leave these out. null = not measured; gpu_reason
  // then says why.
  gpu?: SystemGpu | null;
  gpu_reason?: string | null;
};

/** The whole GPU as nvidia-smi sees it, other users' processes included. */
export type SystemGpu = {
  name: string;
  utilization_percent: number | null;
  memory_used_bytes: number;
  memory_total_bytes: number;
  measured_at: string;
  /** Devices seen; the numbers are the first one's. */
  count: number;
};

export type HuggingFaceDatasetStatus =
  | "not_downloaded"
  | "queued"
  | "downloading"
  | "ready"
  | "update_available"
  | "incomplete"
  | "validation_failed";

export type HuggingFaceDataset = {
  repo_id: string;
  name: string;
  private: boolean;
  gated: boolean;
  downloads: number;
  likes: number;
  last_modified: string | null;
  latest_commit_sha: string;
  current_commit_sha: string | null;
  tags: string[];
  status: HuggingFaceDatasetStatus;
};

export type HuggingFaceRevision = {
  name: string;
  kind: "branch" | "tag";
  commit_sha: string;
};

/** The queued or running job a refused request waits for. */
export type BlockingJob = {
  id: string;
  kind: string;
  status: string;
  profile_name?: string | null;
};

export class WorkbenchApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly job?: BlockingJob,
  ) {
    super(message);
    this.name = "WorkbenchApiError";
  }
}

function blockingJob(value: unknown): BlockingJob | undefined {
  if (!value || typeof value !== "object") return undefined;
  const job = value as Record<string, unknown>;
  if (typeof job.kind !== "string" || typeof job.id !== "string")
    return undefined;
  return {
    id: job.id,
    kind: job.kind,
    status: typeof job.status === "string" ? job.status : "",
    profile_name:
      typeof job.profile_name === "string" ? job.profile_name : null,
  };
}

/** Time limits of a request: a read, and a write (it may still be done). */
export const READ_TIMEOUT_MS = 60_000;
export const WRITE_TIMEOUT_MS = 120_000;

export type RequestOptions = RequestInit & {
  /**
   * Milliseconds before the request is given up with a WorkbenchApiError
   * (code "request_timeout"); null for none (a call known to be long). The
   * default is READ_TIMEOUT_MS for GET and HEAD, WRITE_TIMEOUT_MS otherwise.
   */
  timeoutMs?: number | null;
};

function isWrite(init?: RequestInit): boolean {
  const method = (init?.method ?? "GET").toUpperCase();
  return method !== "GET" && method !== "HEAD";
}

/**
 * Every API call of the workbench (segmentation included): a refusal is a
 * WorkbenchApiError with its status and code, in Korean; an accepted job is
 * announced to the job dock. A request the server does not answer within its
 * time limit ends with a WorkbenchApiError too; the caller's own AbortSignal
 * still cancels it as an AbortError.
 */
export async function requestJson<T>(
  path: string,
  options?: RequestOptions,
): Promise<T> {
  const { timeoutMs: ownLimit, ...init } = options ?? {};
  const write = isWrite(init);
  const limit =
    ownLimit === undefined
      ? write
        ? WRITE_TIMEOUT_MS
        : READ_TIMEOUT_MS
      : ownLimit;
  const callerSignal = init.signal ?? undefined;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (callerSignal?.aborted) cancel();
  else callerSignal?.addEventListener("abort", cancel);
  let timedOut = false;
  const timer =
    limit === null
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, limit);
  try {
    return await sendJson<T>(path, { ...init, signal: controller.signal });
  } catch (error) {
    if (timedOut && !callerSignal?.aborted)
      throw new WorkbenchApiError(
        timeoutMessage(Math.ceil((limit ?? 0) / 1000), write),
        0,
        "request_timeout",
      );
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", cancel);
  }
}

async function sendJson<T>(path: string, init: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: {
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
      cache: "no-store",
    });
  } catch (error) {
    // A cancelled request stays an AbortError for the callers that drop it.
    if (error instanceof DOMException && error.name === "AbortError")
      throw error;
    if (init.signal?.aborted) throw error;
    throw new WorkbenchApiError(NETWORK_ERROR_MESSAGE, 0, "network_error");
  }
  if (!response.ok) {
    let message = statusMessage(response.status);
    let code: string | undefined;
    let job: BlockingJob | undefined;
    try {
      const body = (await response.json()) as { detail?: unknown };
      // A reason phrase ("Internal Server Error") or an HTML page says no
      // more than the status: the Korean status sentence stays.
      if (typeof body.detail === "string" && !isUnreadableDetail(body.detail))
        message =
          knownDetailMessage(path, response.status, body.detail) ?? body.detail;
      if (Array.isArray(body.detail)) {
        // FastAPI request validation: [{type, loc, msg, ctx}] in English.
        message = validationMessage(body.detail) ?? message;
      } else if (body.detail && typeof body.detail === "object") {
        if (
          "message" in body.detail &&
          typeof body.detail.message === "string" &&
          !isUnreadableDetail(body.detail.message)
        ) {
          message = body.detail.message;
        }
        if ("code" in body.detail && typeof body.detail.code === "string") {
          code = body.detail.code;
        }
        if ("job" in body.detail) job = blockingJob(body.detail.job);
      }
    } catch {
      // Keep the safe status-only fallback for non-JSON failures.
    }
    throw new WorkbenchApiError(message, response.status, code, job);
  }
  if (response.status === 204) return undefined as T;
  const result = (await response.json()) as T;
  if (
    init.method === "POST" &&
    result &&
    typeof result === "object" &&
    "id" in result &&
    "kind" in result &&
    "status" in result &&
    "profile_id" in result
  ) {
    notifyJobAccepted(result as unknown as Job);
  }
  return result;
}

/** Heard by the job dock: new work was queued, so it looks again at once. */
export const JOB_ACCEPTED_EVENT = "datasetui:job-accepted";

/**
 * Announce queued work: the accepted job, or null when the answer was not a
 * job (a segmentation batch that queued its previews).
 */
export function notifyJobAccepted(job: Job | null = null): void {
  if (typeof window !== "undefined")
    window.dispatchEvent(new CustomEvent(JOB_ACCEPTED_EVENT, { detail: job }));
}

/** Tells every mounted dataset list (the rail's picker) that the set changed. */
export const DATASETS_CHANGED_EVENT = "datasetui:datasets-changed";

export function notifyDatasetsChanged(): void {
  if (typeof window !== "undefined")
    window.dispatchEvent(new Event(DATASETS_CHANGED_EVENT));
}

/**
 * Calls `reload` each time the set of datasets changed (a rename, the trash,
 * a job that ended); the returned function stops listening.
 */
export function onDatasetsChanged(reload: () => void): () => void {
  window.addEventListener(DATASETS_CHANGED_EVENT, reload);
  return () => window.removeEventListener(DATASETS_CHANGED_EVENT, reload);
}

/** The users; with `includeArchived`, the archived ones too (사용자 screen). */
export function listProfiles(
  options: { includeArchived?: boolean } = {},
): Promise<Profile[]> {
  return requestJson(
    options.includeArchived
      ? "/api/v1/profiles?include_archived=true"
      : "/api/v1/profiles",
  );
}

export function createProfile(name: string): Promise<Profile> {
  return requestJson("/api/v1/profiles", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
}

export function updateProfile(
  profileId: string,
  change: { name?: string; archived?: boolean },
): Promise<Profile> {
  return requestJson(`/api/v1/profiles/${encodeURIComponent(profileId)}`, {
    method: "PATCH",
    body: JSON.stringify(change),
  });
}

export type DatasetSort = "newest" | "oldest" | "name_asc" | "name_desc";

export type DatasetFilters = {
  query?: string;
  storageArea?: "raw" | "derived";
  readiness?: DatasetReadiness;
  /** Only datasets whose folder the last scan did not find. */
  missingOnly?: boolean;
};

function datasetFilterQuery(options?: DatasetFilters): URLSearchParams {
  const query = new URLSearchParams();
  if (options?.query?.trim()) query.set("q", options.query.trim());
  if (options?.storageArea) query.set("storage_area", options.storageArea);
  if (options?.readiness) query.set("readiness", options.readiness);
  if (options?.missingOnly) query.set("missing_only", "true");
  return query;
}

export function listDatasets(
  options?: DatasetFilters & {
    sort?: DatasetSort;
    offset?: number;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<DatasetSummary[]> {
  const query = datasetFilterQuery(options);
  query.set("limit", String(options?.limit ?? 500));
  if (options?.sort) query.set("sort", options.sort);
  if (options?.offset) query.set("offset", String(options.offset));
  return requestJson(`/api/v1/datasets?${query}`, { signal: options?.signal });
}

/** Up to `count` rows, asked for in pages of at most 500 (the server limit). */
export async function listDatasetsUpTo(
  count: number,
  options?: DatasetFilters & { sort?: DatasetSort; signal?: AbortSignal },
): Promise<DatasetSummary[]> {
  const rows = new Map<string, DatasetSummary>();
  for (let offset = 0; offset < count; offset += 500) {
    const limit = Math.min(500, count - offset);
    const page = await listDatasets({ ...options, limit, offset });
    for (const row of page) rows.set(row.id, row);
    if (page.length < limit) break;
  }
  return [...rows.values()];
}

/** Totals for every row the same filters match, not only the loaded ones. */
export function countDatasets(
  options?: DatasetFilters & { signal?: AbortSignal },
): Promise<DatasetCounts> {
  return requestJson(`/api/v1/datasets/counts?${datasetFilterQuery(options)}`, {
    signal: options?.signal,
  });
}

/** Read-only: work kept with each dataset (unknown ids are left out). */
export function getDatasetUsage(
  datasetIds: string[],
  signal?: AbortSignal,
): Promise<DatasetUsage[]> {
  return requestJson("/api/v1/datasets/usage", {
    method: "POST",
    body: JSON.stringify({ dataset_ids: datasetIds }),
    signal,
  });
}

export function getDataset(datasetId: string): Promise<DatasetSummary> {
  return requestJson(`/api/v1/datasets/${encodeURIComponent(datasetId)}`);
}

/** A dataset made from another one, with the newest job that made it. */
export type DerivedDataset = {
  dataset: DatasetSummary;
  trashed: boolean;
  job_id: string;
  kind: string;
  finished_at: string | null;
};

/** Datasets made from this one (merges, curations, conversions, exports). */
export function getDerivedDatasets(
  datasetId: string,
  signal?: AbortSignal,
): Promise<DerivedDataset[]> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/derived`,
    { signal },
  );
}

export function getDatasetInfo(datasetId: string): Promise<unknown> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/files/meta/info.json`,
  );
}

export function renameDataset(
  datasetId: string,
  name: string,
  expectedName: string,
): Promise<DatasetSummary> {
  return requestJson(`/api/v1/datasets/${encodeURIComponent(datasetId)}`, {
    method: "PATCH",
    body: JSON.stringify({ name, expected_name: expectedName }),
  });
}

export function trashDataset(
  datasetId: string,
  profileId: string,
  expectedName: string,
  expectedFingerprint: string,
): Promise<DatasetTrashEntry> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/trash`,
    {
      method: "POST",
      body: JSON.stringify({
        profile_id: profileId,
        expected_name: expectedName,
        expected_fingerprint: expectedFingerprint,
      }),
    },
  );
}

export function listDatasetTrash(
  profileId: string,
  signal?: AbortSignal,
): Promise<DatasetTrashEntry[]> {
  const query = new URLSearchParams({ profile_id: profileId, limit: "500" });
  return requestJson(`/api/v1/dataset-trash?${query}`, { signal });
}

export function restoreDatasetFromTrash(
  trashId: string,
  profileId: string,
  expectedFingerprint: string,
): Promise<DatasetSummary> {
  return requestJson(
    `/api/v1/dataset-trash/${encodeURIComponent(trashId)}/restore`,
    {
      method: "POST",
      body: JSON.stringify({
        profile_id: profileId,
        expected_fingerprint: expectedFingerprint,
      }),
    },
  );
}

export function mergeDatasets(
  profileId: string,
  datasetIds: string[],
  outputName: string,
  robotType: string,
  idempotencyKey: string,
  excludeFlagged = false,
): Promise<Job> {
  return requestJson("/api/v1/datasets/merge", {
    method: "POST",
    body: JSON.stringify({
      profile_id: profileId,
      dataset_ids: datasetIds,
      output_name: outputName,
      robot_type: robotType,
      idempotency_key: idempotencyKey,
      exclude_flagged: excludeFlagged,
    }),
  });
}

/** One source's edits a merge applies (task overrides) or can leave out (Flags). */
export type MergeSourceEdits = {
  dataset_id: string;
  /** Episodes whose Task sentence the profile changed. */
  task_overrides: number;
  /** Up to three of the changed Task sentences. */
  override_tasks: string[];
  override_task_count: number;
  flagged: number;
  total_episodes: number | null;
};

export type MergePreview = {
  sources: MergeSourceEdits[];
  /** Reasons the request would be refused now (Korean). */
  problems: string[];
  /** The robot_type every source declares, or null when they differ. */
  robot_type: string | null;
  /** False when the server applies no task overrides (DATASETUI_MERGE_APPLY_TASK_OVERRIDES=0). */
  task_overrides_applied?: boolean;
};

/** The same names the server accepts for a new dataset. */
export { OUTPUT_NAME_PATTERN };

export function previewMerge(
  profileId: string,
  datasetIds: string[],
  outputName: string,
  signal?: AbortSignal,
): Promise<MergePreview> {
  return requestJson("/api/v1/datasets/merge/preview", {
    method: "POST",
    body: JSON.stringify({
      profile_id: profileId,
      dataset_ids: datasetIds,
      ...(OUTPUT_NAME_PATTERN.test(outputName)
        ? { output_name: outputName }
        : {}),
    }),
    signal,
  });
}

export function validateDataset(
  datasetId: string,
  profileId: string,
  mode: ValidationMode,
  idempotencyKey: string,
): Promise<Job> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/validations`,
    {
      method: "POST",
      body: JSON.stringify({
        profile_id: profileId,
        mode,
        idempotency_key: idempotencyKey,
      }),
    },
  );
}

export function listDatasetValidations(
  datasetId: string,
  options: { detail?: "full" | "summary"; signal?: AbortSignal } = {},
): Promise<ValidationRun[]> {
  const query = options.detail ? `?detail=${options.detail}` : "";
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/validations${query}`,
    { signal: options.signal },
  );
}

export function deleteDatasetValidation(
  datasetId: string,
  jobId: string,
): Promise<void> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/validations/${encodeURIComponent(jobId)}`,
    { method: "DELETE" },
  );
}

export function convertDatasetToV21(
  datasetId: string,
  profileId: string,
  outputName: string,
  idempotencyKey: string,
): Promise<Job> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/conversions/v2.1`,
    {
      method: "POST",
      body: JSON.stringify({
        profile_id: profileId,
        output_name: outputName,
        idempotency_key: idempotencyKey,
      }),
    },
  );
}

export function exportDatasetToNas(
  datasetId: string,
  profileId: string,
  outputName: string,
  idempotencyKey: string,
): Promise<Job> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/deliveries/nas`,
    {
      method: "POST",
      body: JSON.stringify({
        profile_id: profileId,
        output_name: outputName,
        idempotency_key: idempotencyKey,
      }),
    },
  );
}

export function uploadDatasetToHuggingFace(
  datasetId: string,
  profileId: string,
  repoName: string,
  visibility: "private" | "public",
  idempotencyKey: string,
): Promise<Job> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/deliveries/huggingface`,
    {
      method: "POST",
      body: JSON.stringify({
        profile_id: profileId,
        repo_name: repoName,
        visibility,
        idempotency_key: idempotencyKey,
      }),
    },
  );
}

export type PcTransferTarget = {
  host: string;
  port: number;
  username: string;
  destination: string;
};

export function copyDatasetToPcWithKey(
  datasetId: string,
  profileId: string,
  target: PcTransferTarget,
  idempotencyKey: string,
): Promise<Job> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/deliveries/pc/key`,
    {
      method: "POST",
      body: JSON.stringify({
        profile_id: profileId,
        ...target,
        idempotency_key: idempotencyKey,
      }),
    },
  );
}

export function copyDatasetToPcWithPassword(
  datasetId: string,
  profileId: string,
  target: PcTransferTarget,
  password: string,
  idempotencyKey: string,
): Promise<Job> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/deliveries/pc/password`,
    {
      method: "POST",
      body: JSON.stringify({
        profile_id: profileId,
        ...target,
        password,
        idempotency_key: idempotencyKey,
      }),
    },
  );
}

export function getEpisodeFlags(
  datasetId: string,
  profileId: string,
): Promise<EpisodeFlags> {
  const query = new URLSearchParams({ profile_id: profileId });
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/flags?${query}`,
  );
}

export function updateEpisodeFlags(
  datasetId: string,
  profileId: string,
  expectedRevision: number,
  changes: EpisodeFlagChange[],
): Promise<EpisodeFlags> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/flags`,
    {
      method: "PATCH",
      body: JSON.stringify({
        profile_id: profileId,
        expected_revision: expectedRevision,
        changes,
      }),
    },
  );
}

export function getEpisodeAnnotations(
  datasetId: string,
  profileId: string,
  episodeIndex: number,
): Promise<EpisodeAnnotations> {
  const query = new URLSearchParams({ profile_id: profileId });
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/annotations/${episodeIndex}?${query}`,
  );
}

export function replaceEpisodeAnnotations(
  datasetId: string,
  profileId: string,
  episodeIndex: number,
  expectedRevision: number,
  taskOverride: string | null,
  atoms: LanguageAtom[],
): Promise<EpisodeAnnotations> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/annotations/${episodeIndex}`,
    {
      method: "PUT",
      body: JSON.stringify({
        profile_id: profileId,
        expected_revision: expectedRevision,
        task_override: taskOverride,
        atoms,
      }),
    },
  );
}

/**
 * The user's recipes for the dataset's current revision; `includeArchived`
 * adds hidden ones and `includeOtherRevisions` those saved for earlier
 * revisions (read only: they can only be copied into a new recipe).
 */
export function listCurationRecipes(
  datasetId: string,
  profileId: string,
  options: { includeArchived?: boolean; includeOtherRevisions?: boolean } = {},
): Promise<CurationRecipe[]> {
  const query = new URLSearchParams({ profile_id: profileId });
  if (options.includeArchived) query.set("include_archived", "true");
  if (options.includeOtherRevisions)
    query.set("include_other_revisions", "true");
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/recipes?${query}`,
  );
}

export function createCurationRecipe(
  datasetId: string,
  profileId: string,
  name: string,
  selectionMode: CurationSelectionMode,
  operation: CurationOperation,
  trimConfig: TrimConfig,
  includeAnnotations = false,
  relativeAction: RelativeActionConfig = {
    enabled: false,
    dimensions: [],
    chunk_size: 50,
  },
  splitConfig: TrainEvalSplitConfig = {
    method: "flagged",
    eval_percent: 20,
    seed: 0,
  },
): Promise<CurationRecipe> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/recipes`,
    {
      method: "POST",
      body: JSON.stringify({
        profile_id: profileId,
        name,
        selection_mode: selectionMode,
        operation,
        trim_config: trimConfig,
        include_annotations: includeAnnotations,
        relative_action: relativeAction,
        split_config: splitConfig,
      }),
    },
  );
}

/** The fields a recipe PATCH changes; the ones left out stay as stored. */
export type CurationRecipeChange = {
  name?: string;
  selection_mode?: CurationSelectionMode;
  operation?: CurationOperation;
  trim_config?: TrimConfig;
  include_annotations?: boolean;
  relative_action?: RelativeActionConfig;
  split_config?: TrainEvalSplitConfig;
  archived?: boolean;
};

export function updateCurationRecipe(
  recipeId: string,
  profileId: string,
  change: CurationRecipeChange,
): Promise<CurationRecipe> {
  return requestJson(`/api/v1/recipes/${encodeURIComponent(recipeId)}`, {
    method: "PATCH",
    body: JSON.stringify({ profile_id: profileId, ...change }),
  });
}

export async function previewTrim(
  datasetId: string,
  trimConfig: TrimConfig,
  episodeIndices: number[],
): Promise<TrimPreviewEpisode[]> {
  const preview = await requestJson<{ episodes: TrimPreviewEpisode[] }>(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/trim-preview`,
    {
      method: "POST",
      body: JSON.stringify({
        trim_config: trimConfig,
        episode_indices: episodeIndices,
      }),
    },
  );
  return preview.episodes;
}

export function getRelativeScratch(
  datasetId: string,
): Promise<RelativeScratch> {
  return requestJson(
    `/api/v1/datasets/${encodeURIComponent(datasetId)}/relative-scratch`,
  );
}

export function runCurationRecipe(
  recipeId: string,
  profileId: string,
  outputName: string,
  idempotencyKey: string,
): Promise<Job> {
  return requestJson(`/api/v1/recipes/${encodeURIComponent(recipeId)}/runs`, {
    method: "POST",
    body: JSON.stringify({
      profile_id: profileId,
      output_name: outputName,
      idempotency_key: idempotencyKey,
    }),
  });
}

export function snapshotCurationRecipe(
  recipeId: string,
  profileId: string,
): Promise<CurationRecipeSnapshot> {
  return requestJson(
    `/api/v1/recipes/${encodeURIComponent(recipeId)}/snapshots`,
    {
      method: "POST",
      body: JSON.stringify({ profile_id: profileId }),
    },
  );
}

export type JobListOptions = {
  /** Newest-first page size, 1–200 (server default 100). */
  limit?: number;
  offset?: number;
  /** Jobs older than this job id (cursor paging; new jobs never shift it). */
  before?: string;
  /**
   * Server-side search: job kind, output/dataset/repository names, a preview's
   * episode ("Episode 12") or camera.
   */
  query?: string;
  /** Kinds whose screen label holds the search text; they match it too. */
  queryKinds?: string[];
  /** Kinds left out (editor samples, for example). */
  excludeKinds?: string[];
  /** Leaves out segmentation previews outside any batch; batches stay. */
  excludeSinglePreviews?: boolean;
  /** Only jobs that ended at or after this time (ISO 8601). */
  finishedAfter?: string;
  datasetId?: string;
  /** Jobs in this state only. */
  status?: JobStatus;
  /** One job kind only. */
  kind?: string;
  /** Jobs of any of these kinds. */
  kinds?: readonly string[];
  /** Queued or running jobs only. */
  activeOnly?: boolean;
  /** Failed or interrupted jobs nobody has acknowledged yet. */
  needsAttention?: boolean;
  /** One row per segmentation batch, with `batch_summary`. */
  foldBatches?: boolean;
  /**
   * "summary" drops large per-episode lists from `result` (merge/curation
   * results reach hundreds of kilobytes each) while keeping the identity fields
   * that build result links. Use it for anything that polls.
   */
  detail?: "full" | "summary";
};

/** The API's largest job page; a full page means older jobs may exist. */
export const JOB_LIST_PAGE = 200;

export function listJobs(
  profileId?: string,
  signal?: AbortSignal,
  options: JobListOptions = {},
): Promise<Job[]> {
  const query = new URLSearchParams({
    limit: String(options.limit ?? JOB_LIST_PAGE),
  });
  if (options.offset) query.set("offset", String(options.offset));
  if (options.before) query.set("before", options.before);
  if (profileId) query.set("profile_id", profileId);
  if (options.detail) query.set("result_detail", options.detail);
  if (options.query?.trim()) {
    query.set("q", options.query.trim());
    for (const kind of options.queryKinds ?? []) query.append("q_kind", kind);
  }
  for (const kind of options.excludeKinds ?? [])
    query.append("exclude_kind", kind);
  if (options.excludeSinglePreviews)
    query.set("exclude_single_previews", "true");
  if (options.finishedAfter) query.set("finished_after", options.finishedAfter);
  if (options.datasetId) query.set("dataset_id", options.datasetId);
  if (options.status) query.set("status", options.status);
  if (options.kind) query.set("kind", options.kind);
  for (const kind of options.kinds ?? []) query.append("kind", kind);
  if (options.activeOnly) query.set("active_only", "true");
  if (options.needsAttention) query.set("needs_attention", "true");
  if (options.foldBatches) query.set("fold_batches", "true");
  return requestJson(`/api/v1/jobs?${query}`, { signal });
}

export async function listActiveTeamJobs(
  signal?: AbortSignal,
  options: { foldBatches?: boolean } = {},
): Promise<Job[]> {
  const items = new Map<string, Job>();
  const fold = options.foldBatches ? "&fold_batches=true" : "";
  for (let offset = 0; ; offset += 200) {
    const page = await requestJson<Job[]>(
      `/api/v1/jobs?active_only=true&limit=200&offset=${offset}&result_detail=summary${fold}`,
      { signal },
    );
    for (const job of page) items.set(job.id, job);
    if (page.length < 200) return [...items.values()];
  }
}

export function deleteHuggingFaceDataset(
  profileId: string,
  dataset: HuggingFaceDataset,
  idempotencyKey: string,
): Promise<Job> {
  return requestJson(
    `/api/v1/hf/datasets/${encodeURIComponent(dataset.name)}/delete`,
    {
      method: "POST",
      body: JSON.stringify({
        profile_id: profileId,
        expected_repo_id: dataset.repo_id,
        expected_commit_sha: dataset.latest_commit_sha,
        confirmed: true,
        idempotency_key: idempotencyKey,
      }),
    },
  );
}

export function emptyDatasetTrash(
  profileId: string,
  entries: DatasetTrashEntry[],
  idempotencyKey: string,
): Promise<Job> {
  return requestJson("/api/v1/dataset-trash/empty", {
    method: "POST",
    body: JSON.stringify({
      profile_id: profileId,
      confirmed: true,
      idempotency_key: idempotencyKey,
      items: entries.map((entry) => ({
        dataset_id: entry.dataset.id,
        expected_fingerprint: entry.dataset.fingerprint,
      })),
    }),
  });
}

export function getJob(jobId: string): Promise<Job> {
  return requestJson(`/api/v1/jobs/${encodeURIComponent(jobId)}`);
}

/**
 * Cancel the profile's job. With `onlyQueued`, only a job still waiting in
 * its queue is cancelled; one already running is left as it is (the server
 * decides, so a job picked up meanwhile is never asked to stop).
 */
export function cancelJob(
  jobId: string,
  profileId: string,
  { onlyQueued = false }: { onlyQueued?: boolean } = {},
): Promise<Job> {
  const query = onlyQueued ? "?only_queued=true" : "";
  return requestJson(
    `/api/v1/jobs/${encodeURIComponent(jobId)}/cancel${query}`,
    {
      method: "POST",
      body: JSON.stringify({ profile_id: profileId }),
    },
  );
}

/** Mark the owner's failed job (or folded batch) as seen. */
export function acknowledgeJob(jobId: string, profileId: string): Promise<Job> {
  return requestJson(`/api/v1/jobs/${encodeURIComponent(jobId)}/acknowledge`, {
    method: "POST",
    body: JSON.stringify({ profile_id: profileId }),
  });
}

/** "모두 확인함": the owner's listed failures (at most 200) at once. */
export function acknowledgeJobs(
  jobIds: string[],
  profileId: string,
): Promise<{ acknowledged: number }> {
  return requestJson("/api/v1/jobs/acknowledge", {
    method: "POST",
    body: JSON.stringify({ profile_id: profileId, job_ids: jobIds }),
  });
}

export function listMergeJobs(
  profileId: string,
  signal?: AbortSignal,
): Promise<Job[]> {
  // Summary results keep output.episodes, the only result field the page reads.
  const query = new URLSearchParams({
    profile_id: profileId,
    kind: "datasets.merge",
    limit: "50",
    result_detail: "summary",
  });
  return requestJson(`/api/v1/jobs?${query}`, { signal });
}

export function listJobEvents(jobId: string): Promise<JobEvent[]> {
  return requestJson(`/api/v1/jobs/${encodeURIComponent(jobId)}/events`);
}

export function getSystemHealth(): Promise<SystemHealth> {
  return requestJson("/api/v1/system/health");
}

export function getSystemResources(
  signal?: AbortSignal,
): Promise<SystemResources> {
  return requestJson("/api/v1/system/resources", { signal });
}

export function getDeliveryCapabilities(): Promise<{
  hf_upload_configured: boolean;
  hf_namespace: string;
  hf_delete_configured: boolean;
  pc_password_configured: boolean;
}> {
  return requestJson("/api/v1/delivery/capabilities");
}

/**
 * The server reuses Hugging Face's list for a minute per search (statuses are
 * always current); `fresh` asks Hugging Face again ("목록 새로 확인").
 */
export function listHuggingFaceDatasets(
  query = "",
  signal?: AbortSignal,
  { fresh = false }: { fresh?: boolean } = {},
): Promise<HuggingFaceDataset[]> {
  const parameters = new URLSearchParams({ limit: "200" });
  if (query.trim()) parameters.set("q", query.trim());
  if (fresh) parameters.set("fresh", "true");
  return requestJson(`/api/v1/hf/datasets?${parameters}`, { signal });
}

export function listHuggingFaceRevisions(
  datasetName: string,
): Promise<HuggingFaceRevision[]> {
  return requestJson(
    `/api/v1/hf/datasets/${encodeURIComponent(datasetName)}/revisions`,
  );
}

export function importHuggingFaceDataset(
  profileId: string,
  datasetName: string,
  revision: HuggingFaceRevision,
  idempotencyKey: string,
): Promise<Job> {
  return requestJson("/api/v1/hf/imports", {
    method: "POST",
    body: JSON.stringify({
      profile_id: profileId,
      dataset_name: datasetName,
      requested_revision: revision.name,
      commit_sha: revision.commit_sha,
      idempotency_key: idempotencyKey,
    }),
  });
}

export function refreshLibrary(
  profileId: string,
  idempotencyKey: string,
): Promise<Job> {
  return requestJson("/api/v1/jobs", {
    method: "POST",
    body: JSON.stringify({
      kind: "datasets.scan",
      profile_id: profileId,
      payload: { storage_areas: ["raw", "derived"] },
      idempotency_key: idempotencyKey,
    }),
  });
}

export { isActiveJob, isTerminalJob } from "./job-status";

/** The server's message when it is one line of at most 300 characters. */
function shortServerText(message?: string | null): string | null {
  const text = message?.trim();
  return text && text.length <= 300 && !text.includes("\n") ? text : null;
}

/**
 * A processing failure's own Korean sentence, such as the robot body
 * check's "영상 크기가 캘리브레이션 대상과 다릅니다.": DatasetUI writes those
 * for people. English library text may name paths and stays in the job
 * record's raw text.
 */
export function koreanFailureCause(message?: string | null): string | null {
  const text = shortServerText(message);
  return text && /[가-힣]/.test(text) ? text : null;
}

export function publicJobError(
  errorCode: string | null,
  errorMessage?: string | null,
  /** The job's state; without it a lost worker reads as being retried. */
  status?: string,
): string {
  // The server's own Korean message carries the sizes (needed, free, reserved).
  if (errorCode === "staging_space") {
    return (
      errorMessage ||
      "작업 공간(staging)이 부족해 시작하지 않았습니다. 다른 작업이 끝난 뒤 다시 실행하세요."
    );
  }
  // The server's own Korean reason, as it is: a request it refused (an
  // episode over the frame limit) and a keep model that could not be trained
  // or applied ("승인된 영상이 없습니다. …").
  if (errorCode === "request_refused" || errorCode === "keep_model_failed") {
    const reason = errorMessage?.trim();
    if (reason) return reason;
  }
  // Codes whose server message is one of DatasetUI's own fixed sentences
  // (no paths or tracebacks): the cause is shown after the guidance.
  const namedCauses: Record<string, string> = {
    output_name_exists:
      "같은 이름의 출력이 이미 있고 내용이 다릅니다. 다른 이름으로 다시 실행하세요.",
    destination_exists:
      "전달 대상(NAS 이름·Hugging Face 저장소·PC 폴더)이 이미 있습니다. 다른 이름이나 폴더로 다시 요청하세요.",
    delivery_not_configured:
      "서버에 Hugging Face 쓰기 토큰이 설정되지 않았습니다. 관리자에게 설정을 요청하세요.",
    merge_incompatible:
      "원본끼리 합칠 수 없습니다(FPS·feature·robot_type 등). 합치기 화면의 호환 검사를 보고 원본이나 robot_type을 바꾸세요.",
    merge_edits_changed:
      "요청한 뒤 Task 수정이나 Flag가 바뀌어 합치기를 시작하지 않았습니다. 합치기 화면에서 바뀐 내용을 확인하고 다시 요청하세요.",
  };
  if (errorCode && namedCauses[errorCode]) {
    const cause = shortServerText(errorMessage);
    return cause
      ? `${namedCauses[errorCode]} (원인: ${cause})`
      : namedCauses[errorCode];
  }
  if (errorCode === "delivery_rejected") {
    // Hugging Face refused a request (HTTP 4xx). The server's sentence
    // says which: a refused upload leaves the repository this job created
    // without the dataset files; a refused creation leaves nothing.
    const cause = shortServerText(errorMessage);
    const next = cause?.includes("refused the upload")
      ? "이 작업이 만든 저장소가 파일 없이 남아 있으니 HF에서 지우거나 다른 이름으로 다시 요청하세요."
      : cause?.includes("nothing was created")
        ? "저장소는 만들어지지 않았으니 같은 이름으로 다시 요청할 수 있습니다."
        : "HF에서 저장소를 확인한 뒤 다시 요청하세요.";
    const text = `Hugging Face가 요청을 거절해 올리지 못했습니다(권한, 요청 한도, 저장 용량 등). 쓰기 토큰 권한과 조직 저장 용량을 확인하세요. ${next}`;
    return cause ? `${text} (원인: ${cause})` : text;
  }
  const operationErrors: Record<string, string> = {
    delivery_validation_failed:
      "선행 전체 검사가 실패하거나 취소되어 전달하지 않았습니다. 검사 보고서를 확인하세요.",
    credential_unavailable:
      "비밀번호가 만료되거나 임시 저장소를 사용할 수 없습니다. 다시 입력해 새 작업을 요청하세요.",
    hf_delete_denied: "Hugging Face 저장소 삭제 권한을 확인하세요.",
    hf_delete_uncertain:
      "원격 삭제 결과가 불명확합니다. HF에서 확인하세요. 자동 재시도하지 않습니다.",
    confirmation_mismatch:
      "확인 후 데이터셋이 변경되었습니다. 목록을 새로 확인하고 다시 요청하세요.",
  };
  if (errorCode && operationErrors[errorCode])
    return operationErrors[errorCode];
  if (errorCode === "external_outcome_uncertain") {
    // Refusals (HTTP 4xx) have their own code; this one is for a lost
    // connection or a server error. The server's sentence names the repository,
    // the step and the cause; older jobs stored one fixed sentence, which adds
    // nothing.
    const text =
      "전송 중 연결이 끊기거나 서버 오류가 나 외부 저장 결과를 확정할 수 없습니다. 대상 위치를 확인한 뒤 다시 시도하세요. 자동 재시도하지 않습니다.";
    const cause = shortServerText(errorMessage);
    return cause &&
      cause !== "External delivery outcome needs manual verification"
      ? `${text} (원인: ${cause})`
      : text;
  }
  if (errorCode === "gpu_out_of_memory") {
    return "GPU 메모리가 부족해 중단했습니다. 같은 GPU를 쓰는 다른 프로세스의 사용량을 확인하거나 잠시 뒤 다시 실행하세요.";
  }
  if (errorCode === "segmentation_unavailable") {
    return "SAM 분할 모델을 쓸 수 없는 상태라 멈췄습니다(GPU 작업자의 모델 파일·CUDA 설정). 관리자에게 알려 주세요. 임의의 마스크로 대신 만들지 않습니다.";
  }
  if (errorCode === "segmentation_guidance") {
    // The server's own Korean sentence: which object and what to fix.
    return `객체 지정 보정 필요 · ${errorMessage?.trim() || "편집기에서 객체 지정을 고친 뒤 다시 실행하세요."}`;
  }
  if (errorCode === "finalization_outcome_uncertain") {
    return "결과를 저장하던 중 작업자가 멈춰 결과를 확정하지 못했습니다. 출력 위치를 확인한 뒤 다시 실행하세요.";
  }
  if (errorCode === "segmentation_failed") {
    return "SAM 결과의 프레임 또는 마스크가 완전하지 않아 중단했습니다. 입력 범위와 GPU 작업자 기록을 확인하세요.";
  }
  if (errorCode === "export_gate_required") {
    return "현재 파일 내용에 대한 내보내기 검사가 필요합니다. 검증 화면에서 내보내기 검사를 다시 실행하세요.";
  }
  if (errorCode === "validation_interrupted") {
    return "검사 작업자가 중단되었습니다. 자동 재시도하지 않습니다. 원인을 확인한 뒤 다시 검사하세요.";
  }
  if (errorCode === "job_timeout") {
    // The message may name the limit: "... (86400 seconds)".
    const limit = Number(/\((\d+) seconds\)/.exec(errorMessage ?? "")?.[1]);
    return `${limit > 0 ? `제한 시간(${formatDuration(limit)})` : "제한 시간"}을 넘겨 중단했습니다. 자동 재시도하지 않습니다. 범위를 나누거나 관리자에게 제한 시간 조정을 요청하세요.`;
  }
  if (errorCode === "queue_unavailable") {
    return "작업 대기열에 연결할 수 없습니다. 잠시 후 다시 시도하세요.";
  }
  if (errorCode === "storage_unavailable") {
    return "공유 저장소를 읽을 수 없습니다. 관리자에게 확인하세요.";
  }
  if (errorCode === "trash_operation_in_progress") {
    return "다른 데이터셋을 휴지통으로 옮기거나 복구하는 중이라 이 작업을 마치지 못했습니다. 잠시 후 다시 실행하세요.";
  }
  if (errorCode === "hf_unavailable") {
    return "Hugging Face에 연결할 수 없습니다. 잠시 후 다시 시도하세요.";
  }
  if (errorCode === "hf_source_not_found") {
    return "선택한 revision을 찾을 수 없습니다. 목록을 새로 확인하세요.";
  }
  if (errorCode === "hf_import_too_large") {
    return "허용된 가져오기 용량을 초과했습니다. 관리자에게 확인하세요.";
  }
  if (errorCode === "hf_revision_conflict") {
    return "같은 revision의 저장 내용이 달라 안전하게 중단했습니다.";
  }
  if (errorCode === "hf_validation_failed") {
    return "LeRobot 데이터셋 구조 확인에 실패했습니다.";
  }
  if (errorCode === "worker_lost") {
    // The server retries a job it put back in the queue; one that ended
    // (failed, interrupted or cancelled) is not retried.
    return status === "failed" ||
      status === "interrupted" ||
      status === "cancelled"
      ? "작업자가 중단되어 작업이 멈췄습니다. 자동으로 다시 시도하지 않으니 다시 실행하세요."
      : "작업자가 중단되어 자동으로 다시 시도하고 있습니다.";
  }
  if (errorCode === "worker_lost_repeated") {
    return "작업자가 여러 번 연속으로 중단되어 더 이상 자동으로 다시 시도하지 않습니다. 작업 크기(메모리·저장 공간)나 작업자 상태를 확인한 뒤 다시 실행하세요.";
  }
  if (errorCode === "source_revision_changed") {
    return "원본 데이터셋 revision이 바뀌어 안전하게 중단했습니다.";
  }
  if (errorCode === "source_content_changed") {
    return "원본 데이터셋의 파일 내용이 작업을 등록할 때와 달라 안전하게 중단했습니다. 영역 분할 작업 묶음이면 3단계 출력 카드에서 바뀐 파일을 확인하고 같은 범위로 새 묶음을 만드세요.";
  }
  if (errorCode === "curation_failed") {
    // Every processing failure (datasets, segmentation, calibration), so the
    // words name no kind; the cause only when it is DatasetUI's own Korean
    // sentence (English text may name paths).
    const cause = koreanFailureCause(errorMessage);
    const text =
      "작업을 처리하던 중 실패했습니다. 원본 상태와 설정을 확인한 뒤 다시 실행하고, 반복되면 관리자에게 작업 ID를 알려 주세요.";
    return cause ? `${text} (원인: ${cause})` : text;
  }
  if (errorCode === "job_failed") {
    return "예상하지 못한 오류로 작업을 완료하지 못했습니다. 다시 실행해도 반복되면 작업 기록의 오류 내용을 복사해 관리자에게 알려 주세요.";
  }
  return "작업을 완료하지 못했습니다. 반복되면 작업 기록의 오류 내용을 복사해 관리자에게 알려 주세요.";
}
