// Generated from the backend's OpenAPI schema by backend/tests/api_types.py.
// Do not edit: change the model in backend/datasetui and regenerate
// (cd backend && PYTHONPATH=.:tests python tests/api_types.py).
//
// A field with a default is optional here even where a response always carries it:
// the schema describes what the backend accepts.

export type AnchorCreate = {
  profile_id: string;
  object_id: number;
};

export type AnnotationToolCall = {
  type: "function";
  function: AnnotationToolFunction;
};

export type AnnotationToolFunction = {
  name: "say";
  arguments: SayToolArguments;
};

export type ApplyCreate = {
  profile_id: string;
  idempotency_key: string;
  dataset_id: string;
  video_keys?: Array<string> | null;
  episode_indices?: Array<number> | null;
};

export type ApprovedPreview = {
  preview_id: string;
  approval_token: string;
};

export type BatchApprove = {
  profile_id: string;
  recipe_hash: string;
};

export type BatchCreate = {
  profile_id: string;
  idempotency_key: string;
  template_id: string;
  dataset_id: string;
  fingerprint: string;
  episode_indices: Array<number>;
  video_keys: Array<string>;
  same_camera_setup_confirmed?: boolean;
};

export type BatchExportCreate = {
  profile_id: string;
  idempotency_key: string;
  output_name: string;
  recompute_statistics?: boolean;
  episodes?: "processed" | "all";
  include_annotations?: boolean;
  background?: "preview" | "white" | "gray" | "black";
  edge_margin_px?: number | null;
  scope?: "batch" | "group";
  approved_only?: boolean;
};

export type BatchPrepare = {
  profile_id: string;
  idempotency_key: string;
  template_id: string;
  dataset_id: string;
  fingerprint?: null;
  episode_indices: Array<number>;
  video_keys: Array<string>;
  same_camera_setup_confirmed?: boolean;
  metadata_revision: string;
};

export type BatchPreviewBind = {
  profile_id: string;
  preview_id: string;
};

export type BatchRerun = {
  profile_id: string;
  item_ids: Array<string>;
};

export type CalibrationCameras = {
  head: string;
  left_wrist?: string | null;
  right_wrist?: string | null;
};

export type CalibrationCreate = {
  profile_id: string;
  idempotency_key: string;
  dataset_id: string;
  fingerprint?: string | null;
  robot_profile_id: string;
  torso_deg: Array<number>;
  head_deg: Array<number>;
  cameras: CalibrationCameras;
  sampling?: CalibrationSampling;
};

export type CalibrationSampling = {
  max_lut_frames?: number;
  lut_stride?: number;
  head_fit_episode?: number | null;
  refine_frames?: number;
  dense_bin_frames?: number;
  body_check?: boolean;
  body_episodes?: number;
  body_frames_per_episode?: number;
};

export type CameraTemplate = {
  reuse_policy?: "legacy" | "text_by_default";
  source_episode_index?: number | null;
  video_key: string;
  camera_mode: "fixed" | "wrist";
  mode?: "protect_foreground" | "replace_background" | "object_selection";
  prompts?: Array<RegionPrompt>;
  corrections?: Array<Correction>;
  manual_regions?: Array<ManualRegion>;
  edge_margin_px?: number;
};

export type CandidateReference = {
  sample_id: string;
  candidate_id: string;
};

export type ConfirmedObject = {
  object_id: number;
  name: string;
  target: string;
  prompts?: Array<RegionPrompt>;
  corrections?: Array<Correction>;
};

export type Correction = {
  member_candidate_id?: string | null;
  object_id?: number | null;
  frame_index: number;
  target: "replace" | "protect";
  operation?: "add" | "erase";
  radius: number;
  points: Array<Point>;
};

export type CurationRecipe = {
  id: string;
  dataset_id: string;
  dataset_fingerprint: string;
  profile_id: string;
  name: string;
  selection_mode: "all" | "flagged" | "unflagged";
  operation: "subset" | "delete_flagged" | "train_eval_split";
  trim_config: TrimConfig;
  include_annotations: boolean;
  relative_action: RelativeActionConfig;
  split_config: TrainEvalSplitConfigOutput;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
};

