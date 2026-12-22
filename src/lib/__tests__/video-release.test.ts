import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  SAME_MOMENT_SECONDS,
  leavingShownEpisode,
  releaseDetachedVideo,
  unloadShownVideo,
  unloadVideo,
} from "../video-release";
import { SimpleVideosPlayer } from "@/components/simple-videos-player";
import { AnnotationsProvider } from "@/context/annotations-context";
import { TimeProvider } from "@/context/time-context";
import * as preferences from "@/context/viewer-preferences-context";
import type { VideoInfo } from "@/types";

afterEach(() => mock.restore());

/** A stand-in <video> that records what is called on it, in order. */
function fakeVideo(sources = 1) {
  const calls: string[] = [];
  const state = {
    isConnected: true,
    playbackRate: 1,
    pause: () => calls.push("pause"),
    removeAttribute: (name: string) => calls.push(`removeAttribute ${name}`),
    // The load algorithm sets playbackRate to defaultPlaybackRate (1).
    load: () => {
      calls.push("load");
      state.playbackRate = 1;
    },
    querySelectorAll: (selector: string) =>
      selector === "source"
        ? Array.from({ length: sources }, (_, index) => ({
            remove: () => calls.push(`source ${index} removed`),
          }))
        : [],
  };
  return { video: state as unknown as HTMLVideoElement, state, calls };
}

test("unloading pauses, drops the address, then aborts the download", () => {
  const { video, calls } = fakeVideo();
  unloadVideo(video);
  expect(calls).toEqual(["pause", "removeAttribute src", "load"]);
});

test("unloading keeps the chosen playback speed, which load() puts back to 1", () => {
  // Back on the shown episode, the same elements load again: at 1× they
  // would play slower or faster than the speed the playback bar shows.
  for (const rate of [0.5, 1, 2, 3]) {
    const { video, state } = fakeVideo();
    state.playbackRate = rate;
    unloadVideo(video);
    expect(state.playbackRate).toBe(rate);
  }
});

/** A camera on the page, 330 × 247.5 px, in a network state, in its frame
 *  and well (each 330 × 247.5 px and 346 × 293.5 px); the inline sizes of
 *  the three. */
function shownVideo(networkState: number) {
  const { video, state, calls } = fakeVideo();
  const sized = (width: number, height: number) => {
    const style = { width: "", height: "", minWidth: "", minHeight: "" };
    return {
      style,
      offsetWidth: width,
      offsetHeight: height,
      clientWidth: width,
      clientHeight: height,
      getBoundingClientRect: () => ({ width, height, top: 0, left: 0 }),
    };
  };
  const well = sized(346, 293.5);
  const frame = { ...sized(330, 247.5), parentElement: well };
  Object.assign(state, {
    ...sized(330, 247.5),
    networkState,
    parentElement: frame,
    closest: (selector: string) =>
      selector.includes("data-media-well") ? well : null,
  });
  const styles = [state as unknown as typeof frame, frame, well].map(
    (element) => element.style,
  );
  return { video, styles, calls };
}

test("leaving the episode unloads a camera and leaves its sizes to the layout", () => {
  // NETWORK_LOADING (downloading) and NETWORK_IDLE (loaded, out of sight).
  for (const networkState of [2, 1]) {
    const { video, styles, calls } = shownVideo(networkState);
    unloadShownVideo(video);
    expect(calls).toEqual(["pause", "removeAttribute src", "load"]);
    // No sizes held in pixels, on the <video>, its frame or its well: the
    // well keeps its width and the <video> its aspect-ratio ("a released
    // player renders its cameras without a source"). Held, they would outlast
    // a new layout: the box beside the 3D view, lowered by the 「불러오는 중」
    // notice, would overflow.
    for (const style of styles)
      expect(style).toEqual({
        width: "",
        height: "",
        minWidth: "",
        minHeight: "",
      });
  }
});

test("a camera with nothing loaded is left as it is", () => {
  // NETWORK_EMPTY: never loaded, or unloaded already (a second press).
  const { video, calls } = shownVideo(0);
  unloadShownVideo(video);
  expect(calls).toEqual([]);
});

test("an element React let go of is unloaded after the commit, sources first", async () => {
  // At an unmount the ref is cleared while the node is still on the page; it
  // has left the page when the microtask runs.
  const { video, state, calls } = fakeVideo(2);
  releaseDetachedVideo(video);
  state.isConnected = false;
  expect(calls).toEqual([]);
  await Promise.resolve();
  expect(calls).toEqual([
    "source 0 removed",
    "source 1 removed",
    "pause",
    "removeAttribute src",
    "load",
  ]);
});

test("an element still on the page keeps its stream when its ref is detached", async () => {
  // Development Strict Mode detaches and re-attaches the refs of mounted
  // elements: that must not stop the cameras.
  const { video, calls } = fakeVideo();
  releaseDetachedVideo(video);
  await Promise.resolve();
  expect(calls).toEqual([]);
});

