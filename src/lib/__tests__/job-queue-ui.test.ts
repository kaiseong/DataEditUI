import { afterEach, describe, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JobProgress } from "../../components/workbench/job-progress";
import JobRow from "../../components/workbench/job-row";
import { MergeJobProgress } from "../../components/workbench/merge-job-progress";
import {
  groupJobs,
  markAcknowledged,
  mergeJobPages,
  needsAttention,
} from "../job-groups";
import {
  attemptText,
  batchCountsText,
  jobDescription,
  jobLabel,
  kindsMatchingLabel,
} from "../job-presentation";
import {
  attentionCount,
  attentionSince,
  endedJobIds,
  jobNotice,
  recentJobs,
  titleWithBadge,
  watchedJobIds,
} from "../job-notifications";
import {
  cancelSegmentationBatch,
  getSegmentationBatch,
  rerunStoppedSegmentationBatch,
  type SegmentationBatch,
  type SegmentationBatchItem,
} from "../segmentation-api";
import { batchIsBusy, mergeBatchSummary } from "../segmentation-draft";
import { queueLabel } from "../system-status";
import { pollDelay } from "../use-polling";
import type { Job, JobBatchSummary } from "../workbench-api";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: "job",
    kind: "datasets.validate",
    queue_name: "cpu",
    status: "succeeded",
    profile_id: "me",
    payload: {},
    result: null,
    error_code: null,
    error_message: null,
    idempotency_key: "key",
    rq_job_id: null,
    created_at: "2026-11-14T09:00:00+09:00",
    enqueued_at: null,
    started_at: null,
    finished_at: null,
    cancellation_requested: false,
    cancellation_requested_at: null,
    cancellation_guarded_at: null,
    ...overrides,
  };
}

const batchRow = (overrides: Partial<Job> = {}) =>
  job({
    id: "preview-9",
    kind: "segmentation.preview",
    queue_name: "gpu",
    status: "queued",
    dataset_name: "tray_sorting_v2",
    payload: { spec: { dataset_id: "data-1", episode_index: 9 } },
    batch_summary: {
      batch_id: "batch-1",
      total: 256,
      counts: { succeeded: 3, failed: 1, running: 1, queued: 251 },
      attention: 1,
    },
    ...overrides,
  });

describe("job descriptions", () => {
  test("checks and previews are named by their dataset", () => {
    expect(jobDescription(job({ dataset_name: "tray_sorting_v2" }))).toBe(
      "tray_sorting_v2",
    );
    // Rows the server could not name fall back to the stored folder.
    expect(
      jobDescription(job({ payload: { relative_path: "raw/team/pick_cup/" } })),
    ).toBe("pick_cup");
    expect(
      jobDescription(
        job({
          kind: "segmentation.preview",
          dataset_name: "tray_sorting",
          payload: {
            spec: { episode_index: 12, video_key: "observation.images.left" },
          },
        }),
      ),
    ).toBe("tray_sorting · Episode 12 · left");
    // Output names still win for jobs that make something new.
    expect(
      jobDescription(
        job({ dataset_name: "source", payload: { output_name: "merged" } }),
      ),
    ).toBe("merged");
  });

  test("a folded batch reads as one row with its counts", () => {
    const row = batchRow();
    expect(jobLabel(row)).toBe("분할 묶음");
    expect(batchCountsText(row.batch_summary!)).toBe(
      "완료 3 · 실패 1 · 실행 1 · 대기 251",
    );
    expect(jobDescription(row)).toBe(
      "tray_sorting_v2 · 완료 3 · 실패 1 · 실행 1 · 대기 251",
    );
  });

  test("retries say which attempt is running or next", () => {
    expect(attemptText(job({ status: "running", attempt: 1 }))).toBeNull();
    expect(attemptText(job({ status: "running", attempt: 2 }))).toBe(
      "2번째 시도",
    );
    expect(
      attemptText(
        job({ status: "queued", attempt: 1, error_code: "worker_lost" }),
      ),
    ).toContain("2번째 시도 대기");
    expect(attemptText(job({ status: "queued", attempt: 0 }))).toBeNull();
  });

  test("screen labels name the kinds a search also matches", () => {
    expect(kindsMatchingLabel("합치기")).toEqual(["datasets.merge"]);
    // Other words for a kind find its jobs too.
    expect(kindsMatchingLabel("병합")).toEqual(["datasets.merge"]);
    expect(kindsMatchingLabel("큐레이션")).toEqual(["curation.materialize"]);
    expect(kindsMatchingLabel("선별")).toEqual(["curation.materialize"]);
    expect(kindsMatchingLabel("학습 PC")).toEqual([
      "datasets.copy_pc_key",
      "datasets.copy_pc_password",
    ]);
    expect(kindsMatchingLabel(" 검증 ")).toEqual(["datasets.validate"]);
    expect(kindsMatchingLabel("내보내기")).toContain("datasets.export_nas");
    // "분할" names every segmentation step and the folded batch row.
    expect(kindsMatchingLabel("분할")).toEqual([
      "segmentation.sample",
      "segmentation.batch_prepare",
      "segmentation.export",
      "segmentation.batch_export",
      "segmentation.preview",
    ]);
    expect(kindsMatchingLabel("Segmentation")).toEqual([
      "segmentation.batch_prepare",
      "segmentation.export",
      "segmentation.batch_export",
    ]);
    expect(kindsMatchingLabel("tray_sorting_v2")).toEqual([]);
    expect(kindsMatchingLabel("  ")).toEqual([]);
  });

  test("queues have plain names", () => {
    expect(queueLabel("io-light")).toBe("빠른 파일 작업");
    expect(queueLabel("io-rerender")).toBe("다시 렌더링");
    expect(queueLabel("gpu-interactive")).toBe("GPU 샘플(우선)");
    expect(queueLabel("unknown")).toBe("unknown");
  });
});

