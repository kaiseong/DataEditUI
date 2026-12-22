import { expect, test } from "bun:test";
import {
  datasetIdFromRoute,
  datasetOverviewPath,
  datasetWorkflowHref,
  jobRecordPath,
  validationRecordPath,
} from "../dataset-navigation";
import {
  datasetCheckState,
  exportGateSummary,
  hasDeferredStatistics,
  latestExportGate,
} from "../dataset-validation";
import type { ValidationRun } from "../workbench-api";

const dataset = { id: "data-a", fingerprint: "revision-a" };
const result: NonNullable<ValidationRun["result"]> = {
  mode: "full",
  passed: true,
  checked_episodes: 4,
  total_episodes: 4,
  checked_frames: 40,
  failures: 0,
  warnings: 0,
  issues: [],
};
const run: ValidationRun = {
  job_id: "check-a",
  dataset_id: dataset.id,
  dataset_fingerprint: dataset.fingerprint,
  mode: "full",
  created_at: "2026-10-13T00:00:00Z",
  status: "succeeded",
  result,
  error_code: null,
  error_message: null,
  finished_at: "2026-10-13T00:01:00Z",
};

test("dataset path wins over a conflicting query and survives workflow navigation", () => {
  const id = datasetIdFromRoute("/datasets/data-a/curate", "dataset=data-b");
  const destination = datasetWorkflowHref("/deliver?mode=nas", id);
  expect(destination).toBe("/deliver?mode=nas&dataset=data-a");
  expect(datasetIdFromRoute("/deliver", destination.split("?")[1])).toBe(
    "data-a",
  );
});

test("no selection or malformed path never chooses an unrelated dataset", () => {
  expect(datasetIdFromRoute("/deliver", "")).toBe("");
  expect(datasetIdFromRoute("/datasets/%/curate", "")).toBe("");
  expect(datasetWorkflowHref("/deliver?dataset=old", "")).toBe("/deliver");
});

test("result routes encode their exact dataset and validation job", () => {
  expect(datasetOverviewPath("a/b")).toBe("/datasets/a%2Fb");
  const url = new URL(validationRecordPath("a/b", "job&1"), "http://test");
  expect(url.searchParams.get("dataset")).toBe("a/b");
  expect(url.searchParams.get("job")).toBe("job&1");
});

test("a job card links to that job's record", () => {
  const url = new URL(jobRecordPath("0f3c&a b"), "http://test");
  expect(url.pathname).toBe("/jobs");
  expect(url.searchParams.get("q")).toBe("0f3c&a b");
});

test("a completed passing check only applies to its recorded dataset revision", () => {
  expect(datasetCheckState(dataset, run)).toBe("passed");
  expect(
    datasetCheckState({ ...dataset, fingerprint: "revision-b" }, run),
  ).toBe("stale");
  expect(datasetCheckState({ ...dataset, id: "data-b" }, run)).toBe(
    "unverified",
  );
});

test("missing evidence and operational success are not quality passes", () => {
  expect(datasetCheckState(dataset, undefined)).toBe("unverified");
  expect(datasetCheckState(dataset, { ...run, result: null })).toBe(
    "unverified",
  );
  expect(
    datasetCheckState(dataset, { ...run, result: { ...result, failures: 2 } }),
  ).toBe("failed");
  expect(
    datasetCheckState(dataset, { ...run, result: { ...result, warnings: 1 } }),
  ).toBe("warning");
});

test("active, cancelled and failed checks preserve their distinct outcomes", () => {
  for (const status of [
    "queued",
    "running",
    "cancelled",
    "interrupted",
    "failed",
  ] as const)
    expect(datasetCheckState(dataset, { ...run, status })).toBe(status);
});

test("training statistics detect declared deferral without inventing readiness", () => {
  expect(
    hasDeferredStatistics({ datasetui_statistics_status: "deferred" }),
  ).toBe(true);
  expect(
    hasDeferredStatistics({
      datasetui_statistics_status: { status: "deferred" },
    }),
  ).toBe(true);
  expect(
    hasDeferredStatistics({ datasetui_statistics_status: "computed" }),
  ).toBe(false);
  expect(hasDeferredStatistics(null)).toBe(false);
});

test("the export gate line speaks for the current revision", () => {
  const gate = (overrides: Partial<ValidationRun>): ValidationRun => ({
    ...run,
    mode: "export_gate",
    result: { ...result, mode: "export_gate" },
    ...overrides,
  });
  const quick = { ...run, job_id: "quick", mode: "quick" as const };
  const passed = gate({ job_id: "passed" });
  const newerRunning = gate({
    job_id: "running",
    status: "running",
    result: null,
  });
  const older = gate({ job_id: "older", dataset_fingerprint: "revision-0" });

  // A quick check last does not hide the export gate.
  expect(latestExportGate(dataset, [quick, passed])?.job_id).toBe("passed");
  // As a delivery does, the newest gate on this revision speaks, even while
  // it runs: a delivery does not reuse an older pass then.
  expect(latestExportGate(dataset, [newerRunning, passed])?.job_id).toBe(
    "running",
  );
  expect(exportGateSummary(dataset, [newerRunning, passed]).text).toBe(
    "검사 중",
  );
  const newerFailed = gate({
    job_id: "newer-failed",
    result: { ...result, mode: "export_gate", passed: false, failures: 1 },
  });
  expect(exportGateSummary(dataset, [newerFailed, passed]).state).toBe(
    "failed",
  );
  // An older revision's gate never hides one on this revision.
  expect(latestExportGate(dataset, [older, passed])?.job_id).toBe("passed");
  expect(exportGateSummary(dataset, [quick, passed]).state).toBe("passed");
  expect(exportGateSummary(dataset, [newerRunning]).text).toBe("검사 중");
  // A pass under an older validator policy is checked again on delivery.
  const oldPolicy = exportGateSummary(dataset, [
    gate({ job_id: "old-policy", current_policy: false }),
  ]);
  expect(oldPolicy.state).toBe("stale");
  expect(oldPolicy.text).toContain("전달할 때 다시 실행");
  // Without current_policy the pass stands.
  expect(
    exportGateSummary(dataset, [gate({ current_policy: undefined })]).state,
  ).toBe("passed");
  expect(
    exportGateSummary(dataset, [gate({ current_policy: true })]).state,
  ).toBe("passed");
  expect(exportGateSummary(dataset, [quick, older]).state).toBe("stale");
  expect(exportGateSummary(dataset, [quick]).text).toContain(
    "전달할 때 자동으로 실행",
  );
  expect(
    exportGateSummary(dataset, [
      gate({ result: { ...result, passed: false, failures: 3 } }),
    ]).text,
  ).toContain("고치기 전에는 전달되지 않습니다");
  // A broken check job says nothing about the data.
  expect(
    exportGateSummary(dataset, [gate({ status: "failed", result: null })]).text,
  ).toContain("다시 실행");
});
