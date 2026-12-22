import { describe, expect, test } from "bun:test";
import {
  HF_REPO_NAME_PATTERN,
  OUTPUT_NAME_PATTERN,
  hfRepoNameProblem,
  outputNameProblem,
  suggestedOutputName,
} from "../name-rules";

describe("name rules", () => {
  test("a name passes exactly when the server pattern accepts it", () => {
    for (const name of [
      "Pick_Place_demo",
      "a",
      "pick.v2-final",
      "a".repeat(96),
      "로봇",
      "-a",
      "a-",
      "a_",
      "a..b",
      "a".repeat(97),
    ]) {
      const accepted = OUTPUT_NAME_PATTERN.test(name) && !name.includes("..");
      expect(outputNameProblem(name) === null).toBe(accepted);
    }
  });

  test("says which rule a name breaks, in Korean", () => {
    expect(outputNameProblem("")).toBe("새 데이터셋 이름을 입력하세요.");
    expect(outputNameProblem("pick place")).toBe(
      "쓸 수 없는 글자: 공백 · 영문·숫자와 . _ - 만 쓸 수 있습니다.",
    );
    expect(outputNameProblem("_pick")).toContain("시작하고 끝나야");
    expect(outputNameProblem("a".repeat(100))).toBe(
      "96자 이하로 줄이세요 (지금 100자).",
    );
  });

  test("Hugging Face names may end with an underscore", () => {
    expect(hfRepoNameProblem("pick_")).toBeNull();
    expect(HF_REPO_NAME_PATTERN.test("pick_")).toBe(true);
    expect(outputNameProblem("pick_")).not.toBeNull();
    expect(hfRepoNameProblem("")).toBe("저장소 이름을 입력하세요.");
    expect(hfRepoNameProblem("pick-")).toContain("_로 끝나야");
  });

  test("defaults are made from the dataset name with allowed characters", () => {
    expect(suggestedOutputName("Tray 3/14 테스트")).toBe("Tray_3_14");
    expect(suggestedOutputName("..pick..place..")).toBe("pick.place");
    expect(suggestedOutputName("pick", "-v21")).toBe("pick-v21");
    expect(suggestedOutputName("로봇")).toBe("");
    const long = suggestedOutputName("a".repeat(120), "-v21");
    expect(long).toHaveLength(96);
    expect(outputNameProblem(long)).toBeNull();
  });
});
