import { describe, expect, test } from "bun:test";
import type { Job } from "../workbench-api";
import {
  countJobs,
  filterJobs,
  groupJobs,
  needsAttention,
  newestPageApart,
} from "../job-groups";

function job(
  id: string,
  status: Job["status"],
  created_at: string,
  kind = "segmentation.preview",
  payload: Record<string, unknown> = { dataset_name: "Tray_sorting" },
): Job {
  return {
    id,
    kind,
    queue_name: "gpu",
    status,
    profile_id: "p1",
    payload,
    result: null,
    error_code: null,
    error_message: null,
    idempotency_key: id,
    rq_job_id: null,
    created_at,
    enqueued_at: null,
    started_at: null,
    finished_at: null,
    cancellation_requested: false,
    cancellation_requested_at: null,
    cancellation_guarded_at: null,
  };
}

const NOW = new Date("2026-11-09T18:00:00+09:00");
const JOBS = [
  job("a", "running", "2026-11-09T17:50:00+09:00"),
  job("b", "succeeded", "2026-11-09T16:13:00+09:00"),
  job("c", "failed", "2026-10-20T23:00:00+09:00", "datasets.merge", {
    output_name: "tray_sorting_0301",
  }),
  job("d", "succeeded", "2026-11-08T09:00:00+09:00"),
  job("e", "cancelled", "2026-11-02T09:00:00+09:00"),
  job("f", "queued", "2026-11-09T17:55:00+09:00"),
];

describe("groupJobs", () => {
  test("active first, attention second, then days newest first with today open", () => {
    const groups = groupJobs(JOBS, NOW);
    expect(groups.map((group) => group.label)).toEqual([
      "진행 중",
      "확인 필요",
      "오늘",
      "어제",
      "11월 2일",
    ]);
    expect(groups[0].jobs.map((item) => item.id)).toEqual(["a", "f"]);
    expect(groups[1].jobs.map((item) => item.id)).toEqual(["c"]);
    expect(groups[2]).toMatchObject({ collapsed: false, tone: "day" });
    expect(groups[3].collapsed).toBe(true);
    expect(groups[4].jobs.map((item) => item.id)).toEqual(["e"]);
  });
  test("empty input yields no groups", () => {
    expect(groupJobs([], NOW)).toEqual([]);
  });
  test("older years carry the year", () => {
    const [group] = groupJobs(
      [job("x", "succeeded", "2025-12-31T10:00:00+09:00")],
      NOW,
    );
    expect(group.label).toBe("2025년 12월 31일");
  });
});

describe("filters", () => {
  test("counts match the filter semantics", () => {
    expect(countJobs(JOBS)).toEqual({
      all: 6,
      active: 2,
      attention: 1,
      done: 3,
    });
    expect(needsAttention({ status: "interrupted" })).toBe(true);
    expect(needsAttention({ status: "cancelled" })).toBe(false);
  });
  test("status filter and text search combine", () => {
    expect(filterJobs(JOBS, "attention", "").map((item) => item.id)).toEqual([
      "c",
    ]);
    expect(filterJobs(JOBS, "all", "0301").map((item) => item.id)).toEqual([
      "c",
    ]);
    expect(filterJobs(JOBS, "done", "TRAY_Sorting").length).toBe(3);
    expect(filterJobs(JOBS, "active", "merge")).toEqual([]);
  });
});

describe("newestPageApart", () => {
  const page = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) =>
      job(`j${from + index}`, "succeeded", "2026-11-09T10:00:00+09:00"),
    );

  test("a full new page that shares no job with the old one is apart", () => {
    // The tab was hidden while more than a page of jobs came.
    expect(newestPageApart(page(0, 3), page(10, 3), 3)).toBe(true);
    // Nothing was listed before: older jobs may lie past the new page.
    expect(newestPageApart([], page(10, 3), 3)).toBe(true);
  });

  test("pages that share a job, or a new page that is not full, meet", () => {
    expect(newestPageApart(page(0, 3), page(2, 3), 3)).toBe(false);
    // Fewer than a page: the server listed every job there is.
    expect(newestPageApart(page(0, 3), page(10, 2), 3)).toBe(false);
  });
});
