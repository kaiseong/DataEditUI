import { expect, test } from "bun:test";
import {
  camerasShownAgain,
  episodeTimeOfVideo,
  shownCamerasLoaded,
  videoTimeForEpisode,
} from "../video-sync";

test("a camera shown again lands on the same episode moment as the others", () => {
  // A v3 file holds several episodes; this one starts 42.5 s into the file.
  const wrist = { isSegmented: true, segmentStart: 42.5 };
  const head = { isSegmented: true, segmentStart: 10 };
  const moment = episodeTimeOfVideo(head, 13.25);
  expect(moment).toBe(3.25);
  expect(videoTimeForEpisode(wrist, moment)).toBe(45.75);
  // A file per episode is already in episode time.
  expect(videoTimeForEpisode({}, 3.25)).toBe(3.25);
  expect(episodeTimeOfVideo({ isSegmented: false }, 7)).toBe(7);
  // A segmented file without a start reads as starting at 0.
  expect(videoTimeForEpisode({ isSegmented: true }, 2)).toBe(2);
});

test("only cameras that were hidden and no longer are count as shown again", () => {
  expect(
    camerasShownAgain(new Set(["wrist", "head"]), new Set(["head", "front"])),
  ).toEqual(["wrist"]);
  expect(camerasShownAgain(new Set(), new Set(["head"]))).toEqual([]);
});

test("the player starts once the shown cameras load; hidden ones are not waited for", () => {
  const cameras = [
    { filename: "head" },
    { filename: "wrist" },
    { filename: "front" },
  ];
  const hidden = new Set(["wrist"]);
  // The hidden wrist camera does not load at all (preload="none").
  expect(shownCamerasLoaded(cameras, new Set([0]), hidden)).toBe(false);
  expect(shownCamerasLoaded(cameras, new Set([0, 2]), hidden)).toBe(true);
  // Shown again before the start, it is waited for like the others.
  expect(shownCamerasLoaded(cameras, new Set([0, 2]), new Set())).toBe(false);
  expect(shownCamerasLoaded(cameras, new Set([0, 1, 2]), new Set())).toBe(true);
});
