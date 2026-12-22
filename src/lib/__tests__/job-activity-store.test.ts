import { describe, expect, test } from "bun:test";
import {
  activeJobsSnapshot,
  publishActiveJobs,
  serverActiveJobsSnapshot,
  subscribeActiveJobs,
} from "../job-activity-store";
import type { Job } from "../workbench-api";

const job = (id: string) => ({ id, status: "running" }) as Job;

describe("job activity store", () => {
  test("readers see what the poll published, and hear of each change", () => {
    let heard = 0;
    const stop = subscribeActiveJobs(() => heard++);
    const first = [job("a")];
    publishActiveJobs(first);
    expect(activeJobsSnapshot()).toBe(first);
    expect(heard).toBe(1);
    // the same list again is no change (useSyncExternalStore needs a stable snapshot)
    publishActiveJobs(first);
    expect(heard).toBe(1);
    const second = [job("a"), job("b")];
    publishActiveJobs(second);
    expect(activeJobsSnapshot()).toBe(second);
    expect(heard).toBe(2);
    stop();
    publishActiveJobs([]);
    expect(heard).toBe(2);
  });

  test("the server render knows no jobs, always the same empty list", () => {
    expect(serverActiveJobsSnapshot()).toEqual([]);
    expect(serverActiveJobsSnapshot()).toBe(serverActiveJobsSnapshot());
  });
});
