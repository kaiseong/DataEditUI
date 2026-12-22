import type { VideoInfo } from "@/types";

type Placement = Pick<VideoInfo, "isSegmented" | "segmentStart">;

/**
 * The file position showing `episodeTime` (seconds from the episode start):
 * a v3 camera file holds several episodes, this one from `segmentStart`.
 */
export function videoTimeForEpisode(
  video: Placement,
  episodeTime: number,
): number {
  return video.isSegmented
    ? (video.segmentStart ?? 0) + episodeTime
    : episodeTime;
}

/** Seconds from the episode start shown at file position `videoTime`. */
export function episodeTimeOfVideo(
  video: Placement,
  videoTime: number,
): number {
  return video.isSegmented ? videoTime - (video.segmentStart ?? 0) : videoTime;
}

/** Cameras hidden before and shown now. */
export function camerasShownAgain(
  hiddenBefore: ReadonlySet<string>,
  hiddenNow: ReadonlySet<string>,
): string[] {
  return [...hiddenBefore].filter((camera) => !hiddenNow.has(camera));
}

/**
 * Whether every camera on screen has loaded (`loaded` holds their positions
 * in `cameras`). Hidden cameras do not load (preload="none"), so they are not
 * waited for.
 */
export function shownCamerasLoaded(
  cameras: ReadonlyArray<Pick<VideoInfo, "filename">>,
  loaded: ReadonlySet<number>,
  hidden: ReadonlySet<string>,
): boolean {
  return cameras.every(
    (camera, index) => loaded.has(index) || hidden.has(camera.filename),
  );
}