describe("attention and acknowledgement", () => {
  test("acknowledged failures leave '확인 필요' for their day", () => {
    const failed = job({ id: "f", status: "failed" });
    const seen = job({
      id: "s",
      status: "failed",
      acknowledged_at: "2026-11-14T10:00:00Z",
    });
    expect(needsAttention(failed)).toBe(true);
    expect(needsAttention(seen)).toBe(false);
    const groups = groupJobs(
      [failed, seen],
      new Date("2026-11-14T18:00:00+09:00"),
    );
    expect(
      groups.map((group) => [group.key, group.jobs.map((j) => j.id)]),
    ).toEqual([
      ["attention", ["f"]],
      ["day:2026-11-14", ["s"]],
    ]);
  });

  test("a folded batch needs attention while a preview failure is unseen", () => {
    expect(needsAttention(batchRow({ status: "succeeded" }))).toBe(true);
    // Running batches stay in "진행 중" only.
    expect(needsAttention(batchRow())).toBe(false);
    expect(
      needsAttention(
        batchRow({
          status: "succeeded",
          batch_summary: { ...batchRow().batch_summary!, attention: 0 },
        }),
      ),
    ).toBe(false);
  });

  test("rows show timeouts plainly and offer '확인함' to the owner only", () => {
    const failed = job({
      status: "failed",
      error_code: "job_timeout",
      error_message: "The job exceeded its execution time limit",
    });
    const render = (value: Job, currentProfileId: string) =>
      renderToStaticMarkup(
        createElement(JobRow, {
          job: value,
          currentProfileId,
          expanded: true,
          onExpandedChange: () => {},
        }),
      );
    const owner = render(failed, "me");
    expect(owner).toContain("제한 시간 초과");
    expect(owner).toContain("확인함");
    expect(render(failed, "someone-else")).not.toContain(">확인함<");
    const seen = render(
      { ...failed, acknowledged_at: "2026-11-14T10:00:00Z" },
      "me",
    );
    expect(seen).toContain("제한 시간 초과 · 확인함");
    expect(seen).not.toContain("처리 중");
  });

  test("failed rows fold the raw error and offer copy and, to the owner, a re-run", () => {
    const failed = job({
      id: "job-1234567890",
      kind: "datasets.export_nas",
      status: "failed",
      error_code: "job_failed",
      error_message: "OSError: [Errno 28] No space left on device",
      payload: { dataset_id: "d1", output_name: "pick-export" },
    });
    const render = (value: Job, currentProfileId: string) =>
      renderToStaticMarkup(
        createElement(JobRow, {
          job: value,
          currentProfileId,
          expanded: true,
          onExpandedChange: () => {},
        }),
      );
    const owner = render(failed, "me");
    expect(owner).toContain("<summary>오류 원문 · 작업 ID</summary>");
    expect(owner).toContain("작업 ID: job-1234567890");
    expect(owner).toContain("OSError: [Errno 28] No space left on device");
    expect(owner).toContain("오류 내용 복사");
    expect(owner).toContain("같은 설정으로 다시 실행");
    const other = render(failed, "someone-else");
    expect(other).toContain("오류 내용 복사");
    expect(other).not.toContain("같은 설정으로 다시 실행");
    // A password is never stored, so its copy cannot be sent again.
    expect(
      render({ ...failed, kind: "datasets.copy_pc_password" }, "me"),
    ).not.toContain("같은 설정으로 다시 실행");
    const done = render(job({ status: "succeeded" }), "me");
    expect(done).not.toContain("오류 내용 복사");
    expect(done).not.toContain("같은 설정으로 다시 실행");
  });
});

