import { describe, expect, test } from "bun:test";
import { isActiveJob, isTerminalJob } from "../job-status";
import * as api from "../workbench-api";

describe("job status", () => {
  test("only an ended job is terminal", () => {
    for (const status of ["succeeded", "failed", "cancelled", "interrupted"])
      expect(isTerminalJob(status)).toBe(true);
    // A batch item not queued yet, or a status this page does not know,
    // keeps a wait going rather than ending it.
    for (const status of ["queued", "running", "pending", "deferred", ""])
      expect(isTerminalJob(status)).toBe(false);
  });

  test("active means queued or running", () => {
    expect(isActiveJob("queued")).toBe(true);
    expect(isActiveJob("running")).toBe(true);
    expect(isActiveJob("succeeded")).toBe(false);
    expect(isActiveJob("interrupted")).toBe(false);
  });

  test("the API module hands out the same checks", () => {
    expect(api.isActiveJob).toBe(isActiveJob);
    expect(api.isTerminalJob).toBe(isTerminalJob);
  });
});
