/**
 * The hand-kept client types name the same fields as the backend models.
 *
 * `api-schema.ts` is generated from the backend's OpenAPI schema
 * (backend/tests/api_types.py; a backend test fails when it is stale). Each
 * line of `ApiContract` is checked by the compiler (`bun run type-check`):
 * when a model gains or loses a field and the client type does not follow,
 * the line fails and names the fields. Only the field names are compared;
 * the client types stay the stricter description of each value.
 *
 * A client type that is named like a model must be listed here. Fields the
 * client keeps on purpose go in the third argument, with the reason beside it.
 */
import type * as Schema from "./api-schema";
import type * as Segmentation from "./segmentation-api";
import type * as Workbench from "./workbench-api";

/** `true` when both types name the same fields, otherwise the fields one side lacks. */
type Same<Client, Model, ClientOnly extends PropertyKey = never> = [
  Exclude<keyof Model, keyof Client>,
] extends [never]
  ? [Exclude<keyof Client, keyof Model | ClientOnly>] extends [never]
    ? true
    : { onlyInClient: Exclude<keyof Client, keyof Model | ClientOnly> }
  : { missingInClient: Exclude<keyof Model, keyof Client> };

type AllTrue<Checks extends Record<string, true>> = Checks;

export type ApiContract = AllTrue<{
  CurationRecipe: Same<Workbench.CurationRecipe, Schema.CurationRecipe>;
  CurationRecipeSnapshot: Same<
    Workbench.CurationRecipeSnapshot,
    Schema.CurationRecipeSnapshot
  >;
  DatasetCounts: Same<Workbench.DatasetCounts, Schema.DatasetCounts>;
  DatasetFileCheck: Same<Workbench.DatasetFileCheck, Schema.DatasetFileCheck>;
  DatasetFileProblem: Same<
    Workbench.DatasetFileProblem,
    Schema.DatasetFileProblem
  >;
  DatasetTrashEntry: Same<
    Workbench.DatasetTrashEntry,
    Schema.DatasetTrashEntry
  >;
  DatasetUsage: Same<Workbench.DatasetUsage, Schema.DatasetUsage>;
  DatasetWorkCounts: Same<
    Workbench.DatasetWorkCounts,
    Schema.DatasetWorkCounts
  >;
  DerivedDataset: Same<Workbench.DerivedDataset, Schema.DerivedDataset>;
  EpisodeAnnotations: Same<
    Workbench.EpisodeAnnotations,
    Schema.EpisodeAnnotations
  >;
  EpisodeFlagChange: Same<
    Workbench.EpisodeFlagChange,
    Schema.EpisodeFlagChange
  >;
  EpisodeFlags: Same<Workbench.EpisodeFlags, Schema.EpisodeFlags>;
  HuggingFaceDataset: Same<
    Workbench.HuggingFaceDataset,
    Schema.HuggingFaceDataset
  >;
  HuggingFaceRevision: Same<
    Workbench.HuggingFaceRevision,
    Schema.HuggingFaceRevision
  >;
  Job: Same<Workbench.Job, Schema.Job>;
  JobEvent: Same<Workbench.JobEvent, Schema.JobEvent>;
  MaintenanceNotice: Same<
    Workbench.MaintenanceNotice,
    Schema.MaintenanceNotice
  >;
  MergePreview: Same<Workbench.MergePreview, Schema.MergePreview>;
  MergeSourceEdits: Same<Workbench.MergeSourceEdits, Schema.MergeSourceEdits>;
  Profile: Same<Workbench.Profile, Schema.Profile>;
  QueueWorkers: Same<Workbench.QueueWorkers, Schema.QueueWorkers>;
  RelativeActionConfig: Same<
    Workbench.RelativeActionConfig,
    Schema.RelativeActionConfig
  >;
  RelativeScratch: Same<Workbench.RelativeScratch, Schema.RelativeScratch>;
  RobotBodyRef: Same<Segmentation.RobotBodyRef, Schema.RobotBodyRef>;
  // frame_token: the client builds a sample request (SampleSpec) from the same object.
  SegmentationSpec: Same<
    Segmentation.SegmentationSpec,
    Schema.SegmentationSpec,
    "frame_token"
  >;
  SystemHealth: Same<Workbench.SystemHealth, Schema.SystemHealth>;
  TrimConfig: Same<Workbench.TrimConfig, Schema.TrimConfig>;
  TrimPreviewEpisode: Same<
    Workbench.TrimPreviewEpisode,
    Schema.TrimPreviewEpisode
  >;
  ValidationRun: Same<Workbench.ValidationRun, Schema.ValidationRun>;
}>;