describe("job pages", () => {
  test("'모두 확인함' clears the listed failures and every row of a listed batch", () => {
    const failed = job({ id: "f", status: "failed" });
    const other = job({ id: "o", status: "failed" });
    const batch = batchRow({ status: "failed" });
    const sameBatch = batchRow({ id: "preview-3", status: "failed" });
    const updated = markAcknowledged(
      [failed, other, sameBatch],
      [failed, batch],
      "2026-11-14T10:00:00Z",
    );
    expect(updated.map(needsAttention)).toEqual([false, true, false]);
    expect(updated[0].acknowledged_at).toBe("2026-11-14T10:00:00Z");
    expect(updated[2].batch_summary?.attention).toBe(0);
  });

  test("merged pages list a job and a batch once, newest first", () => {
    const newer = batchRow({ id: "preview-10" });
    const merged = mergeJobPages(
      [job({ id: "a" }), newer],
      [job({ id: "a" }), batchRow(), job({ id: "b" })],
    );
    expect(merged.map((item) => item.id)).toEqual(["a", "preview-10", "b"]);
  });
});

describe("job dock notices", () => {
  test("only my own non-preview running jobs are watched", () => {
    const ids = watchedJobIds(
      [
        job({ id: "mine", status: "running", kind: "datasets.merge" }),
        job({ id: "theirs", status: "running", profile_id: "other" }),
        job({ id: "sample", status: "running", kind: "segmentation.sample" }),
        batchRow({ id: "batch", profile_id: "me" }),
        job({ id: "done", status: "succeeded" }),
      ],
      "me",
    );
    expect([...ids]).toEqual(["mine"]);
    expect(watchedJobIds([job({ status: "running" })], undefined).size).toBe(0);
  });

  test("jobs that ended between two polls are told apart from earlier ones", () => {
    const before = endedJobIds([
      job({ id: "old-scan", kind: "datasets.scan" }),
      job({ id: "import", kind: "hf.import", status: "running" }),
    ]);
    // A reused revision imported in another browser, queued and finished
    // between two polls: never seen running, but new among the ended rows.
    const after = endedJobIds([
      job({ id: "quick-import", kind: "hf.import" }),
      job({ id: "sample", kind: "segmentation.sample" }),
      batchRow({ id: "batch", status: "succeeded" }),
      job({ id: "old-scan", kind: "datasets.scan" }),
      job({ id: "import", kind: "hf.import", status: "running" }),
    ]);
    expect([...before]).toEqual(["old-scan"]);
    expect([...after].filter((id) => !before.has(id))).toEqual([
      "quick-import",
    ]);
  });

  test("finishes and failures notify; cancellations do not", () => {
    expect(jobNotice(job({ status: "succeeded" }))?.tone).toBe("succeeded");
    expect(jobNotice(job({ status: "interrupted" }))?.tone).toBe("failed");
    expect(jobNotice(job({ status: "cancelled" }))).toBeNull();
  });

  test("recent jobs list mine first, latest finish first", () => {
    const at = (time: string) => `2026-11-14T${time}:00Z`;
    // A long merge of mine created first but finished last leads my list,
    // even when the team's newest page does not reach back to it.
    const mine = [
      job({ id: "m-new", finished_at: at("09:10") }),
      job({ id: "running", status: "running" }),
      job({ id: "m-long", created_at: at("07:00"), finished_at: at("09:30") }),
    ];
    const team = [
      job({ id: "t1", profile_id: "other", finished_at: at("09:00") }),
      job({ id: "m-new", finished_at: at("09:10") }),
      job({ id: "t2", profile_id: "other", finished_at: at("09:20") }),
    ];
    expect(recentJobs(mine, team, "me", 5).map((item) => item.id)).toEqual([
      "m-long",
      "m-new",
      "t2",
      "t1",
    ]);
    // No profile chosen: everyone's jobs are the team's.
    expect(recentJobs(mine, team, undefined, 1).map((item) => item.id)).toEqual(
      ["t2"],
    );
  });

  test("the rail counts unseen failures, a batch's only once it has ended", () => {
    const counted = batchRow({
      status: "failed",
      batch_summary: { ...batchRow().batch_summary!, attention: 4 },
    });
    expect(attentionCount([job({ status: "failed" }), counted])).toBe(5);
    // Still running: its failures cannot be marked yet, so they do not count.
    expect(attentionCount([batchRow({ status: "running" })])).toBe(0);
    expect(
      attentionCount([
        job({ status: "failed", acknowledged_at: "2026-11-14T00:00:00Z" }),
      ]),
    ).toBe(0);
    expect(attentionSince(Date.parse("2026-11-14T00:00:00Z"))).toBe(
      "2026-11-07T00:00:00.000Z",
    );
  });

  test("the tab title carries a badge while notices are open", () => {
    const done = { job: job(), tone: "succeeded" as const };
    const failed = { job: job(), tone: "failed" as const };
    expect(titleWithBadge("DatasetUI", [done])).toBe("(완료 1) DatasetUI");
    expect(titleWithBadge("(완료 1) DatasetUI", [done, failed])).toBe(
      "(실패 1) DatasetUI",
    );
    expect(titleWithBadge("(실패 1) DatasetUI", [])).toBe("DatasetUI");
  });
});