export type CurationRecipeCreate = {
  profile_id: string;
  name: string;
  selection_mode: "all" | "flagged" | "unflagged";
  operation?: "subset" | "delete_flagged" | "train_eval_split";
  trim_config?: TrimConfig;
  include_annotations?: boolean;
  relative_action?: RelativeActionConfig;
  split_config?: TrainEvalSplitConfigInput;
};

export type CurationRecipeSnapshot = {
  id: string;
  recipe_id: string;
  dataset_id: string;
  dataset_fingerprint: string;
  profile_id: string;
  recipe_name: string;
  selection_mode: "all" | "flagged" | "unflagged";
  operation: "subset" | "delete_flagged" | "train_eval_split";
  trim_config: TrimConfig;
  include_annotations: boolean;
  relative_action: RelativeActionConfig;
  split_config: TrainEvalSplitConfigOutput;
  annotation_episode_indices: Array<number>;
  flag_revision: number;
  flagged_episode_indices: Array<number>;
  selected_episode_indices: Array<number>;
  eval_episode_indices: Array<number>;
  created_at: string;
};

export type CurationRecipeSnapshotCreate = {
  profile_id: string;
};

export type CurationRecipeUpdate = {
  profile_id: string;
  name?: string | null;
  selection_mode?: ("all" | "flagged" | "unflagged") | null;
  operation?: ("subset" | "delete_flagged" | "train_eval_split") | null;
  trim_config?: TrimConfig | null;
  include_annotations?: boolean | null;
  relative_action?: RelativeActionConfig | null;
  split_config?: TrainEvalSplitConfigInput | null;
  archived?: boolean | null;
};

export type CurationRunCreate = {
  profile_id: string;
  output_name: string;
  idempotency_key: string;
};

export type Dataset = {
  id: string;
  storage_area: "raw" | "derived";
  relative_path: string;
  name: string;
  codebase_version: string | null;
  readiness: "ready" | "incomplete" | "unsupported" | "invalid";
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
  total_bytes?: number | null;
  file_check?: DatasetFileCheck | null;
};

export type DatasetConversionCreate = {
  profile_id: string;
  output_name: string;
  idempotency_key: string;
};

export type DatasetCounts = {
  total: number;
  ready: number;
  raw: number;
  derived: number;
  missing: number;
};

export type DatasetFileCheck = {
  data_files: number;
  video_files: Record<string, number>;
  problems: Array<DatasetFileProblem>;
};

export type DatasetFileProblem = {
  what: "data" | "video" | "episodes";
  key: string | null;
  files: number;
  expected: number;
  exact: boolean;
  basis?: "info" | "episodes";
  cut?: number;
};

export type DatasetMergeCreate = {
  profile_id: string;
  dataset_ids: Array<string>;
  output_name: string;
  robot_type: string;
  idempotency_key: string;
  exclude_flagged?: boolean;
};

export type DatasetSameContent = {
  id: string;
  name: string;
  storage_area: "raw" | "derived";
  relative_path: string;
};

export type DatasetSegmentationUsage = {
  profile_id: string;
  profile_name: string | null;
  workspaces: number;
  batches: number;
  templates?: number;
};

export type DatasetTrashCreate = {
  profile_id: string;
  expected_name: string;
  expected_fingerprint: string;
};

export type DatasetTrashEmptyCreate = {
  profile_id: string;
  items: Array<TrashPurgeItem>;
  confirmed: true;
  idempotency_key: string;
};

export type DatasetTrashEntry = {
  dataset: Dataset;
  original_relative_path: string;
  trashed_at: string | null;
  state: "moving" | "trashed" | "restoring" | "recovery_required" | "purge_queued" | "purging" | "purged";
  requested_by_profile_id: string;
  requested_by_profile_name?: string | null;
  trashed_by_profile_id?: string | null;
  trashed_by_profile_name?: string | null;
};

export type DatasetTrashRestore = {
  profile_id: string;
  expected_fingerprint: string;
};

export type DatasetUpdate = {
  name: string;
  expected_name: string;
};

export type DatasetUsage = {
  dataset_id: string;
  segmentation: Array<DatasetSegmentationUsage>;
  current_version: DatasetWorkCounts;
  previous_versions: DatasetWorkCounts;
  same_content: Array<DatasetSameContent>;
};

export type DatasetUsageRequest = {
  dataset_ids: Array<string>;
};

