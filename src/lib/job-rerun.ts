import { mergeFormHref } from "./merge-checks";
import {
  convertDatasetToV21,
  copyDatasetToPcWithKey,
  exportDatasetToNas,
  refreshLibrary,
  uploadDatasetToHuggingFace,
  validateDataset,
  type Job,
} from "./workbench-api";

/** Sends the request again as `profileId` under a new idempotency key. */
export type JobRerun = (
  profileId: string,
  idempotencyKey: string,
) => Promise<Job>;

const ENDED = new Set<Job["status"]>(["failed", "interrupted", "cancelled"]);

function text(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** Whether `profileId` may ask again for this job: one's own ended job. */
function ownEndedJob(job: Job, profileId?: string | null): boolean {
  return (
    Boolean(profileId) &&
    job.profile_id === profileId &&
    ENDED.has(job.status) &&
    !job.batch_summary
  );
}

/**
 * The same request again for an ended job. It goes through the
 * screen's own endpoint, so every check that request gets runs again on the
 * dataset as it is now. Null for jobs that keep no complete request (password
 * copies, Hugging Face imports and deletes, curation runs), segmentation jobs
 * (their batch has its own retry), merges (mergeRerunHref: the screen shows
 * the Task edits and Flags a new request would apply) and other people's
 * jobs.
 */
export function jobRerun(job: Job, profileId?: string | null): JobRerun | null {
  if (!ownEndedJob(job, profileId)) return null;
  const payload = job.payload ?? {};
  const datasetId = text(payload.dataset_id);
  const outputName = text(payload.output_name);
  switch (job.kind) {
    case "datasets.scan":
      return (profile, key) => refreshLibrary(profile, key);
    case "datasets.validate": {
      const mode = payload.mode;
      if (
        !datasetId ||
        (mode !== "quick" && mode !== "full" && mode !== "export_gate")
      )
        return null;
      return (profile, key) => validateDataset(datasetId, profile, mode, key);
    }
    case "datasets.convert_v21":
      if (!datasetId || !outputName) return null;
      return (profile, key) =>
        convertDatasetToV21(datasetId, profile, outputName, key);
    case "datasets.export_nas":
      if (!datasetId || !outputName) return null;
      return (profile, key) =>
        exportDatasetToNas(datasetId, profile, outputName, key);
    case "datasets.upload_hf": {
      const repoName = text(payload.repo_name);
      const visibility = payload.visibility;
      if (
        !datasetId ||
        !repoName ||
        (visibility !== "private" && visibility !== "public")
      )
        return null;
      return (profile, key) =>
        uploadDatasetToHuggingFace(
          datasetId,
          profile,
          repoName,
          visibility,
          key,
        );
    }
    case "datasets.copy_pc_key": {
      const host = text(payload.host);
      const username = text(payload.username);
      const destination = text(payload.destination);
      const port = payload.port;
      if (
        !datasetId ||
        !host ||
        !username ||
        !destination ||
        typeof port !== "number"
      )
        return null;
      return (profile, key) =>
        copyDatasetToPcWithKey(
          datasetId,
          profile,
          { host, port, username, destination },
          key,
        );
    }
    default:
      return null;
  }
}

/**
 * The merge screen filled in like an ended merge of one's own:
 * sources in their order, output name, robot type and the Flag choice. A
 * merge applies the Task edits and Flags of the moment it is requested, so
 * it is asked again only from the screen that shows them first.
 * Null when the job is no such merge or its request is incomplete.
 */
export function mergeRerunHref(
  job: Job,
  profileId?: string | null,
): string | null {
  if (job.kind !== "datasets.merge" || !ownEndedJob(job, profileId))
    return null;
  const payload = job.payload ?? {};
  const sources = Array.isArray(payload.sources) ? payload.sources : [];
  const ids = sources
    .map((source) =>
      source && typeof source === "object"
        ? text((source as Record<string, unknown>).id)
        : null,
    )
    .filter((id): id is string => id !== null);
  const outputName = text(payload.output_name);
  const robotType = text(payload.robot_type);
  if (ids.length < 2 || ids.length !== sources.length) return null;
  if (!outputName || !robotType) return null;
  const edits = payload.episode_edits as
    | { exclude_flagged?: unknown }
    | null
    | undefined;
  return mergeFormHref({
    sources: ids,
    outputName,
    robotType,
    excludeFlagged: edits?.exclude_flagged === true,
  });
}

/** Full ID, kind, status, code and message of a job, to paste in a report. */
export function jobErrorReport(job: Job): string {
  return [
    `작업 ID: ${job.id}`,
    `종류: ${job.kind}`,
    // The row cuts a long name; the report has it whole.
    ...(job.dataset_name ? [`데이터셋: ${job.dataset_name}`] : []),
    `상태: ${job.status}`,
    `오류 코드: ${job.error_code ?? "-"}`,
    `오류 원문: ${job.error_message ?? "-"}`,
    `요청 시각: ${job.created_at}`,
    ...(job.finished_at ? [`종료 시각: ${job.finished_at}`] : []),
  ].join("\n");
}
