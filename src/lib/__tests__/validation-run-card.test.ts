import { afterEach, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ValidationRunCard } from "../../components/workbench/validation-run-card";
import { deleteDatasetValidation, type ValidationRun } from "../workbench-api";

const run: ValidationRun = {
  job_id: "job",
  dataset_id: "dataset",
  dataset_fingerprint: "fp",
  mode: "quick",
  created_at: "2026-09-16T00:00:00Z",
  status: "succeeded",
  error_code: null,
  error_message: null,
  finished_at: null,
  result: {
    mode: "quick",
    passed: false,
    failures: 1,
    warnings: 0,
    checked_episodes: 2,
    total_episodes: 2,
    checked_frames: 10,
    validator_policy: "datasetui-semantic-v2",
    issues: [
      {
        severity: "FAIL",
        code: "feature_dtype_mismatch",
        message: "float32 / float64",
        episode_index: 0,
      },
    ],
  },
};
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("completed record has independently collapsed result and problem disclosures", () => {
  const html = renderToStaticMarkup(
    createElement(ValidationRunCard, {
      run,
      stale: false,
      onDelete: async () => {},
    }),
  );
  // Result, problems, and one fold per problem kind.
  expect(html.match(/<details/g)?.length).toBe(3);
  expect(html).not.toContain(" open=");
  expect(html).toContain("검사 결과");
  expect(html).toContain("문제 상세");
  expect(html).toContain("float32 / float64");
  expect(html).toContain("기록 삭제");
  expect(html).not.toContain("삭제 확인");
});
test("problems are folded by kind in Korean with episode links", () => {
  const html = renderToStaticMarkup(
    createElement(ValidationRunCard, {
      run: {
        ...run,
        result: {
          ...run.result!,
          failures: 2,
          issues: [
            ...run.result!.issues,
            {
              severity: "FAIL",
              code: "feature_dtype_mismatch",
              message: "float32 / float64",
              episode_index: 3,
            },
          ],
        },
      },
      stale: false,
      onDelete: async () => {},
    }),
  );
  expect(html).toContain("저장 타입(dtype)이 선언과 다름 · 2건 · 에피소드 2개");
  expect(html).toContain('href="/~nas/dataset/episode_0"');
  expect(html).toContain('href="/~nas/dataset/episode_3"');
  // The same message twice shows once.
  expect(html.match(/float32 \/ float64/g)?.length).toBe(1);
});
test("active record preserves visible progress and disables deletion", () => {
  const html = renderToStaticMarkup(
    createElement(ValidationRunCard, {
      run: { ...run, status: "running", result: null },
      stale: false,
      onDelete: async () => {},
    }),
  );
  expect(html).toContain('role="progressbar"');
  expect(html).toContain('disabled=""');
  expect(html).not.toContain("<details");
});
test("validation deletion sends encoded IDs and accepts empty 204", async () => {
  const fetchMock = mock(async () => new Response(null, { status: 204 }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  await expect(
    deleteDatasetValidation("data/set", "job/id"),
  ).resolves.toBeUndefined();
  expect(fetchMock.mock.calls[0]?.[0]).toBe(
    "/api/v1/datasets/data%2Fset/validations/job%2Fid",
  );
  expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("DELETE");
});
test("validation deletion surfaces server rejection", async () => {
  globalThis.fetch = mock(async () =>
    Response.json(
      { detail: "진행 중인 검사는 삭제할 수 없습니다." },
      { status: 409 },
    ),
  ) as unknown as typeof fetch;
  await expect(deleteDatasetValidation("dataset", "job")).rejects.toThrow(
    "진행 중인 검사는 삭제할 수 없습니다.",
  );
});

test("a check of another revision says so on its folded line", () => {
  const passed = {
    ...run,
    dataset_fingerprint: "old",
    result: { ...run.result!, passed: true, failures: 0, issues: [] },
  };
  const older = renderToStaticMarkup(
    createElement(ValidationRunCard, {
      run: passed,
      stale: false,
      currentFingerprint: "fp",
      onDelete: async () => {},
    }),
  );
  expect(older).toContain("이전 리비전 기준 · 검사 결과 · 실패 0 · 경고 0");
  expect(older).toContain("지금 데이터의 결과가 아닙니다");
  const current = renderToStaticMarkup(
    createElement(ValidationRunCard, {
      run: { ...passed, dataset_fingerprint: "fp" },
      stale: false,
      currentFingerprint: "fp",
      onDelete: async () => {},
    }),
  );
  expect(current).toContain("<summary>검사 결과 · 실패 0 · 경고 0</summary>");
  expect(current).not.toContain("이전 리비전");
  // Without a known revision nothing is claimed.
  const unknown = renderToStaticMarkup(
    createElement(ValidationRunCard, {
      run: passed,
      stale: false,
      onDelete: async () => {},
    }),
  );
  expect(unknown).not.toContain("이전 리비전");
});

test("a check job that broke reads as failed when folded", () => {
  const html = renderToStaticMarkup(
    createElement(ValidationRunCard, {
      run: {
        ...run,
        mode: "export_gate",
        status: "failed",
        result: null,
        error_code: "validation_timeout",
        error_message: "Export gate exceeded 24 h",
      },
      stale: false,
      currentFingerprint: "fp",
      onDelete: async () => {},
    }),
  );
  expect(html).toContain(
    "<summary>검사 결과 · 검사 작업 실패 · 결과 없음</summary>",
  );
  expect(html).not.toContain("결과 확인");
});