export type DatasetValidationCreate = {
  profile_id: string;
  mode?: "quick" | "full" | "export_gate";
  idempotency_key: string;
};

export type DatasetWorkCounts = {
  flags: number;
  annotations: number;
  recipes: number;
};

export type DerivedDataset = {
  dataset: Dataset;
  trashed: boolean;
  job_id: string;
  kind: string;
  finished_at: string | null;
};

export type EpisodeAnnotations = {
  dataset_id: string;
  dataset_fingerprint: string;
  profile_id: string;
  episode_index: number;
  revision: number;
  task_override: string | null;
  atoms: Array<LanguageAnnotationAtom>;
  updated_at: string | null;
};

export type EpisodeAnnotationsPut = {
  profile_id: string;
  expected_revision: number;
  task_override?: string | null;
  atoms?: Array<LanguageAnnotationAtom>;
};

export type EpisodeFlagChange = {
  episode_index: number;
  flagged: boolean;
};

export type EpisodeFlagPatch = {
  profile_id: string;
  expected_revision: number;
  changes: Array<EpisodeFlagChange>;
};

export type EpisodeFlags = {
  dataset_id: string;
  dataset_fingerprint: string;
  profile_id: string;
  revision: number;
  episode_indices: Array<number>;
  updated_at: string | null;
};

export type HTTPValidationError = {
  detail?: Array<ValidationError>;
};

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
  tags: Array<string>;
  status: "not_downloaded" | "queued" | "downloading" | "ready" | "update_available" | "incomplete" | "validation_failed";
};

export type HuggingFaceDeleteCreate = {
  profile_id: string;
  expected_repo_id: string;
  expected_commit_sha: string;
  confirmed: true;
  idempotency_key: string;
};

export type HuggingFaceDeliveryCreate = {
  profile_id: string;
  repo_name: string;
  visibility?: "private" | "public";
  idempotency_key: string;
};

export type HuggingFaceImportCreate = {
  profile_id: string;
  dataset_name: string;
  requested_revision: string;
  commit_sha: string;
  idempotency_key: string;
};

export type HuggingFaceRevision = {
  name: string;
  kind: "branch" | "tag";
  commit_sha: string;
};

export type Job = {
  id: string;
  kind: string;
  queue_name: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
  profile_id: string;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  result_detail?: "full" | "summary";
  progress?: Record<string, unknown> | null;
  error_code: string | null;
  error_message: string | null;
  idempotency_key: string;
  rq_job_id: string | null;
  created_at: string;
  enqueued_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  cancellation_requested?: boolean;
  cancellation_requested_at?: string | null;
  cancellation_guarded_at?: string | null;
  validation_job_id?: string | null;
  wait_reason?: string | null;
  queue_position?: number | null;
  profile_name?: string | null;
  attempt?: number;
  acknowledged_at?: string | null;
  dataset_name?: string | null;
  batch_summary?: Record<string, unknown> | null;
  queue_ahead?: Record<string, unknown> | null;
};

export type JobAcknowledgeMany = {
  profile_id: string;
  job_ids: Array<string>;
};

export type JobCancel = {
  profile_id: string;
};

export type JobCreate = {
  kind: string;
  profile_id: string;
  payload?: Record<string, unknown>;
  idempotency_key: string;
};

export type JobEvent = {
  sequence: number;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: string;
};

export type KeepModelRef = {
  model_id: string;
};

export type LanguageAnnotationAtom = {
  role: "user" | "assistant" | "system" | "tool";
  content?: string | null;
  style: ("task_aug" | "subtask" | "plan" | "memory" | "interjection" | "vqa") | null;
  timestamp: number;
  camera?: string | null;
  tool_calls?: Array<AnnotationToolCall> | null;
};

export type MaintenanceNotice = {
  message: string;
  until: string;
};

export type ManualRegion = {
  frame_index?: number | null;
  box?: [number, number, number, number] | null;
  points?: Array<Point>;
};

export type MergePreview = {
  sources: Array<MergeSourceEdits>;
  problems: Array<string>;
  robot_type?: string | null;
  task_overrides_applied?: boolean;
};

export type MergePreviewRequest = {
  profile_id: string;
  dataset_ids: Array<string>;
  output_name?: string | null;
};