describe("job cards", () => {
  test("a folded batch card offers '묶음 중지' to its owner only", () => {
    const render = (currentProfileId: string) =>
      renderToStaticMarkup(
        createElement(JobProgress, { job: batchRow(), currentProfileId }),
      );
    const owner = render("me");
    expect(owner).toContain("분할 묶음");
    expect(owner).toContain("미리보기 256건");
    expect(owner).toContain("묶음 중지");
    expect(owner).toContain("/augment?dataset=data-1");
    // One card for the batch: no per-preview cancel or progress bar.
    expect(owner).not.toContain("대기 작업 취소");
    expect(owner).not.toContain('role="progressbar"');
    expect(render("other")).not.toContain("묶음 중지");
  });

  test("a batch row reads as the batch, not as its newest preview", () => {
    const render = (value: Job) =>
      renderToStaticMarkup(
        createElement(JobRow, {
          job: value,
          currentProfileId: "me",
          expanded: false,
          onExpandedChange: () => {},
        }),
      );
    // One preview runs, the rest wait: the server sends the batch as running.
    const running = render(batchRow({ status: "running" }));
    expect(running).toContain(">실행 중<");
    expect(running).toContain("animate-spin");
    const summary = (
      counts: JobBatchSummary["counts"],
      attention = 0,
    ): JobBatchSummary => ({ ...batchRow().batch_summary!, counts, attention });
    expect(
      render(
        batchRow({
          status: "failed",
          batch_summary: summary({ succeeded: 250, failed: 6 }),
        }),
      ),
    ).toContain(">실패 · 확인함<");
    expect(
      render(
        batchRow({
          status: "succeeded",
          batch_summary: summary({ succeeded: 10, cancelled: 246 }),
        }),
      ),
    ).toContain(">완료 · 일부 중지<");
    expect(
      render(
        batchRow({
          status: "cancelled",
          batch_summary: summary({ cancelled: 256 }),
        }),
      ),
    ).toContain(">중지됨<");
    expect(
      render(
        batchRow({
          status: "failed",
          batch_summary: summary({ succeeded: 1, failed: 1 }, 1),
        }),
      ),
    ).toContain(">실패<");
  });

  test("a row is one line: bar and time left while running, the reason when failed", () => {
    const render = (value: Job, expanded = false) =>
      renderToStaticMarkup(
        createElement(JobRow, {
          job: value,
          currentProfileId: "me",
          expanded,
          onExpandedChange: () => {},
        }),
      );
    const running = job({
      status: "running",
      kind: "datasets.merge",
      started_at: new Date(Date.now() - 120_000).toISOString(),
      progress: {
        stage: "merge",
        completed: 1,
        total: 2,
        unit: "items",
        elapsed_seconds: 120,
        overall: 0.5,
      },
    });
    const line = render(running);
    expect(line).toContain("<strong>50%</strong>");
    expect(line).toContain('style="width:50%"');
    expect(line).toContain("약 2분 남음");
    // the bar is a picture inside the row's button: the name reads the percent
    expect(line).not.toContain('role="progressbar"');
    // the progress card and its cancel button open with the row
    expect(line).not.toContain("실행 작업 취소");
    expect(render(running, true)).toContain("실행 작업 취소");
    const failed = render(
      job({
        status: "failed",
        error_code: "job_timeout",
        error_message: "The job exceeded its execution time limit",
      }),
    );
    expect(failed).toContain('class="job-row__reason"');
    expect(failed).not.toContain('class="job-row__detail"');
    expect(render(job({ status: "succeeded" }))).not.toContain("job-row__note");
  });

  test("a retried job shows its attempt", () => {
    const html = renderToStaticMarkup(
      createElement(JobProgress, {
        job: job({
          status: "running",
          attempt: 3,
          kind: "datasets.merge",
          started_at: "2026-11-14T00:00:00Z",
        }),
      }),
    );
    expect(html).toContain("3번째 시도");
  });

  test("a merge with a stage plan shows the whole-job percent and remaining time", () => {
    const html = renderToStaticMarkup(
      createElement(MergeJobProgress, {
        job: job({
          kind: "datasets.merge",
          status: "running",
          payload: { output_name: "merged" },
          progress: {
            stage: "merge_preflight",
            completed: 1,
            total: 4,
            unit: "items",
            elapsed_seconds: 60,
            overall: 0.25,
          },
        }),
        datasets: [],
      }),
    );
    expect(html).toContain("합치기 전 호환성 확인");
    expect(html).toContain("전체 진행률 <strong>25%</strong>");
    expect(html).toContain("남은 예상 약");
    expect(html).toContain("3분 0초");
    expect(html).toContain('aria-valuenow="25"');
  });
});

