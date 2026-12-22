import type { Job } from "./workbench-api";

/**
 * The team's active jobs as the rail's job poll last saw them (5 s), for the
 * page band's wait entry. The poll writes; readers use
 * `useSyncExternalStore(subscribeActiveJobs, activeJobsSnapshot,
 * serverActiveJobsSnapshot)`. Nothing here fetches.
 */
const NONE: readonly Job[] = [];
let jobs: readonly Job[] = NONE;
const listeners = new Set<() => void>();

export function publishActiveJobs(next: readonly Job[]): void {
  if (next === jobs) return;
  jobs = next;
  for (const listener of listeners) listener();
}

export function subscribeActiveJobs(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function activeJobsSnapshot(): readonly Job[] {
  return jobs;
}

/** Server render and hydration: no jobs known yet. */
export function serverActiveJobsSnapshot(): readonly Job[] {
  return NONE;
}