test("the same-moment tolerance covers microsecond rounding, not a frame", () => {
  expect(SAME_MOMENT_SECONDS).toBeGreaterThan(1e-6);
  expect(SAME_MOMENT_SECONDS).toBeLessThan(1 / 60);
  // Chrome reads 349.8333… back as 349.833333.
  expect(Math.abs(349.833333 - 349.8333333333333)).toBeLessThan(
    SAME_MOMENT_SECONDS,
  );
});

test("the players are released only while the address names another episode", () => {
  // Episode 0 on screen and in the address.
  expect(leavingShownEpisode(0, 0)).toBe(false);
  // ↓ or a click: the address names 1 while 0 is still shown.
  expect(leavingShownEpisode(1, 0)).toBe(true);
  // A second press before episode 1 loaded.
  expect(leavingShownEpisode(2, 0)).toBe(true);
  // The address returns to the shown episode: its players load again.
  expect(leavingShownEpisode(0, 0)).toBe(false);
  // Episode 1 has loaded and is the one shown.
  expect(leavingShownEpisode(1, 1)).toBe(false);
  // ↑: back towards a lower number is leaving just the same.
  expect(leavingShownEpisode(0, 1)).toBe(true);
});

test("the viewer hands the players the decision made from the address", async () => {
  // The repository has no DOM test environment, so the one line that joins
  // the address to the players is checked in the source: without it every
  // other test here passes and a switch waits behind the previous streams.
  const viewer = await Bun.file(
    "src/app/[org]/[dataset]/[episode]/episode-viewer.tsx",
  ).text();
  expect(viewer.replace(/\s+/g, " ")).toContain(
    "released={leavingShownEpisode(requestedEpisodeId, episodeId)}",
  );
});

// The front camera's shape is not recorded, the left one's is 3:4 and the
// right one's broken (48:1).
const recordedAspects = [undefined, 3 / 4, 48];
const cameras: VideoInfo[] = ["front", "left", "right"].map(
  (camera, index) => ({
    filename: `observation.images.${camera}`,
    url: `/api/v1/datasets/sample/files/videos/observation.images.${camera}/chunk-000/file-000.mp4`,
    isSegmented: true,
    segmentStart: 58.733333333333334 + index,
    segmentEnd: 70 + index,
    aspect: recordedAspects[index],
  }),
);

function renderPlayer(released: boolean) {
  return renderToStaticMarkup(
    createElement(
      TimeProvider,
      { duration: 10 },
      createElement(
        AnnotationsProvider,
        null,
        createElement(SimpleVideosPlayer, { videosInfo: cameras, released }),
      ),
    ),
  );
}

const videoTags = (html: string) => html.match(/<video[^>]*>.*?<\/video>/g);
const sourceTags = (html: string) => html.match(/<source [^>]*\/>/g) ?? [];

test("a released player renders its cameras without a source", () => {
  const playing = renderPlayer(leavingShownEpisode(0, 0));
  expect(videoTags(playing)).toHaveLength(3);
  expect(sourceTags(playing)).toHaveLength(3);
  for (const [index, camera] of cameras.entries())
    expect(sourceTags(playing)[index]).toContain(`src="${camera.url}"`);

  const released = renderPlayer(leavingShownEpisode(1, 0));
  // The same three elements stay, so React can put the sources back.
  expect(videoTags(released)).toHaveLength(3);
  expect(sourceTags(released)).toHaveLength(0);
  expect(released).toBe(playing.replace(/<source [^>]*\/>/g, ""));
  // Each keeps the shape it is laid out at (no video has told its size yet:
  // info.json's, 4:3 when it records none or a broken one), so an emptied
  // <video> keeps its box without sizes held in pixels.
  expect(
    (videoTags(released) ?? []).map(
      (video) => /aspect-ratio:auto ([\d.]+)/.exec(video)?.[1],
    ),
  ).toEqual([`${4 / 3}`, "0.75", `${4 / 3}`]);

  // Back on the shown episode before the next one loaded.
  expect(renderPlayer(leavingShownEpisode(0, 0))).toBe(playing);
});

test("a hidden camera keeps its source: hiding is not a release", () => {
  spyOn(preferences, "useHiddenList").mockImplementation((kind) => [
    kind === "cameras" ? ["observation.images.left"] : [],
    () => {},
  ]);
  const videos = videoTags(renderPlayer(false)) ?? [];
  expect(videos).toHaveLength(3);
  for (const [index, camera] of cameras.entries())
    expect(videos[index]).toContain(`<source src="${camera.url}"`);
  // Hidden: it does not start a download it has not started.
  expect(videos.map((video) => /preload="(\w+)"/.exec(video)?.[1])).toEqual([
    "auto",
    "none",
    "auto",
  ]);

  // Leaving the episode releases every camera, the hidden one too.
  expect(sourceTags(renderPlayer(true))).toHaveLength(0);
});