describe("segmentation batch polling", () => {
  const item = (
    overrides: Partial<SegmentationBatchItem> = {},
  ): SegmentationBatchItem => ({
    id: "item-1",
    episode_index: 1,
    video_key: "observation.images.top",
    preview_id: "preview-1",
    job_status: "succeeded",
    review_status: "pending",
    ...overrides,
  });
  const batch = (items: SegmentationBatchItem[]): SegmentationBatch => ({
    id: "batch-1",
    dataset_id: "data-1",
    fingerprint: "f",
    template_id: "t",
    items,
    ready_to_export: false,
  });

  test("polls fast only while previews wait, run or still get dispatched", () => {
    expect(batchIsBusy(batch([item(), item({ job_status: "queued" })]))).toBe(
      true,
    );
    expect(batchIsBusy(batch([item({ job_status: "pending" })]))).toBe(true);
    expect(
      batchIsBusy({
        ...batch([item({ job_status: "pending" })]),
        stopped_at: "2026-11-14T00:00:00Z",
      }),
    ).toBe(false);
    expect(batchIsBusy(batch([item(), item({ job_status: "failed" })]))).toBe(
      false,
    );
    expect(pollDelay(true, 2500, 30000)).toBe(2500);
    expect(pollDelay(false, 2500, 30000)).toBe(30000);
  });

  test("a summary poll keeps specs only for items bound to the same preview", () => {
    const spec = { video_key: "top" } as SegmentationBatchItem["spec"];
    const loaded = batch([
      item({ spec, job_status: "running" }),
      item({ id: "item-2", preview_id: "old", spec }),
    ]);
    const merged = mergeBatchSummary(
      loaded,
      batch([
        item({ result: { selection_required: true } as never }),
        item({ id: "item-2", preview_id: "new" }),
      ]),
    );
    expect(merged.items[0].spec).toBe(spec);
    expect(merged.items[0].job_status).toBe("succeeded");
    expect(merged.items[0].result?.selection_required).toBe(true);
    expect(merged.items[1].spec).toBeUndefined();
    // Another batch's answer never replaces the open one.
    expect(mergeBatchSummary(loaded, { ...loaded, id: "other" })).toBe(loaded);
  });

  test("summary detail and batch stop use their own endpoints", async () => {
    const fetchMock = mock(async () =>
      Response.json({ cancelled: 2, stopping: 1, batch: batch([]) }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await getSegmentationBatch("batch/1", "me", { detail: "summary" });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/segmentation/batches/batch%2F1?profile_id=me&detail=summary",
    );
    const stopped = await cancelSegmentationBatch("batch/1", "me");
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "/api/v1/segmentation/batches/batch%2F1/cancel",
    );
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).body).toBe(
      '{"profile_id":"me"}',
    );
    expect(stopped.cancelled).toBe(2);
  });

  test("stopped previews run again through their own endpoint", async () => {
    const fetchMock = mock(async () =>
      Response.json({ rerun: 3, batch: batch([]) }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const result = await rerunStoppedSegmentationBatch("batch/1", "me");
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/v1/segmentation/batches/batch%2F1/rerun-stopped",
    );
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"profile_id":"me"}');
    expect(result.rerun).toBe(3);
  });
});
