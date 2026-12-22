import { describe, expect, test } from "bun:test";
import {
  MAX_MERGE_SOURCES,
  compatibleWithFirst,
  flaggedEpisodes,
  mergeBlocked,
  mergeChecks,
  mergeStartBlocker,
  sourceRobotTypes,
  mergeEditNotes,
  mergeFormFields,
  mergeFormHref,
  mergePreviewKeys,
  mergePreviewState,
  moveItem,
  robotTypeFollowsSources,
  robotTypeNote,
  sharedRobotType,
} from "../merge-checks";
import { outputNameProblem } from "../name-rules";

const raw = {
  codebase_version: "v3.0",
  fps: 30,
  storage_area: "raw" as const,
  robot_type: "rby1",
};
const derived = { ...raw, storage_area: "derived" as const };

describe("mergeChecks", () => {
  test("fewer than two selections is pending and blocks", () => {
    const checks = mergeChecks([raw]);
    expect(checks).toHaveLength(1);
    expect(checks[0].status).toBe("pending");
    expect(mergeBlocked(checks)).toBe(true);
  });
  test("same format, same storage, same robot passes", () => {
    const checks = mergeChecks([derived, derived]);
    expect(checks.map((check) => check.status)).toEqual([
      "ok",
      "ok",
      "ok",
      "ok",
    ]);
    expect(mergeBlocked(checks)).toBe(false);
  });
  test("different FPS blocks", () => {
    const checks = mergeChecks([raw, { ...raw, fps: 15 }]);
    expect(checks.find((check) => check.key === "format")?.status).toBe(
      "block",
    );
    expect(mergeBlocked(checks)).toBe(true);
  });
  test("raw + derived warns but does not block", () => {
    const checks = mergeChecks([raw, derived]);
    expect(checks.find((check) => check.key === "storage")?.status).toBe(
      "warn",
    );
    expect(mergeBlocked(checks)).toBe(false);
    // Merging the raw ones first and adding the derived ones fails as well.
    const advice = checks.find((check) => check.key === "storage")?.detail;
    expect(advice).toContain("원본끼리 모두 합친 뒤 그 결과를 가공");
    expect(advice).toContain("합치기 전의 데이터셋들로 바꿔 고르세요");
  });
  test("mixed robot types warn", () => {
    const checks = mergeChecks([raw, { ...raw, robot_type: "rby1a" }]);
    const robot = checks.find((check) => check.key === "robot");
    expect(robot?.status).toBe("warn");
    expect(robot?.detail).toContain("v3.0 데이터셋은 값이 다르면");
  });
});

describe("helpers", () => {
  test("compatibleWithFirst follows version and fps", () => {
    expect(compatibleWithFirst(derived, raw)).toBe(true);
    expect(compatibleWithFirst({ ...raw, codebase_version: "v2.1" }, raw)).toBe(
      false,
    );
    expect(compatibleWithFirst(raw, undefined)).toBe(true);
  });
  test("moveItem reorders within bounds", () => {
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a", "b", "c"], 0, 1)).toEqual(["b", "a", "c"]);
    expect(moveItem(["a", "b"], 0, -1)).toEqual(["a", "b"]);
    expect(moveItem(["a", "b"], 1, 2)).toEqual(["a", "b"]);
  });
});

describe("merge edits", () => {
  const sources = [
    {
      dataset_id: "a",
      task_overrides: 3,
      override_tasks: ["pick the cup", "place it"],
      override_task_count: 4,
      flagged: 0,
      total_episodes: 10,
    },
    {
      dataset_id: "b",
      task_overrides: 0,
      override_tasks: [],
      override_task_count: 0,
      flagged: 2,
      total_episodes: 5,
    },
    {
      dataset_id: "c",
      task_overrides: 0,
      override_tasks: [],
      override_task_count: 0,
      flagged: 0,
      total_episodes: 7,
    },
  ];

  test("each edited source names its overrides and Flags", () => {
    const notes = mergeEditNotes(
      sources,
      new Map([
        ["a", "first"],
        ["b", "second"],
      ]),
    );
    expect(notes).toEqual([
      {
        datasetId: "a",
        name: "first",
        overrides:
          'Task 수정 3개 에피소드 · "pick the cup", "place it" 외 2개 문장',
        flags: null,
      },
      { datasetId: "b", name: "second", overrides: null, flags: "Flag 2개" },
    ]);
    expect(flaggedEpisodes(sources)).toBe(2);
  });

  test("robot_type is prefilled only when every source agrees", () => {
    expect(
      sharedRobotType([{ robot_type: "rby1" }, { robot_type: "rby1" }]),
    ).toBe("rby1");
    expect(
      sharedRobotType([{ robot_type: "rby1" }, { robot_type: "rby1m" }]),
    ).toBeNull();
    expect(sharedRobotType([{ robot_type: null }])).toBeNull();
  });

  test("a different output robot_type is explained before the request", () => {
    expect(robotTypeNote("rby1", "rby1")).toBeNull();
    expect(robotTypeNote(" ", "rby1")).toBeNull();
    expect(robotTypeNote("rby1", null)).toBeNull();
    expect(robotTypeNote("rby1m", "rby1")).toContain("복사 전에 실패");
  });

  test("robot_type follows the sources unless another value was typed", () => {
    // Emptied, or typed as the sources' own value: a new selection refills it.
    expect(robotTypeFollowsSources("", "rby1")).toBe(true);
    expect(robotTypeFollowsSources(" rby1 ", "rby1")).toBe(true);
    expect(robotTypeFollowsSources("", null)).toBe(true);
    // A deliberate different value stays (robotTypeNote explains it).
    expect(robotTypeFollowsSources("rby1m", "rby1")).toBe(false);
    expect(robotTypeFollowsSources("rby1", null)).toBe(false);
  });

  test("typing the output name keeps the ticked Flag exclusion", () => {
    const loadedWithoutName = {
      ...mergePreviewKeys("profile", ["a", "b"], ""),
      value: { sources, problems: [], robot_type: "rby1" },
    };
    // The name typed after the preview loaded: overrides and Flags still
    // belong to this selection, so the request still leaves Flags out.
    const typed = mergePreviewKeys("profile", ["a", "b"], "merged-1");
    const state = mergePreviewState(loadedWithoutName, typed, true);
    expect(state.edits).toBe(loadedWithoutName.value);
    expect(state.flagged).toBe(2);
    expect(state.excluding).toBe(true);
    // Problems belong to the exact request: none known yet for this name.
    const withProblem = {
      ...loadedWithoutName,
      value: { ...loadedWithoutName.value, problems: ["taken"] },
    };
    expect(mergePreviewState(withProblem, typed, true).problems).toEqual([]);
    expect(
      mergePreviewState(
        withProblem,
        mergePreviewKeys("profile", ["a", "b"], " "),
        true,
      ).problems,
    ).toEqual(["taken"]);
    // Unticked, or nothing flagged: nothing is left out.
    expect(mergePreviewState(loadedWithoutName, typed, false).excluding).toBe(
      false,
    );
  });

  test("another selection or user waits for its own preview", () => {
    const loaded = {
      ...mergePreviewKeys("profile", ["a", "b"], "merged-1"),
      value: { sources, problems: [], robot_type: "rby1" },
    };
    for (const keys of [
      mergePreviewKeys("profile", ["b", "a"], "merged-1"),
      mergePreviewKeys("profile", ["a", "b", "c"], "merged-1"),
      mergePreviewKeys("other", ["a", "b"], "merged-1"),
    ]) {
      const state = mergePreviewState(loaded, keys, true);
      expect(state.edits).toBeNull();
      expect(state.excluding).toBe(false);
    }
    expect(mergePreviewState(null, loaded, true).edits).toBeNull();
  });
});

