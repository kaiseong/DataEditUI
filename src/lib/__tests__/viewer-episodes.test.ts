import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  adjacentEpisode,
  episodeFromPathname,
  episodeJumpTarget,
  episodeRangePart,
  isPlainLeftClick,
  parseEpisodeRanges,
} from "../viewer-episodes";
import {
  FlaggedEpisodesProvider,
  flagChangeBatches,
  flagSaveErrorText,
  sendFlagChanges,
  useFlaggedEpisodes,
} from "@/context/flagged-episodes-context";

test("the episode comes from the last address segment", () => {
  expect(episodeFromPathname("/local/abc/episode_12")).toBe(12);
  expect(episodeFromPathname("/org/name/episode_0/")).toBe(0);
  expect(episodeFromPathname("/org/name")).toBeNull();
  expect(episodeFromPathname("/org/name/episode_x")).toBeNull();
  expect(episodeFromPathname(null)).toBeNull();
});

test("only a plain left click is taken over", () => {
  const click = {
    button: 0,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
  };
  expect(isPlainLeftClick(click)).toBe(true);
  expect(isPlainLeftClick({ ...click, button: 1 })).toBe(false);
  expect(isPlainLeftClick({ ...click, ctrlKey: true })).toBe(false);
  expect(isPlainLeftClick({ ...click, metaKey: true })).toBe(false);
  expect(isPlainLeftClick({ ...click, shiftKey: true })).toBe(false);
});

test("numbers and ranges become sorted unique episodes", () => {
  expect(parseEpisodeRanges("5, 0-2\n4~5 1", 10)).toEqual({
    episodes: [0, 1, 2, 4, 5],
  });
  expect(parseEpisodeRanges("9", 10)).toEqual({ episodes: [9] });
});

test("unusable input names the part to fix", () => {
  expect(parseEpisodeRanges("  ", 10)).toEqual({
    error: "번호나 범위를 입력하세요.",
  });
  for (const [input, part] of [
    ["1.5", "1.5"],
    ["-3", "-3"],
    ["3-1", "3-1"],
    ["8-12", "8-12"],
    ["10", "10"],
  ] as const) {
    const result = parseEpisodeRanges(input, 10);
    expect("error" in result && result.error.includes(`‘${part}’`)).toBe(true);
  }
});

test("flag changes go to the server in parts it accepts, in order", () => {
  const changes = Array.from({ length: 1201 }, (_, episode_index) => ({
    episode_index,
    flagged: true,
  }));
  const batches = flagChangeBatches(changes);
  expect(batches.map((batch) => batch.length)).toEqual([500, 500, 201]);
  expect(batches.flat()).toEqual(changes);
  expect(flagChangeBatches([])).toEqual([]);
});

test("a part that fails stops the change and says how much was saved", async () => {
  const changes = Array.from({ length: 1201 }, (_, episode_index) => ({
    episode_index,
    flagged: true,
  }));
  const sent: number[] = [];
  const result = await sendFlagChanges(changes, async (batch) => {
    if (sent.length === 1) throw new Error("서버 오류");
    sent.push(batch.length);
    return sent.length;
  });
  // The third part is never sent once the second fails.
  expect(sent).toEqual([500]);
  expect(result).toMatchObject({ failed: true, saved: 500 });
  const text = flagSaveErrorText("서버 오류", 500, changes.length);
  expect(text).toContain("변경 1201개 중 앞의 500개만 저장되었고");
  // Nothing saved: the text says the mark went back and why.
  expect(flagSaveErrorText("서버 오류", 0, 3)).toBe(
    "검토 표시를 저장하지 못해 누르기 전으로 되돌렸습니다 · 서버 오류",
  );

  const whole = await sendFlagChanges(changes, async (batch) => batch.length);
  expect(whole).toEqual({ failed: false, last: 201, saved: 1201 });
});