export type MergeSourceEdits = {
  dataset_id: string;
  task_overrides: number;
  override_tasks: Array<string>;
  override_task_count: number;
  flagged: number;
  total_episodes?: number | null;
};

export type NasDeliveryCreate = {
  profile_id: string;
  output_name: string;
  idempotency_key: string;
};

export type PcKeyDeliveryCreate = {
  profile_id: string;
  host: string;
  port?: number;
  username: string;
  destination: string;
  idempotency_key: string;
};

export type PcPasswordDeliveryCreate = {
  profile_id: string;
  host: string;
  port?: number;
  username: string;
  password: string;
  destination: string;
  idempotency_key: string;
};

export type PendingPreviewSpec = {
  dataset_id: string;
  fingerprint?: null;
  episode_index: number;
  video_key: string;
  mode?: "replace_background" | "protect_foreground" | "object_selection";
  render_mode?: ("black" | "white" | "gray" | "image") | null;
  background_base64?: string | null;
  camera_mode?: "fixed" | "wrist";
  edge_margin_px?: number;
  manual_regions?: Array<ManualRegion>;
  source_preview_id?: string | null;
  selected_candidate_ids?: Array<string>;
  prompts?: Array<RegionPrompt>;
  corrections?: Array<Correction>;
  frame_token: string;
};

export type Point = {
  x: number;
  y: number;
};

export type PreviewApprove = {
  profile_id: string;
  recipe_hash: string;
};

export type PreviewCreate = {
  profile_id: string;
  idempotency_key: string;
  spec: SegmentationSpec | PendingPreviewSpec;
};

export type Profile = {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
};

export type ProfileCreate = {
  name: string;
};

export type ProfileRequest = {
  profile_id: string;
};

export type ProfileUpdate = {
  name?: string | null;
  archived?: boolean | null;
};

export type PromptPoint = {
  x: number;
  y: number;
  label?: 0 | 1;
};

export type QueueWorkers = {
  queue: string;
  workers: number;
  served: boolean;
};

export type RegionPrompt = {
  object_id?: number | null;
  frame_index: number;
  target: "replace" | "protect";
  text?: string;
  confidence_threshold?: number | null;
  selected_candidates?: Array<CandidateReference>;
  member_candidate_id?: string | null;
  points?: Array<PromptPoint>;
  box?: [number, number, number, number] | null;
  anchor_sha256?: string | null;
  tracking?: ("in_out" | "continuous" | "fixed") | null;
  auto_select?: ("best" | "all") | null;
  source?: "sam" | "robot_body" | "keep_model";
  robot?: RobotBodyRef | null;
  keep_model?: KeepModelRef | null;
};

export type RelativeActionConfig = {
  enabled?: boolean;
  dimensions?: Array<string>;
  chunk_size?: number;
};

export type RelativeScratch = {
  limit_bytes: number;
  episode_lengths: Record<string, number>;
};

export type RobotBodyRef = {
  profile_id: string;
  role: "head" | "left_wrist" | "right_wrist";
  calibration_id: string;
};

export type SampleCreate = {
  profile_id: string;
  idempotency_key: string;
  spec: SampleSpec;
};

export type SampleSpec = {
  dataset_id: string;
  fingerprint?: null;
  episode_index: number;
  video_key: string;
  mode?: "replace_background" | "protect_foreground" | "object_selection";
  render_mode?: ("black" | "white" | "gray" | "image") | null;
  background_base64?: string | null;
  camera_mode?: "fixed" | "wrist";
  edge_margin_px?: number;
  manual_regions?: Array<ManualRegion>;
  source_preview_id?: null;
  selected_candidate_ids?: Array<string>;
  prompts?: Array<RegionPrompt>;
  corrections?: Array<Correction>;
  frame_token: string;
  frame_index: number;
};

export type SayToolArguments = {
  text: string;
};

export type SegmentationExport = {
  profile_id: string;
  idempotency_key: string;
  preview_id?: string | null;
  approval_token?: string | null;
  previews?: Array<ApprovedPreview>;
  recompute_statistics?: boolean;
  output_name: string;
};

