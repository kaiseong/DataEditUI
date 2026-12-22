import { expect, test } from "bun:test";
import {
  CREATABLE_CURATION_OPERATIONS,
  curationOperationLabel,
  effectiveCurationSelectionMode,
  supportsStationaryTrim,
  trimMethodLabel,
  curationSelectionCount,
  parseExplicitEval,
  formatEpisodeList,
  curationOutputSize,
  curationRunPaces,
  curationTimeEstimate,
  MAX_EXPLICIT_EVAL_EPISODES,
  validateExplicitEval,
  curationOutputName,
  curationSelectedEpisodes,
  evenlySpacedEpisodes,
  relativeScratchBytes,
  radiansWithDegrees,
  trimPreviewRow,
  runRefusalOffersReload,
} from "../curation-presentation";

test("new recipes use selection mode instead of duplicate delete-flagged operation", () => {
  expect(CREATABLE_CURATION_OPERATIONS.map((item) => item.value)).toEqual([
    "subset",
    "train_eval_split",
  ]);
  expect(
    CREATABLE_CURATION_OPERATIONS.some(
      (item) => item.value === ("delete_flagged" as string),
    ),
  ).toBe(false);
});

test("explicit Eval parsing keeps typed order and repeats for visible rejection", () => {
  expect(parseExplicitEval("1, 3\n4")).toEqual({
    indices: [1, 3, 4],
    error: null,
  });
  expect(parseExplicitEval("1 1")).toEqual({ indices: [1, 1], error: null });
  expect(parseExplicitEval("")).toEqual({ indices: [], error: null });
  expect(
    validateExplicitEval(parseExplicitEval("1 1").indices, 5, "all", []),
  ).toBe("Eval 번호가 중복되었습니다.");
});

test("explicit Eval accepts inclusive ranges and names the part it cannot read", () => {
  expect(parseExplicitEval("100-103, 7~8 2").indices).toEqual([
    100, 101, 102, 103, 7, 8, 2,
  ]);
  // Spaces around the dash still make one range.
  expect(parseExplicitEval("3 - 5").indices).toEqual([3, 4, 5]);
  // Overlapping ranges repeat numbers, which validation then reports.
  expect(parseExplicitEval("1-3, 2").indices).toEqual([1, 2, 3, 2]);
  for (const [input, part] of [
    ["1.5", "1.5"],
    ["-1", "-1"],
    ["1, -1", "-1"],
    ["true", "true"],
    ["2e0", "2e0"],
    ["5-3", "5-3"],
    ["1-2-3", "1-2-3"],
    ["9007199254740992", "9007199254740992"],
  ] as const) {
    const parsed = parseExplicitEval(input);
    expect(parsed.indices).toEqual([]);
    expect(parsed.error).toContain(`‘${part}’`);
  }
  // A typo past the cap is refused before the list is built.
  expect(
    parseExplicitEval(`0-${MAX_EXPLICIT_EVAL_EPISODES}`).error,
  ).not.toBeNull();
  expect(
    parseExplicitEval(`1-${MAX_EXPLICIT_EVAL_EPISODES}`).indices,
  ).toHaveLength(MAX_EXPLICIT_EVAL_EPISODES);
});

test("a stored Eval list reads back from its range form in the same order", () => {
  for (const indices of [
    [],
    [4],
    [7, 8],
    [0, 1, 2, 3, 9, 20, 21, 22],
    [5, 6, 7, 1, 2, 3, 3],
  ]) {
    expect(parseExplicitEval(formatEpisodeList(indices))).toEqual({
      indices,
      error: null,
    });
  }
  expect(formatEpisodeList([0, 1, 2, 3, 9, 20, 21])).toBe("0-3, 9, 20, 21");
});

test("the run summary estimates output size from the selected share", () => {
  const recipe = {
    operation: "subset" as const,
    trim_config: {
      enabled: false,
      method: "stationary" as const,
      state_epsilon: 0.0005,
      threshold: 0.02,
      hold_time_s: 0.5,
      margin_s: 1,
      dimensions: [],
      episode_overrides: {},
    },
  };
  const v2 = {
    total_bytes: 1000 * 1024 * 1024,
    total_episodes: 100,
    codebase_version: "v2.1",
  };
  expect(curationOutputSize(recipe, v2, 25)).toBe(
    "약 250 MiB · 원본 1,000 MiB × 선택 25/100 에피소드 비율로 추정",
  );
  expect(
    curationOutputSize(
      { ...recipe, trim_config: { ...recipe.trim_config, enabled: true } },
      { ...v2, codebase_version: "v3.0" },
      25,
    ),
  ).toContain("출력마다 최대 1,000 MiB");
  expect(
    curationOutputSize(
      {
        operation: "train_eval_split",
        trim_config: {
          ...recipe.trim_config,
          enabled: true,
          method: "legacy_motion",
        },
      },
      { ...v2, codebase_version: "v3.0" },
      100,
    ),
  ).toBe(
    "Train·Eval 합계 약 1,000 MiB · 원본 1,000 MiB × 선택 100/100 에피소드 비율로 추정 · Trim으로 잘린 만큼 줄어듦",
  );
  expect(
    curationOutputSize(recipe, { ...v2, total_bytes: null }, 25),
  ).toContain("원본 용량 기록 없음");
  expect(curationOutputSize(recipe, v2, null)).toBe("선택 수 확인 중");
});