test("a Flag change says whether it was applied", () => {
  const changes: Record<string, () => boolean> = {};
  function Capture({ name }: { name: string }) {
    const { addMany, removeMany, toggle } = useFlaggedEpisodes();
    changes[`${name}:add`] = () => addMany([1, 2]);
    changes[`${name}:remove`] = () => removeMany([1]);
    changes[`${name}:toggle`] = () => toggle(3);
    return null;
  }
  // A library dataset with no user selected (loaded flags need one).
  renderToStaticMarkup(
    createElement(
      FlaggedEpisodesProvider,
      { datasetId: "d", profileId: null, totalEpisodes: 10 },
      createElement(Capture, { name: "library" }),
    ),
  );
  // A dataset outside the library keeps Flags in this tab only.
  renderToStaticMarkup(
    createElement(
      FlaggedEpisodesProvider,
      { profileId: null, totalEpisodes: 10 },
      createElement(Capture, { name: "tab" }),
    ),
  );
  expect(changes["library:add"]()).toBe(false);
  expect(changes["library:toggle"]()).toBe(false);
  // Nothing to change is not a refusal.
  expect(changes["library:remove"]()).toBe(true);
  expect(changes["tab:add"]()).toBe(true);
  expect(changes["tab:remove"]()).toBe(true);
  expect(changes["tab:toggle"]()).toBe(true);
});

const TEN = Array.from({ length: 10 }, (_, episode) => episode);

test("arrow keys step one episode, inside the dataset", () => {
  expect(adjacentEpisode(4, 1, TEN, null)).toBe(5);
  expect(adjacentEpisode(4, -1, TEN, null)).toBe(3);
  expect(adjacentEpisode(9, 1, TEN, null)).toBeNull();
  expect(adjacentEpisode(0, -1, TEN, null)).toBeNull();
  expect(adjacentEpisode(0, 1, [], null)).toBeNull();
});

test("with the Flagged list shown, arrow keys move among Flagged episodes", () => {
  const flagged = [2, 5, 8, 40];
  expect(adjacentEpisode(5, 1, TEN, flagged)).toBe(8);
  expect(adjacentEpisode(5, -1, TEN, flagged)).toBe(2);
  // From an episode that is not Flagged, to the nearest one that way.
  expect(adjacentEpisode(3, 1, TEN, flagged)).toBe(5);
  expect(adjacentEpisode(3, -1, TEN, flagged)).toBe(2);
  // Past the ends, and a Flag on a number the dataset does not have.
  expect(adjacentEpisode(8, 1, TEN, flagged)).toBeNull();
  expect(adjacentEpisode(2, -1, TEN, flagged)).toBeNull();
  // The list given stays as it was.
  expect(flagged).toEqual([2, 5, 8, 40]);
});

test("a typed episode number opens that episode or says the range", () => {
  expect(episodeJumpTarget(" 7 ", TEN)).toEqual({ episode: 7 });
  expect(episodeJumpTarget("0", TEN)).toEqual({ episode: 0 });
  expect(episodeJumpTarget("10", TEN)).toEqual({
    error: "에피소드 번호는 0–9 사이여야 합니다.",
  });
  for (const typed of ["", "-1", "1.5", "a", "1-3"])
    expect(episodeJumpTarget(typed, TEN)).toEqual({
      error: "에피소드 번호(0 이상의 정수)를 입력하세요.",
    });
  expect(episodeJumpTarget("0", [])).toEqual({
    error: "이 데이터셋에는 에피소드가 없습니다.",
  });
});

test("one typed part is a number or an inclusive range", () => {
  expect(episodeRangePart("12")).toEqual([12, 12]);
  expect(episodeRangePart("100-299")).toEqual([100, 299]);
  expect(episodeRangePart("3~1")).toEqual([3, 1]);
  for (const part of ["", "-1", "1.5", "1-", "1-2-3", " 1"])
    expect(episodeRangePart(part)).toBeNull();
});