export type SegmentationSpec = {
  dataset_id: string;
  fingerprint: string;
  episode_index: number;
  video_key: string;
  mode?: "replace_background" | "protect_foreground" | "object_selection";
  render_mode?: ("black" | "white" | "gray" | "image") | null;
  background_base64?: string | null;
  camera_mode?: "fixed" | "wrist";
  edge_margin_px?: number;
  manual_regions?: Array<ManualRegion>;
  source_preview_id?: string | null;
  selected_candidate_ids?: Array<string>;
  prompts?: Array<RegionPrompt>;
  corrections?: Array<Correction>;
};

export type SystemHealth = {
  ok: boolean;
  service: string;
  database: "ok" | "error";
  queue: "ok" | "error";
  schema_versions: Array<number>;
  version: SystemVersion;
  queues?: Array<QueueWorkers>;
  notice?: MaintenanceNotice | null;
};

export type SystemVersion = {
  release: string;
  commit: string;
};

export type TemplateSave = {
  profile_id: string;
  name: string;
  dataset_id: string;
  fingerprint?: string | null;
  metadata_revision?: string | null;
  cameras: Array<CameraTemplate>;
};

export type TrainCreate = {
  profile_id: string;
  idempotency_key: string;
  batch_ids?: Array<string>;
  include_group?: boolean;
  carry_over?: boolean;
  video_keys?: Array<string> | null;
  base_model_id?: string | null;
  name?: string | null;
  options?: TrainOptions;
};

export type TrainEvalSplitConfigInput = {
  method?: "flagged" | "random" | "explicit";
  eval_percent?: number;
  seed?: number;
  eval_episode_indices?: Array<number> | null;
};

export type TrainEvalSplitConfigOutput = Record<string, unknown>;

export type TrainOptions = {
  frames_per_video?: number;
  tail_seconds?: number;
  one_instance?: boolean;
  max_keep_share?: number;
  label_check?: boolean;
  epochs?: number;
  imgsz?: number;
  batch?: number;
  patience?: number;
  seed?: number;
};

export type TrashPurgeItem = {
  dataset_id: string;
  expected_fingerprint: string;
};

export type TrimConfig = {
  enabled?: boolean;
  recompute_statistics?: boolean;
  method?: "legacy_motion" | "stationary";
  state_epsilon?: number;
  threshold?: number;
  hold_time_s?: number;
  margin_s?: number;
  start_hold_time_s?: number | null;
  end_hold_time_s?: number | null;
  start_margin_s?: number | null;
  end_margin_s?: number | null;
  dimensions?: Array<string>;
  episode_overrides?: Record<string, TrimEpisodeOverride>;
};

export type TrimEpisodeOverride = {
  start_frame: number;
  end_frame: number;
};

export type TrimPreview = {
  episodes: Array<TrimPreviewEpisode>;
};

export type TrimPreviewEpisode = {
  episode_index: number;
  length?: number | null;
  start_frame?: number | null;
  end_frame?: number | null;
  method?: string | null;
  error?: string | null;
};

export type TrimPreviewRequest = {
  trim_config: TrimConfig;
  episode_indices: Array<number>;
};

export type ValidationError = {
  loc: Array<string | number>;
  msg: string;
  type: string;
  input?: unknown;
  ctx?: Record<string, unknown>;
};

export type ValidationRun = {
  progress?: Record<string, unknown> | null;
  started_at?: string | null;
  job_id: string;
  dataset_id: string;
  dataset_fingerprint: string;
  mode: "quick" | "full" | "export_gate";
  created_at: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
  result_json: string | null;
  result: Record<string, unknown> | null;
  result_detail?: "full" | "summary";
  error_code: string | null;
  error_message: string | null;
  finished_at: string | null;
  current_policy?: boolean | null;
};

export type WorkspaceImpact = {
  profile_id: string;
  dataset_id: string;
  episode_index: number;
  video_key: string;
  expected_revision: number;
  metadata_revision: string;
  objects: Array<ConfirmedObject>;
  preview_id?: string | null;
};

export type WorkspaceRebind = {
  profile_id: string;
  dataset_id: string;
  episode_index: number;
  video_key: string;
  expected_revision: number;
  apply?: boolean;
};

export type WorkspaceSave = {
  profile_id: string;
  dataset_id: string;
  episode_index: number;
  video_key: string;
  expected_revision: number;
  metadata_revision: string;
  objects: Array<ConfirmedObject>;
};
