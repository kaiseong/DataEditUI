import type { JobStatus } from "./workbench-api";

/** Queued or running: the job can still change. */
export function isActiveJob(status: JobStatus): boolean {
  return status === "queued" || status === "running";
}

const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
]);

/**
 * Ended one way or another: succeeded, failed, cancelled or interrupted. A
 * batch item not queued yet ("pending") or a status this page does not know
 * is neither active nor ended, so a wait goes on rather than stopping early.
 */
export function isTerminalJob(status: string): boolean {
  return TERMINAL_STATUSES.has(status);
}
