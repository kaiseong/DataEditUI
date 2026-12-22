import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CurationRunSummary } from "@/components/workbench/curation/run-summary";
import type {
  CurationRecipe,
  DatasetSummary,
  EpisodeFlags,
} from "../workbench-api";

const dataset: DatasetSummary = {
  id: "source",
  fingerprint: "revision",
  name: "source",
  storage_area: "raw",
  relative_path: "source",
  codebase_version: "v3.0",
  readiness: "ready",
  robot_type: "rby1",
  total_episodes: 3,
  total_frames: 30,
  total_tasks: 1,
  fps: 10,
  scan_error: null,
  first_seen_at: "",
  last_seen_at: "",
  available: true,
};

const recipe: CurationRecipe = {
  id: "recipe",
  dataset_id: "source",
  dataset_fingerprint: "revision",
  profile_id: "owner",
  name: "split",
  selection_mode: "flagged",
  operation: "train_eval_split",
  trim_config: {
    enabled: false,
    method: "stationary",
    state_epsilon: 0.0005,
    threshold: 0.02,
    hold_time_s: 0.5,
    margin_s: 1,
    dimensions: [],
    episode_overrides: {},
  },
  include_annotations: false,
  relative_action: { enabled: false, dimensions: [], chunk_size: 50 },
  split_config: {
    method: "explicit",
    eval_percent: 20,
    seed: 0,
    eval_episode_indices: [1],
  },
  created_at: "",
  updated_at: "",
  archived_at: null,
};
const flags: EpisodeFlags = {
  dataset_id: "source",
  dataset_fingerprint: "revision",
  profile_id: "owner",
  revision: 1,
  episode_indices: [],
  updated_at: null,
};

test("saved explicit recipe reports invalid selection when the review scope is cleared", () => {
  const html = renderToStaticMarkup(
    createElement(CurationRunSummary, {
      recipe,
      flags,
      dataset,
      outputName: "split-output",
      pastRuns: [],
    }),
  );
  expect(html).toContain('role="alert"');
});

test("saved explicit recipe has no selection alert while Eval remains in its selected scope", () => {
  const html = renderToStaticMarkup(
    createElement(CurationRunSummary, {
      recipe,
      flags: { ...flags, episode_indices: [1, 2] },
      dataset,
      outputName: "split-output",
      pastRuns: [],
    }),
  );
  expect(html).not.toContain('role="alert"');
});

test("the run summary shows the estimated output size before the run", () => {
  const html = renderToStaticMarkup(
    createElement(CurationRunSummary, {
      recipe: { ...recipe, operation: "subset", selection_mode: "all" },
      flags,
      dataset: { ...dataset, total_bytes: 3 * 1024 * 1024 },
      outputName: "subset-output",
      pastRuns: [],
    }),
  );
  expect(html).toContain("<dt>용량</dt>");
  // The value stays on the page; what it rests on is the hint's text.
  expect(html).toContain("<dd>약 3.0 MiB ");
  expect(html).toMatch(
    /role="tooltip"[^>]*>원본 3\.0 MiB × 선택 3\/3 에피소드 비율로 추정/,
  );
  // v3 video files are copied whole, so the bound is the source size.
  expect(html).toContain("출력마다 최대 3.0 MiB");
  const unknown = renderToStaticMarkup(
    createElement(CurationRunSummary, {
      recipe: { ...recipe, operation: "subset", selection_mode: "all" },
      flags,
      dataset,
      outputName: "subset-output",
      pastRuns: [],
    }),
  );
  expect(unknown).toContain("원본 용량 기록 없음");
});

test("the run summary estimates the time from an earlier run of the dataset", () => {
  const render = (
    pastRuns: Parameters<typeof CurationRunSummary>[0]["pastRuns"],
  ) =>
    renderToStaticMarkup(
      createElement(CurationRunSummary, {
        recipe: { ...recipe, operation: "subset", selection_mode: "all" },
        flags,
        dataset,
        outputName: "subset-output",
        pastRuns,
      }),
    );
  // 3 episodes selected; the earlier run took 6 minutes for 3 episodes.
  const html = render([{ seconds: 360, episodes: 3 }]);
  expect(html).toContain("<dt>시간</dt>");
  expect(html).toContain("약 6분");
  expect(render([])).toContain("완료된 실행 기록이 없어 추정하지 않음");
  expect(render("failed")).toContain("지난 실행 기록을 읽지 못해");
  expect(render(null)).toContain("지난 실행 기록 확인 중");
});

test("explicit Eval numbers are shown as ranges, as they are typed", () => {
  const html = renderToStaticMarkup(
    createElement(CurationRunSummary, {
      recipe: {
        ...recipe,
        selection_mode: "all",
        split_config: {
          ...recipe.split_config,
          eval_episode_indices: [
            ...Array.from({ length: 200 }, (_, i) => 100 + i),
            400,
            402,
          ],
        },
      },
      flags,
      dataset: { ...dataset, total_episodes: 2000 },
      outputName: "split-output",
      pastRuns: [],
    }),
  );
  expect(html).toContain("Eval 번호: 100-299, 400, 402");
  expect(html).not.toContain("100, 101");
});