describe("why 합치기 시작 is off", () => {
  const start = {
    checks: mergeChecks([raw, raw]),
    editsPending: false,
    previewFailed: false,
    serverProblems: [] as string[],
    outputProblem: null as string | null,
    robotType: "rby1",
    activeOutput: false,
  };

  test("more sources than the server takes block with the count", () => {
    const checks = mergeChecks(Array(MAX_MERGE_SOURCES + 1).fill(raw));
    expect(mergeBlocked(checks)).toBe(true);
    expect(checks[0]?.detail).toContain("지금 51개");
    expect(mergeStartBlocker({ ...start, checks })).toContain("50개까지");
    expect(mergeBlocked(mergeChecks(Array(MAX_MERGE_SOURCES).fill(raw)))).toBe(
      false,
    );
  });

  test("names the first missing thing in the order the form is filled", () => {
    expect(mergeStartBlocker(start)).toBeNull();
    expect(mergeStartBlocker({ ...start, checks: mergeChecks([raw]) })).toBe(
      "원본을 2개 이상 고르세요.",
    );
    expect(
      mergeStartBlocker({
        ...start,
        checks: mergeChecks([raw, { ...raw, fps: 15 }]),
      }),
    ).toContain(":");
    // An empty name: the sentence names the field once.
    expect(
      mergeStartBlocker({
        ...start,
        outputProblem: outputNameProblem(""),
      }),
    ).toBe("새 데이터셋 이름을 입력하세요.");
    expect(
      mergeStartBlocker({
        ...start,
        outputProblem: outputNameProblem("a..b"),
      }),
    ).toBe("새 데이터셋 이름: ..은 쓸 수 없습니다.");
    expect(mergeStartBlocker({ ...start, robotType: " " })).toBe(
      "로봇 종류를 입력하거나 고르세요.",
    );
    expect(mergeStartBlocker({ ...start, activeOutput: true })).toContain(
      "진행 중",
    );
    expect(mergeStartBlocker({ ...start, editsPending: true })).toContain(
      "확인하는 중",
    );
    expect(
      mergeStartBlocker({ ...start, editsPending: true, previewFailed: true }),
    ).toContain("다시 확인");
  });

  test("the sources' robot types are offered once each", () => {
    expect(
      sourceRobotTypes([
        { robot_type: "rby1" },
        { robot_type: " rby1 " },
        { robot_type: null },
        { robot_type: "rby1m" },
      ]),
    ).toEqual(["rby1", "rby1m"]);
  });
});

describe("merge screen address", () => {
  test("carries the sources in order and the form's choices", () => {
    const href = mergeFormHref({
      sources: ["b", "a"],
      outputName: "pick v2",
      robotType: "rby1",
      excludeFlagged: false,
    });
    expect(href).toBe(
      "/merge?source=b&source=a&output_name=pick+v2&robot_type=rby1",
    );
    expect(mergeFormFields(new URL(href, "http://x").searchParams)).toEqual({
      sources: ["b", "a"],
      outputName: "pick v2",
      robotType: "rby1",
      excludeFlagged: false,
    });
  });

  test("an address without sources fills nothing; repeats count once", () => {
    expect(mergeFormFields(new URLSearchParams("dataset=a"))).toBeNull();
    expect(
      mergeFormFields(
        new URLSearchParams("source=a&source=a&source=&source=b"),
      ),
    ).toEqual({
      sources: ["a", "b"],
      outputName: "",
      robotType: "",
      excludeFlagged: false,
    });
  });
});
