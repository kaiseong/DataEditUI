import {
  isActiveJob,
  publicJobError,
  WorkbenchApiError,
  type Job,
} from "./workbench-api";

/** Deliveries and the preflight checks they wait for. */
export const DELIVERY_JOB_KINDS = [
  "datasets.delivery_preflight",
  "datasets.export_nas",
  "datasets.upload_hf",
  "datasets.copy_pc_key",
  "datasets.copy_pc_password",
] as const;
const DELIVERY_KINDS: ReadonlySet<string> = new Set(DELIVERY_JOB_KINDS);

/**
 * One dataset's deliveries and preflight checks: every queued or
 * running one, then the newest finished ones.
 */
export function deliveryJobs(
  jobs: readonly Job[],
  datasetId: string,
  finishedLimit = 5,
): { active: Job[]; finished: Job[] } {
  const own = jobs
    .filter(
      (job) =>
        DELIVERY_KINDS.has(job.kind) && job.payload.dataset_id === datasetId,
    )
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
  return {
    active: own.filter((job) => isActiveJob(job.status)),
    finished: own
      .filter((job) => !isActiveJob(job.status))
      .slice(0, finishedLimit),
  };
}

/**
 * What the screen says once a request is answered with its job. A retry of a
 * request whose answer was lost replays that job, which may have finished.
 */
export function deliveryAcceptedMessage(
  job: Pick<Job, "id" | "status" | "error_code" | "error_message">,
  accepted: string,
): string {
  const id = `작업 ${job.id.slice(0, 8)}`;
  if (isActiveJob(job.status))
    return `${accepted} 진행 상황은 아래 전달 기록에서 볼 수 있습니다 (${id}).`;
  if (job.status === "succeeded")
    return `같은 요청이 이미 접수되어 완료되었습니다 (${id}).`;
  const reason =
    job.status === "failed"
      ? publicJobError(job.error_code, job.error_message, job.status)
      : "취소되었거나 중단되었습니다.";
  return `같은 요청이 이미 접수되어 끝났습니다: ${reason} 다시 요청하면 새로 시작합니다 (${id}).`;
}

/** A refused delivery request; a duplicate names the delivery already queued. */
export function deliveryRequestError(error: unknown): string {
  if (!(error instanceof Error)) return "전달을 시작하지 못했습니다.";
  if (
    error instanceof WorkbenchApiError &&
    error.code === "delivery_in_progress" &&
    error.job
  ) {
    const owner = error.job.profile_name
      ? ` · 요청자 ${error.job.profile_name}`
      : "";
    return `${error.message} (작업 ${error.job.id.slice(0, 8)}${owner}) 아래 전달 기록에서 진행 상황을 확인하세요.`;
  }
  return error.message;
}

/**
 * The idempotency key of a delivery request: the same input reuses the key
 * of an earlier attempt that got no answer, so a retry replays that request
 * instead of queueing a second delivery. A new input gets a new key.
 */
export class RequestIntents {
  private readonly intents = new Map<
    string,
    { signature: string; key: string }
  >();

  constructor(
    private readonly newKey: () => string = () => crypto.randomUUID(),
  ) {}

  key(target: string, signature: string): string {
    const current = this.intents.get(target);
    if (current?.signature === signature) return current.key;
    const key = this.newKey();
    this.intents.set(target, { signature, key });
    return key;
  }

  /** The request was accepted: the next one is a new request. */
  accepted(target: string): void {
    this.intents.delete(target);
  }
}