test("explicit Eval validation never intersects invalid membership with scope", () => {
  for (const indices of [[], [1, 1], [-1], [5], [0, 1, 2, 3, 4]])
    expect(validateExplicitEval(indices, 5, "all", [])).not.toBeNull();
  expect(validateExplicitEval([3, 1], 5, "all", [])).toBeNull();
  expect(validateExplicitEval([3, 1], 5, "all", [1, 4])).toBeNull();
  expect(validateExplicitEval([1], 5, "flagged", [1, 4])).toBeNull();
  expect(validateExplicitEval([2], 5, "flagged", [1, 4])).not.toBeNull();
  expect(validateExplicitEval([1], 5, "unflagged", [1, 4])).not.toBeNull();
  expect(
    validateExplicitEval([0, 2, 3], 5, "unflagged", [1, 4]),
  ).not.toBeNull();
  expect(validateExplicitEval([1], undefined, "all", [])).not.toBeNull();
  expect(validateExplicitEval([1], 5, "flagged", undefined)).not.toBeNull();
});

test("explicit split respects chosen universe and distinguishes unknown flag counts", () => {
  expect(
    effectiveCurationSelectionMode({
      operation: "train_eval_split",
      selection_mode: "unflagged",
      split_config: { method: "explicit" },
    }),
  ).toBe("unflagged");
  expect(curationSelectionCount("all", 5, undefined)).toBe(5);
  expect(curationSelectionCount("flagged", 5, undefined)).toBeNull();
  expect(curationSelectionCount("unflagged", 5, 2)).toBe(3);
  expect(curationOutputName(" cup / test ")).toBe("cup-test");
  expect(curationOutputName("한글")).toBe("");
});

test("existing delete-flagged recipes retain a human-readable legacy label", () => {
  expect(curationOperationLabel("delete_flagged")).toBe(
    "Flag 삭제본 (기존 Recipe)",
  );
  expect(curationOperationLabel("subset")).toBe("선택본 만들기");
  expect(
    effectiveCurationSelectionMode({
      operation: "delete_flagged",
      selection_mode: "all",
    }),
  ).toBe("unflagged");
  expect(
    effectiveCurationSelectionMode({
      operation: "subset",
      selection_mode: "flagged",
    }),
  ).toBe("flagged");
  expect(
    effectiveCurationSelectionMode({
      operation: "train_eval_split",
      selection_mode: "unflagged",
      split_config: { method: "flagged" },
    }),
  ).toBe("all");
});

test("presents the two trim engines without disguising legacy recipes", () => {
  expect(trimMethodLabel("stationary")).toBe("State 정지 판정 · 영상 그대로");
  expect(trimMethodLabel("legacy_motion")).toBe(
    "움직임 판정 · 영상 다시 인코딩",
  );
});

test("limits no-reencode stationary trim to v3 metadata ranges", () => {
  expect(supportsStationaryTrim("v3.0")).toBe(true);
  expect(supportsStationaryTrim("v2.1")).toBe(false);
  expect(supportsStationaryTrim("v2.0")).toBe(false);
  expect(supportsStationaryTrim(null)).toBe(false);
});

test("selected episodes follow the selection rule over 0..total-1", () => {
  expect(curationSelectedEpisodes("all", 4, [1])).toEqual([0, 1, 2, 3]);
  expect(curationSelectedEpisodes("flagged", 4, [3, 1, 9])).toEqual([1, 3]);
  expect(curationSelectedEpisodes("unflagged", 4, [3, 1])).toEqual([0, 2]);
});

