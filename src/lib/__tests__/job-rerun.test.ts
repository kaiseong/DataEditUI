import { afterEach, describe, expect, mock, test } from "bun:test";
import { jobErrorReport, jobRerun, mergeRerunHref } from "../job-rerun";
import { mergeFormFields } from "../merge-checks";
import type { Job } from "../workbench-api";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function job(overrides: Partial<Job>): Job {
  return {
    id: "1234567890abcdef",
    kind: "datasets.export_nas",
    queue_name: "cpu",
    status: "failed",
    profile_id: "me",
    payload: {},
    result: null,
    error_code: "job_failed",
    error_message: "OSError: disk full",
    idempotency_key: "old-key",
    rq_job_id: null,
    created_at: "2026-11-15T09:00:00+09:00",
    enqueued_at: null,
    started_at: null,
    finished_at: "2026-11-15T09:05:00+09:00",
    ...overrides,
  } as Job;
}

/** Sends the job's re-run and returns the path and JSON body it posted. */
async function sent(value: Job) {
  const fetchMock = mock(async () =>
    Response.json({ id: "new-job", status: "queued" }, { status: 202 }),
  );
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  const rerun = jobRerun(value, "me");
  expect(rerun).not.toBeNull();
  await rerun!("me", "new-key");
  const [path, init] = fetchMock.mock.calls[0] as unknown as [
    string,
    RequestInit,
  ];
  return { path, body: JSON.parse(String(init.body)) };
}

describe("same request again", () => {
  test("each kind goes through its own endpoint with a new key", async () => {
    const dataset = {
      dataset_id: "d1",
      fingerprint: "fp",
      storage_area: "raw",
    };
    expect(
      await sent(job({ payload: { ...dataset, output_name: "pick-export" } })),
    ).toEqual({
      path: "/api/v1/datasets/d1/deliveries/nas",
      body: {
        profile_id: "me",
        output_name: "pick-export",
        idempotency_key: "new-key",
      },
    });
    expect(
      (
        await sent(
          job({
            kind: "datasets.validate",
            payload: { ...dataset, mode: "export_gate" },
          }),
        )
      ).body,
    ).toEqual({
      profile_id: "me",
      mode: "export_gate",
      idempotency_key: "new-key",
    });
    expect(
      (
        await sent(
          job({
            kind: "datasets.upload_hf",
            payload: { ...dataset, repo_name: "pick_", visibility: "private" },
          }),
        )
      ).path,
    ).toBe("/api/v1/datasets/d1/deliveries/huggingface");
    expect(
      (
        await sent(
          job({
            kind: "datasets.copy_pc_key",
            payload: {
              ...dataset,
              host: "192.168.0.51",
              port: 22,
              username: "robot",
              destination: "~/datasets/pick",
            },
          }),
        )
      ).body,
    ).toEqual({
      profile_id: "me",
      host: "192.168.0.51",
      port: 22,
      username: "robot",
      destination: "~/datasets/pick",
      idempotency_key: "new-key",
    });
    expect(
      (await sent(job({ kind: "datasets.scan", status: "cancelled" }))).body,
    ).toMatchObject({ kind: "datasets.scan", profile_id: "me" });
  });

  test("a merge is never sent again from the row: its screen opens filled in", () => {
    const merge = job({
      kind: "datasets.merge",
      status: "interrupted",
      payload: {
        sources: [
          { id: "b", fingerprint: "fb" },
          { id: "a", fingerprint: "fa" },
        ],
        output_name: "ba",
        robot_type: "rby1",
        episode_edits: { exclude_flagged: true, sources: [] },
      },
    });
    // Task edits and Flags bind when the request is made: the screen shows
    // them before anything is sent.
    expect(jobRerun(merge, "me")).toBeNull();
    const href = mergeRerunHref(merge, "me");
    expect(href).toBe(
      "/merge?source=b&source=a&output_name=ba&robot_type=rby1&exclude_flagged=1",
    );
    expect(mergeFormFields(new URL(href!, "http://x").searchParams)).toEqual({
      sources: ["b", "a"],
      outputName: "ba",
      robotType: "rby1",
      excludeFlagged: true,
    });
    // Flags kept in (the default, and rows without the field) leave it off.
    const kept = mergeRerunHref(
      { ...merge, payload: { ...merge.payload, episode_edits: null } },
      "me",
    );
    expect(kept).not.toContain("exclude_flagged");
    expect(
      mergeFormFields(new URL(kept!, "http://x").searchParams)?.excludeFlagged,
    ).toBe(false);
    // Only one's own ended merges with a complete request.
    expect(mergeRerunHref(merge, "someone-else")).toBeNull();
    expect(mergeRerunHref({ ...merge, status: "succeeded" }, "me")).toBeNull();
    expect(
      mergeRerunHref({ ...merge, kind: "datasets.export_nas" }, "me"),
    ).toBeNull();
  });

  test("offered only for one's own ended jobs with a complete request", () => {
    const nas = job({ payload: { dataset_id: "d1", output_name: "x" } });
    expect(jobRerun(nas, "someone-else")).toBeNull();
    expect(jobRerun(nas, null)).toBeNull();
    expect(jobRerun({ ...nas, status: "succeeded" }, "me")).toBeNull();
    expect(jobRerun({ ...nas, status: "running" }, "me")).toBeNull();
    // The password is never stored, so a password copy cannot be sent again.
    expect(
      jobRerun({ ...nas, kind: "datasets.copy_pc_password" }, "me"),
    ).toBeNull();
    expect(jobRerun({ ...nas, kind: "hf.import" }, "me")).toBeNull();
    expect(jobRerun({ ...nas, kind: "segmentation.preview" }, "me")).toBeNull();
    expect(
      jobRerun(
        {
          ...nas,
          batch_summary: { counts: {}, attention: 0 },
        } as unknown as Job,
        "me",
      ),
    ).toBeNull();
    // A row missing a field is not guessed.
    expect(
      jobRerun({ ...nas, payload: { dataset_id: "d1" } }, "me"),
    ).toBeNull();
    expect(
      mergeRerunHref(
        {
          ...nas,
          kind: "datasets.merge",
          payload: {
            sources: [{ id: "a" }, { fingerprint: "fb" }],
            output_name: "ab",
            robot_type: "rby1",
          },
        },
        "me",
      ),
    ).toBeNull();
  });

  test("the copied report has the full id, code and server text", () => {
    expect(jobErrorReport(job({}))).toBe(
      [
        "작업 ID: 1234567890abcdef",
        "종류: datasets.export_nas",
        "상태: failed",
        "오류 코드: job_failed",
        "오류 원문: OSError: disk full",
        "요청 시각: 2026-11-15T09:00:00+09:00",
        "종료 시각: 2026-11-15T09:05:00+09:00",
      ].join("\n"),
    );
    expect(
      jobErrorReport(
        job({ error_code: null, error_message: null, finished_at: null }),
      ),
    ).not.toContain("종료 시각");
    // The full dataset name, which the row cuts.
    const name = `tray_sorting_${"long_".repeat(9)}name`;
    expect(jobErrorReport(job({ dataset_name: name })).split("\n")[2]).toBe(
      `데이터셋: ${name}`,
    );
  });
});
