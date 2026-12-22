import { describe, expect, test } from "bun:test";
import { groupValidationIssues } from "../validation-issues";

describe("groupValidationIssues", () => {
  test("folds issues by kind with counts, episodes and Korean text", () => {
    const groups = groupValidationIssues([
      {
        severity: "WARN",
        code: "constant_sensor",
        message: "Constant dimensions in a: [1]",
        episode_index: 4,
      },
      {
        severity: "FAIL",
        code: "video_decode_failed",
        message: "Video could not be decoded: head",
        episode_index: 7,
      },
      {
        severity: "WARN",
        code: "constant_sensor",
        message: "Constant dimensions in a: [1]",
        episode_index: 2,
      },
      {
        severity: "WARN",
        code: "constant_sensor",
        message: "Constant dimensions in b: [0]",
        episode_index: 4,
      },
      { severity: "FAIL", code: "brand_new_check", message: "Something new" },
    ]);
    // Failures first, then by count.
    expect(groups.map((group) => group.code)).toEqual([
      "video_decode_failed",
      "brand_new_check",
      "constant_sensor",
    ]);
    const sensor = groups[2];
    expect(sensor.severityLabel).toBe("경고");
    expect(sensor.label).toBe("값이 변하지 않는 센서 차원");
    expect(sensor.action).toContain("의도한 값인지");
    expect(sensor.count).toBe(3);
    expect(sensor.episodes).toEqual([2, 4]);
    expect(sensor.messages).toEqual([
      "Constant dimensions in a: [1]",
      "Constant dimensions in b: [0]",
    ]);
    // A code this screen does not know yet still shows, under its own name.
    expect(groups[1].label).toBe("brand_new_check");
    expect(groups[1].action).toBeNull();
    expect(groups[1].episodes).toEqual([]);
  });

  test("keeps only the first distinct messages", () => {
    const issues = Array.from({ length: 5 }, (_, index) => ({
      severity: "FAIL" as const,
      code: "video_frame_mismatch",
      message: `Video frames do not cover episode data: cam${index}`,
      episode_index: index,
    }));
    const [group] = groupValidationIssues(issues, 2);
    expect(group.messages).toHaveLength(2);
    expect(group.moreMessages).toBe(3);
    expect(group.episodes).toEqual([0, 1, 2, 3, 4]);
  });

  test("index and statistics mismatches have Korean text", () => {
    // backend/tests/test_validation_issue_labels.py checks every code the
    // validator emits; these four must not show their raw code.
    for (const code of [
      "episode_index_mismatch",
      "frame_index_mismatch",
      "global_index_mismatch",
      "stats_value_mismatch",
    ]) {
      const [group] = groupValidationIssues([
        { severity: "FAIL", code, message: "x", episode_index: 1 },
      ]);
      expect(group.label).not.toBe(code);
      expect(group.action).toBeTruthy();
    }
  });
});