test("preview samples spread from the first to the last episode", () => {
  expect(evenlySpacedEpisodes([0, 1, 2], 10)).toEqual([0, 1, 2]);
  expect(
    evenlySpacedEpisodes(
      Array.from({ length: 101 }, (_, i) => i),
      5,
    ),
  ).toEqual([0, 25, 50, 75, 100]);
  expect(evenlySpacedEpisodes([4, 8, 9], 1)).toEqual([4]);
});

test("relative scratch estimate matches the backend formula", () => {
  // Two 10-frame episodes, one dimension, chunk 3: 2 x 8 chunks x 3 x 8 B.
  expect(relativeScratchBytes(1, [10, 10], 3)).toBe(384);
  expect(relativeScratchBytes(22, [10, 2], 3)).toBe(22 * 8 * 3 * 8);
  expect(relativeScratchBytes(22, [2], 3)).toBe(0);
});

test("state tolerance is shown in rad and degrees", () => {
  expect(radiansWithDegrees(0.0005)).toBe("0.0005 rad ≈ 0.029°");
  expect(radiansWithDegrees(0.01)).toBe("0.01 rad ≈ 0.57°");
  expect(radiansWithDegrees(Number.NaN)).toBe("—");
});

test("trim preview rows show the kept range and what is cut", () => {
  expect(
    trimPreviewRow({
      episode_index: 3,
      length: 100,
      start_frame: 10,
      end_frame: 90,
      method: "stationary",
      error: null,
    }),
  ).toEqual({
    episode: 3,
    length: 100,
    range: "10–89",
    kept: 80,
    removedStart: 10,
    removedEnd: 10,
    verdict: "정지 구간 판정",
    failed: false,
  });
  const failed = trimPreviewRow({
    episode_index: 5,
    length: 4,
    start_frame: null,
    end_frame: null,
    method: null,
    error: "Stationary trim would remove all frames",
  });
  expect(failed.failed).toBe(true);
  expect(failed.verdict).toContain("remove all frames");
});

test("earlier curation runs give their run time and episodes", () => {
  const run = {
    kind: "curation.materialize",
    status: "succeeded" as const,
    started_at: "2026-11-12T03:00:00+00:00",
    finished_at: "2026-11-12T03:10:00+00:00",
    result: {
      reused: false,
      outputs: [
        { name: "a_train--1", episodes: 1800 },
        { name: "a_eval--1", episodes: 200 },
      ],
    },
  };
  expect(curationRunPaces([run])).toEqual([{ seconds: 600, episodes: 2000 }]);
  // Left out: a reused earlier result (no work), other kinds and states, and
  // runs without both times or any episodes.
  expect(
    curationRunPaces([
      { ...run, result: { ...run.result, reused: true } },
      { ...run, kind: "datasets.merge" },
      { ...run, status: "failed" },
      { ...run, started_at: null },
      { ...run, result: { outputs: [{ name: "x" }] } },
      { ...run, result: null },
    ]),
  ).toEqual([]);
});

test("the time estimate scales the earlier run closest in size", () => {
  const paces = [
    { seconds: 120, episodes: 10 }, // 12 s an episode, mostly fixed costs
    { seconds: 1200, episodes: 2000 }, // 0.6 s an episode
  ];
  // 1,000 episodes: from the 2,000-episode run, not 10 x 12 s x 100.
  expect(curationTimeEstimate(paces, 1000)).toBe(
    "약 10분 · 에피소드 수가 가장 비슷한 이 데이터셋의 지난 실행(2,000개 · 20분) 기준 · 대기 시간 제외 · Trim·Relative·출력 형식이 다르면 크게 달라짐",
  );
  expect(curationTimeEstimate(paces, 12)).toStartWith("약 2분 · ");
  expect(curationTimeEstimate([{ seconds: 30, episodes: 1 }], 1)).toStartWith(
    "약 1분 · ",
  );
  expect(curationTimeEstimate([{ seconds: 20, episodes: 1 }], 1)).toStartWith(
    "약 1분 미만 · ",
  );
  expect(
    curationTimeEstimate([{ seconds: 3600, episodes: 10 }], 15),
  ).toStartWith("약 1시간 30분 · ");
  expect(curationTimeEstimate(paces, null)).toBe("선택 수 확인 중");
  expect(curationTimeEstimate(paces, 0)).toBe("선택한 에피소드 없음");
});

test("a refused run offers 다시 불러오기 unless the input was rejected", () => {
  const refused = (status: number) =>
    Object.assign(new Error("거절"), { status });
  for (const status of [0, 404, 409, 503])
    expect(runRefusalOffersReload(refused(status))).toBe(true);
  expect(runRefusalOffersReload(new Error("network"))).toBe(true);
  expect(runRefusalOffersReload(refused(422))).toBe(false);
});
