"use client";

import React, { useEffect, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { useTime } from "../context/time-context";
import { useHiddenList } from "../context/viewer-preferences-context";
import { LuMaximize2, LuMinimize2, LuX } from "react-icons/lu";
import type { VideoInfo } from "@/types";
import { proxyHfUrl } from "@/utils/auth";
import {
  CAMERA_MAX_HEIGHT,
  cameraAspect,
  cameraBoxLayout,
  cameraRoom,
  cameraRowWidths,
  commonNamePrefix,
  watchEpisodeColumn,
} from "@/lib/camera-row";
import { HiddenVideosMenu } from "./hidden-videos-menu";
import { VideoOverlayCanvas } from "./video-overlay-canvas";
import { ColormappedVideo } from "./colormapped-video";
import {
  camerasShownAgain,
  episodeTimeOfVideo,
  shownCamerasLoaded,
  videoTimeForEpisode,
} from "@/lib/video-sync";
import {
  SAME_MOMENT_SECONDS,
  releaseDetachedVideo,
  unloadShownVideo,
} from "@/lib/video-release";

const THRESHOLDS = {
  VIDEO_SEGMENT_BOUNDARY: 0.05,
};

const VIDEO_READY_TIMEOUT_MS = 10_000;

type VideoPlayerProps = {
  videosInfo: VideoInfo[];
  onVideosReady?: () => void;
  autoPlayOnReady?: boolean;
  /** The viewer is leaving this episode: the players give their streams
   *  back at once; false again, they load and return to the clock's moment. */
  released?: boolean;
  /** Each camera key's <video> (the 3D view shows them on its frustums). */
  onVideoElements?: (elements: Record<string, HTMLVideoElement | null>) => void;
  /** "box": the cameras stand beside the 3D view, in a box whose size the
   *  page gives (its lines wrap, and the videos are as large as its height
   *  allows). "row" (default): one line above the playback bar. */
  layout?: "row" | "box";
};

const videoEventCleanup = new WeakMap<HTMLVideoElement, () => void>();

export const SimpleVideosPlayer = ({
  videosInfo,
  onVideosReady,
  autoPlayOnReady = true,
  released = false,
  onVideoElements,
  layout = "row",
}: VideoPlayerProps) => {
  const {
    currentTime,
    seek,
    externalSeekVersion,
    isPlaying,
    setIsPlaying,
    playbackRate,
  } = useTime();
  const videoRefs = useRef<(HTMLVideoElement | null)[]>([]);
  // Mirror videoRefs into state so the absolutely-positioned VQA overlay can
  // re-render with the actual <video> element once it mounts. Using a ref
  // alone means the overlay's first render still sees `null`.
  const [videoEls, setVideoEls] = React.useState<(HTMLVideoElement | null)[]>(
    () => [],
  );
  // Stable ref callbacks per index. If we used inline `(el) => { ... }` here
  // React would re-invoke the callback on every render (the function identity
  // changes), which combined with `setVideoEls` would toggle state on each
  // tick and produce a "Maximum update depth exceeded" loop.
  const videoRefCallbacksRef = useRef<
    ((el: HTMLVideoElement | null) => void)[]
  >([]);
  while (videoRefCallbacksRef.current.length < videosInfo.length) {
    const idx = videoRefCallbacksRef.current.length;
    videoRefCallbacksRef.current.push((el: HTMLVideoElement | null) => {
      // React is done with the element that was in this slot (episode
      // change, page left, shorter camera list): free its streams.
      const previous = videoRefs.current[idx];
      if (previous && previous !== el) releaseDetachedVideo(previous);
      videoRefs.current[idx] = el;
      setVideoEls((prev) => {
        if (prev[idx] === el) return prev;
        const next = prev.slice();
        next[idx] = el;
        return next;
      });
    });
  }
  useEffect(() => {
    onVideoElements?.(
      Object.fromEntries(
        videosInfo.map((info, idx) => [info.filename, videoEls[idx] ?? null]),
      ),
    );
  }, [onVideoElements, videoEls, videosInfo]);
  // Hidden cameras stay hidden while the viewer moves between episodes.
  const [hiddenVideos, setHiddenVideos] = useHiddenList("cameras");
  const [enlargedVideo, setEnlargedVideo] = React.useState<string | null>(null);
  const [videosReady, setVideosReady] = React.useState(false);

  const hiddenSet = React.useMemo(() => new Set(hiddenVideos), [hiddenVideos]);
  // Each camera's width / height once its video has told it.
  const [aspects, setAspects] = React.useState<Record<string, number>>({});
  // The camera row's width and the room under it to the window's bottom
  // (in a box: the part of the box above the playback bar), and the width a
  // scrollbar takes.
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [rowBox, setRowBox] = React.useState<{
    width: number;
    room: number;
    scrollbar: number;
  } | null>(null);
  // A layout effect that runs again when a camera is hidden or enlarged:
  // above a row, the bar of hidden cameras moves it down in the same frame.
  const hiddenCount = hiddenVideos.length;
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const measure = () => {
      const rect = row.getBoundingClientRect();
      // The playback bar (about 74px) and a camera's name line stay clear.
      const room = cameraRoom(row, layout);
      // The box's real width in whole pixels (floor; it has no border). (A
      // column of 30% is a fraction of a pixel wide and clientWidth gives the
      // next whole pixel: a line laid out to that width would wrap.) Not less a
      // scrollbar of its own: it has one only when its layout scrolls, and then
      // the layout leaves the room (below). Read off clientWidth, a scrollbar
      // it showed for a moment (videos laid out for a larger box) would keep
      // the videos 10px narrower.
      const width = Math.floor(rect.width);
      // The episode's column keeps a scrollbar's room for its own
      // (scrollbar-gutter: stable): 10px, or 0 where scrollbars are drawn
      // over the page.
      const episode = row.closest<HTMLElement>(".episode-workspace-main");
      const scrollbar = episode ? episode.offsetWidth - episode.clientWidth : 0;
      setRowBox((box) =>
        box &&
        box.width === width &&
        box.room === room &&
        box.scrollbar === scrollbar
          ? box
          : { width, room, scrollbar },
      );
    };
    measure();
    // Rendered at once, before the browser paints, as the 3D canvas is: the
    // tab bar wrapping to a second line moves the box down, and no frame
    // shows the videos under the playback bar.
    const measureNow = () => flushSync(measure);
    const observer = new ResizeObserver(measureNow);
    observer.observe(row);
    if (row.parentElement) observer.observe(row.parentElement);
    const unwatch = watchEpisodeColumn(row, measureNow);
    return () => {
      observer.disconnect();
      unwatch();
    };
  }, [layout, hiddenCount, enlargedVideo]);
  // Read by the load listeners, which outlive the render that set them up.
  const hiddenRef = useRef(hiddenSet);
  hiddenRef.current = hiddenSet;
  // Set by the videos-ready effect: checks again whether the shown cameras
  // have all loaded (after a camera that was still loading is hidden).
  const recheckReadyRef = useRef<(() => void) | null>(null);

  // The shown cameras' video widths: one common height that fits the row.
  // Worked out again only when the cameras, their shapes or the box change
  // (the player renders with every tick of the clock).
  const rowCameras = React.useMemo(
    () =>
      videosInfo.filter(
        (info) =>
          !hiddenSet.has(info.filename) && enlargedVideo !== info.filename,
      ),
    [videosInfo, hiddenSet, enlargedVideo],
  );
  // The shape a camera is laid out and its <video> drawn at: the one its
  // video told, until then the one info.json records (else 4:3).
  const shapeOf = React.useCallback(
    (info: VideoInfo) => cameraAspect(aspects[info.filename], info.aspect),
    [aspects],
  );
  const rowAspects = React.useMemo(
    () => rowCameras.map(shapeOf),
    [rowCameras, shapeOf],
  );
  const boxLayout = React.useMemo(() => {
    if (!rowBox || layout !== "box") return null;
    const fitted = cameraBoxLayout(rowAspects, rowBox.width, rowBox.room);
    // Too many cameras for the box even at their smallest: it scrolls, and
    // its scrollbar takes its width from the videos.
    return fitted.scrolls && rowBox.scrollbar > 0
      ? {
          ...cameraBoxLayout(
            rowAspects,
            rowBox.width - rowBox.scrollbar,
            rowBox.room,
          ),
          scrolls: true,
        }
      : fitted;
  }, [rowAspects, rowBox, layout]);
  const rowWidths = React.useMemo(
    () =>
      !rowBox
        ? null
        : boxLayout
          ? boxLayout.widths
          : cameraRowWidths(rowAspects, rowBox.width, {
              maxHeight: Math.min(CAMERA_MAX_HEIGHT, rowBox.room),
            }),
    [rowBox, boxLayout, rowAspects],
  );
  // In a box the wells are narrow: a camera's name is shown without the
  // part every camera's name begins with ("observation.images."), so two
  // names do not truncate to the same letters. The whole name is the title.
  const namePrefix =
    layout === "box" ? commonNamePrefix(videosInfo.map((v) => v.filename)) : 0;
  // In a box: the cameras that begin a line (the line break stands before them).
  const lineStartNames = new Set(
    boxLayout?.lineStarts.map((index) => rowCameras[index].filename),
  );
  const tileWidth = (filename: string) => {
    const index = rowCameras.findIndex((info) => info.filename === filename);
    return rowWidths && index >= 0 ? rowWidths[index] + 16 : undefined;
  };

  const firstVisibleIdx = videosInfo.findIndex(
    (video) => !hiddenSet.has(video.filename),
  );

  // Last externalSeekVersion we observed in the sync effect. When the
  // context's version moves past this, an external seek happened and we
  // need to drive every video to the new position.
  const lastSeekVersionRef = useRef(externalSeekVersion);
  const autoPlayRef = useRef(autoPlayOnReady);
  autoPlayRef.current = autoPlayOnReady;
  const currentTimeRef = useRef(currentTime);
  currentTimeRef.current = currentTime;

  // Mirror firstVisibleIdx into a ref so the videos-ready effect doesn't have
  // to depend on it. If it did, hiding the first camera would tear the whole
  // effect down and back up, re-attaching `canplaythrough` listeners that
  // never re-fire (the videos are already loaded), leaving readyCount stuck
  // at 0 until the 10s timeout — at which point markReady forces play even
  // if the user paused.
  const firstVisibleIdxRef = useRef(firstVisibleIdx);
  useEffect(() => {
    firstVisibleIdxRef.current = firstVisibleIdx;
  }, [firstVisibleIdx]);

  // The viewer is leaving the episode: a camera whose <source> was just taken
  // out holds its stream until load() runs. A layout effect, so the streams
  // are given back before the loader's effect requests the next episode.
  // Hiding a camera releases nothing: its <source> stays (see the render).
  useLayoutEffect(() => {
    if (!released) return;
    videoRefs.current.forEach((video, idx) => {
      if (video && videosInfo[idx]) unloadShownVideo(video);
    });
  }, [released, videosInfo]);

  // Mirror onVideosReady into a ref for the same reason. Parents typically pass
  // an inline arrow (`onVideosReady={() => setVideosReady(true)}`) which gets a
  // new identity every render. Included in the videos-ready effect's deps, it
  // would make that effect tear down + set up on every parent render. The setup
  // branch would then run `queueMicrotask(handleLoadedData)` for every
  // already-loaded video (true after the first load), seeking each back to
  // segmentStart — the videos would stay pinned on their first frame.
  const onVideosReadyRef = useRef(onVideosReady);
  useEffect(() => {
    onVideosReadyRef.current = onVideosReady;
  }, [onVideosReady]);

  // Initialize video refs array
  useEffect(() => {
    videoRefs.current = videoRefs.current.slice(0, videosInfo.length);
  }, [videosInfo.length]);

  // Handle videos ready — with a timeout fallback so the UI never hangs
  // if a video fails to reach canplaythrough (e.g. network stall). Hidden
  // cameras do not load (preload="none"), so only the shown ones count.
  useEffect(() => {
    const loaded = new Set<number>();
    let resolved = false;

    const markReady = () => {
      if (resolved) return;
      resolved = true;
      setVideosReady(true);
      onVideosReadyRef.current?.();
      if (autoPlayRef.current) setIsPlaying(true);
    };

    const recheckReady = () => {
      if (shownCamerasLoaded(videosInfo, loaded, hiddenRef.current))
        markReady();
    };
    recheckReadyRef.current = recheckReady;
    const checkReady = (index: number) => {
      loaded.add(index);
      recheckReady();
    };

    const timeout = setTimeout(markReady, VIDEO_READY_TIMEOUT_MS);

    // Coordinated loop reset — when the primary video hits its segment end (or
    // natural end), seek every camera to its own segmentStart in a single
    // synchronous burst. Bumping externalSeekVersion for the others instead
    // would schedule their seeks via a React render and leave an 80ms
    // (throttled) gap where the primary plays fresh frames while the others
    // still show the segment-end frame; here the gap is microseconds.
    const loopAllVideos = () => {
      videoRefs.current.forEach((other, otherIdx) => {
        if (!other) return;
        const otherInfo = videosInfo[otherIdx];
        // Hidden cameras are not moved (a seek would fetch their data);
        // shown again, they are put at the others' moment.
        if (!otherInfo || hiddenRef.current.has(otherInfo.filename)) return;
        other.currentTime = otherInfo.segmentStart ?? 0;
      });
      // Update the slider as a status report — don't bump externalSeekVersion
      // since we already drove every video to its target.
      seek(0, "video");
    };

    videoRefs.current.forEach((video, index) => {
      if (!video) return;
      const info = videosInfo[index];
      const ready = () => checkReady(index);

      // One timeupdate handler per video covers both jobs:
      // (a) loop-reset on segmented videos at segment-end
      // (b) reporting the primary video's currentTime back to the context
      const handleTimeUpdate = () => {
        // A released camera reports position 0 once (load() resets it):
        // that is not the episode's time and must not move the clock.
        if (video.readyState === HTMLMediaElement.HAVE_NOTHING) return;
        if (info.isSegmented) {
          const segmentEnd = info.segmentEnd ?? video.duration;
          const segmentStart = info.segmentStart ?? 0;
          if (
            video.currentTime >=
            segmentEnd - THRESHOLDS.VIDEO_SEGMENT_BOUNDARY
          ) {
            // Primary drives the coordinated loop. Non-primary cameras
            // that race ahead just snap to segmentStart and wait — the
            // primary's next loop will re-align everyone.
            if (index === firstVisibleIdxRef.current) {
              loopAllVideos();
            } else {
              video.currentTime = segmentStart;
            }
            return;
          }
        }
        if (index === firstVisibleIdxRef.current) {
          seek(episodeTimeOfVideo(info, video.currentTime), "video");
        }
      };

      // For segmented videos, snap into the segment when play() is called
      // — covers the case where the user paused outside the segment range.
      const handlePlay = info.isSegmented
        ? () => {
            const segmentStart = info.segmentStart ?? 0;
            const segmentEnd = info.segmentEnd ?? video.duration;
            if (
              video.currentTime < segmentStart - SAME_MOMENT_SECONDS ||
              video.currentTime >= segmentEnd
            ) {
              video.currentTime = segmentStart;
            }
          }
        : null;

      // Loaded, a camera starts at the clock's moment: the episode start
      // when the cameras open together, the others' moment when it loads
      // later (shown again after the episode opened with it hidden).
      const seekToClock = () => {
        const target = videoTimeForEpisode(info, currentTimeRef.current);
        if (Math.abs(video.currentTime - target) > SAME_MOMENT_SECONDS)
          video.currentTime = target;
      };
      const handleLoadedData = () => {
        seekToClock();
        if (info.isSegmented) ready();
      };

      const handleEnded = info.isSegmented
        ? null
        : () => {
            // Same coordinated loop strategy for non-segmented videos at
            // their natural end — primary drives, others wait for primary
            // to align them.
            if (index === firstVisibleIdxRef.current) {
              loopAllVideos();
            } else {
              video.currentTime = 0;
            }
          };

      video.addEventListener("timeupdate", handleTimeUpdate);
      if (handlePlay) video.addEventListener("play", handlePlay);
      if (handleEnded) video.addEventListener("ended", handleEnded);

      // Always listening: a camera that was released and loads again fires
      // these again. The seek goes out as soon as the file's index is known,
      // before a frame of another episode is decoded.
      video.addEventListener("loadedmetadata", seekToClock);
      video.addEventListener("loadeddata", handleLoadedData);
      // Already-loaded videos (cached or fast network) will never re-fire
      // canplaythrough / loadeddata after we attach the listener — so check
      // readyState synchronously and mark ready in a microtask. Without this,
      // checkReady wouldn't be called and only the 10s fallback timeout would
      // eventually unfreeze the UI.
      if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        if (info.isSegmented) queueMicrotask(handleLoadedData);
      } else if (video.readyState >= HTMLMediaElement.HAVE_METADATA) {
        queueMicrotask(seekToClock);
      }
      if (!info.isSegmented) {
        if (video.readyState >= HTMLMediaElement.HAVE_ENOUGH_DATA) {
          queueMicrotask(ready);
        } else {
          video.addEventListener("canplaythrough", ready, { once: true });
        }
      }

      videoEventCleanup.set(video, () => {
        video.removeEventListener("timeupdate", handleTimeUpdate);
        if (handlePlay) video.removeEventListener("play", handlePlay);
        video.removeEventListener("loadedmetadata", seekToClock);
        video.removeEventListener("loadeddata", handleLoadedData);
        if (handleEnded) video.removeEventListener("ended", handleEnded);
        video.removeEventListener("canplaythrough", ready);
      });
    });

    return () => {
      recheckReadyRef.current = null;
      clearTimeout(timeout);
      videoRefs.current.forEach((video) => {
        if (!video) return;
        const cleanup = videoEventCleanup.get(video);
        if (cleanup) {
          cleanup();
          videoEventCleanup.delete(video);
        }
      });
    };
    // firstVisibleIdx intentionally omitted — we read it via ref so hiding
    // the first camera doesn't reset readiness (see the comment near
    // firstVisibleIdxRef above).
    // onVideosReady intentionally omitted — read via onVideosReadyRef so
    // an inline parent prop doesn't tear this effect down on every render.
  }, [videosInfo, setIsPlaying, seek]);

  // Hiding the last shown camera that was still loading starts the others
  // now rather than at the 10 s fallback.
  useEffect(() => {
    recheckReadyRef.current?.();
  }, [hiddenSet]);

  // Playback speed applies to every camera, mounted now or later (videoEls
  // changes as elements mount). The element keeps the rate across seeks.
  useEffect(() => {
    videoEls.forEach((video) => {
      if (video && video.playbackRate !== playbackRate) {
        video.playbackRate = playbackRate;
      }
    });
  }, [playbackRate, videoEls]);

  // A hidden camera stays mounted (paused, out of sight, not downloading) so
  // its listeners keep working; shown again, it starts at the moment the
  // other cameras show instead of where it was hidden (one that never loaded
  // starts loading and joins them when its data arrives).
  const hiddenBeforeRef = useRef(hiddenSet);
  useEffect(() => {
    const hiddenBefore = hiddenBeforeRef.current;
    hiddenBeforeRef.current = hiddenSet;
    if (!videosReady) return;
    const shown = new Set(camerasShownAgain(hiddenBefore, hiddenSet));
    if (!shown.size) return;
    const referenceIdx = videosInfo.findIndex(
      (info, idx) =>
        videoRefs.current[idx] &&
        !hiddenBefore.has(info.filename) &&
        !hiddenSet.has(info.filename),
    );
    const reference = videoRefs.current[referenceIdx];
    const episodeTime = reference
      ? episodeTimeOfVideo(videosInfo[referenceIdx], reference.currentTime)
      : currentTimeRef.current;
    videoRefs.current.forEach((video, idx) => {
      const info = videosInfo[idx];
      if (video && info && shown.has(info.filename))
        video.currentTime = videoTimeForEpisode(info, episodeTime);
    });
  }, [hiddenSet, videosInfo, videosReady]);

  // Play or pause the shown cameras; hidden ones stay paused. Released
  // cameras have nothing to play until their <source> is back.
  useEffect(() => {
    if (!videosReady || released) return;

    videoRefs.current.forEach((video, idx) => {
      if (!video) return;
      if (hiddenSet.has(videosInfo[idx].filename)) {
        video.pause();
        return;
      }
      if (isPlaying) {
        video.play().catch((e) => {
          if (e.name !== "AbortError") {
            console.error("Error playing video");
          }
        });
      } else {
        video.pause();
      }
    });
  }, [isPlaying, videosReady, hiddenSet, videosInfo, released]);

  // Drive every video to currentTime on external seeks (slider drag, chart
  // click, loop reset). The version tells a seek, not the size of a time jump:
  // a network stall can also produce a >0.3s timeupdate jump, and taking it for
  // a user seek would make every camera re-seek, which itself stalls them in a
  // feedback spiral.
  useEffect(() => {
    if (!videosReady) return;
    if (externalSeekVersion === lastSeekVersionRef.current) return;
    lastSeekVersionRef.current = externalSeekVersion;

    videoRefs.current.forEach((video, index) => {
      if (!video) return;
      if (hiddenSet.has(videosInfo[index].filename)) return;

      const info = videosInfo[index];
      const targetTime = videoTimeForEpisode(info, currentTime);

      // An explicit seek is a command, including one-frame (< 0.2s) steps.
      // Tolerance is appropriate for drift, not user-selected exact frames.
      if (video.currentTime !== targetTime) {
        video.currentTime = targetTime;
      }
    });
  }, [externalSeekVersion, currentTime, videosInfo, videosReady, hiddenSet]);

  return (
    <>
      {/* Hidden videos menu (beside the 3D view it is in the 3D panel's
          header: here it would take height from the box) */}
      {layout === "row" && <HiddenVideosMenu className="relative mb-4" />}

      {/* Videos. In a box: the lines are the layout's (a break element
          stands between them and is their 12px gap), centred; the box ends
          above the playback bar and scrolls only when its layout says the
          cameras do not fit even at their smallest. Else it clips: videos
          laid out for a larger box (for the moment before they are measured
          again) never give it a scrollbar. */}
      <div
        ref={rowRef}
        className={`flex flex-wrap items-start gap-x-2 ${
          layout === "box"
            ? `min-h-0 flex-1 content-start justify-center ${
                boxLayout?.scrolls ? "overflow-y-auto" : "overflow-hidden"
              }`
            : "gap-y-3"
        }`}
        style={
          layout === "box" && rowBox
            ? { maxHeight: Math.max(0, rowBox.room) }
            : undefined
        }
      >
        {videosInfo.flatMap((info, idx) => {
          const isHidden = hiddenSet.has(info.filename);
          const isEnlarged = !isHidden && enlargedVideo === info.filename;
          // No <source>: nothing to download. React puts it back when the
          // viewer stays on this episode. A hidden camera keeps its source:
          // unloaded, it would play 60–105 ms behind the others when shown
          // again.
          const attached = !released;

          const well = (
            // The card is the camera's black well (the well's padding and
            // radius are on this box, never on the <video> or its wrapper:
            // the overlay canvas is sized from the video box). Its width
            // comes from the row (cameraRowWidths: one common height, the
            // video at most 384px wide inside the 8px padding), so the
            // cameras share one line above the playback bar.
            // Enlarged, it covers the window in black.
            <div
              key={info.filename}
              hidden={isHidden}
              data-media-well={isEnlarged ? undefined : ""}
              data-enlarged={isEnlarged ? "" : undefined}
              className={`text-[var(--on-media)] ${
                isEnlarged
                  ? "z-40 fixed inset-0 bg-black flex flex-col items-center justify-center"
                  : "max-w-[400px] min-w-0"
              }`}
              style={
                isEnlarged ? undefined : { width: tileWidth(info.filename) }
              }
            >
              {/* Not clipped: the buttons' focus rings reach into the
                  well's padding (the name truncates on its own). */}
              <p className="w-full pb-1.5 pl-1 text-xs text-[var(--on-media)]/80 flex items-center justify-between gap-2">
                <span className="truncate" title={info.filename}>
                  {info.filename.slice(namePrefix)}
                </span>
                <span className="flex gap-0.5 shrink-0">
                  <button
                    title={isEnlarged ? "작게 보기" : "크게 보기"}
                    aria-label={isEnlarged ? "작게 보기" : "크게 보기"}
                    className="inline-grid size-6 place-items-center rounded-md text-[var(--on-media)]/80 hover:text-[var(--on-media)] hover:bg-[var(--on-media)]/15 transition-colors"
                    onClick={() =>
                      setEnlargedVideo(isEnlarged ? null : info.filename)
                    }
                  >
                    {isEnlarged ? (
                      <LuMinimize2 size={14} />
                    ) : (
                      <LuMaximize2 size={14} />
                    )}
                  </button>
                  <button
                    title="영상 숨기기"
                    aria-label="영상 숨기기"
                    className="inline-grid size-6 place-items-center rounded-md text-[var(--on-media)]/80 hover:text-[var(--on-media)] hover:bg-[var(--on-media)]/15 transition-colors disabled:cursor-not-allowed disabled:text-[var(--on-media)]/35 disabled:hover:bg-transparent"
                    onClick={() => {
                      setHiddenVideos((prev) => [...prev, info.filename]);
                      // If the user hid the camera that was enlarged, clear
                      // the enlarged state too — otherwise it stays pointed
                      // at the now-hidden filename and pops back to fullscreen
                      // the moment the user un-hides it.
                      if (enlargedVideo === info.filename) {
                        setEnlargedVideo(null);
                      }
                    }}
                    disabled={
                      videosInfo.filter((v) => !hiddenSet.has(v.filename))
                        .length === 1
                    }
                  >
                    <LuX size={14} />
                  </button>
                </span>
              </p>
              <div className="relative w-full">
                <video
                  ref={videoRefCallbacksRef.current[idx]}
                  className={`w-full object-contain ${
                    isEnlarged ? "max-h-[90vh] max-w-[90vw]" : ""
                  } ${info.isGrayscale ? "opacity-0" : ""}`}
                  // Until the video tells its size, and released (its source
                  // taken out), the shape it is laid out at: not 2:1, a well
                  // too low that grows once it loads.
                  style={{ aspectRatio: `auto ${shapeOf(info)}` }}
                  muted
                  onLoadedMetadata={(event) => {
                    const { videoWidth, videoHeight } = event.currentTarget;
                    if (!videoWidth || !videoHeight) return;
                    const aspect = videoWidth / videoHeight;
                    setAspects((known) =>
                      known[info.filename] === aspect
                        ? known
                        : { ...known, [info.filename]: aspect },
                    );
                  }}
                  // A hidden camera downloads nothing (episodes open with
                  // it hidden too); shown again, "auto" starts its load.
                  preload={isHidden ? "none" : "auto"}
                  crossOrigin="anonymous"
                >
                  {attached && (
                    <source src={proxyHfUrl(info.url)} type="video/mp4" />
                  )}
                  {"이 브라우저는 영상을 재생할 수 없습니다."}
                </video>
                {/* Grayscale feeds: the hidden <video> above still decodes and
                    drives timing; this canvas paints its frames recolored with
                    the viridis colormap. */}
                <ColormappedVideo
                  videoEl={videoEls[idx] ?? null}
                  active={info.isGrayscale && !isHidden}
                  range={info.colormapRange}
                />
                {/* VQA bbox/keypoint overlay. Reads atoms + drawMode from
                    AnnotationsContext; pointer-events fall through when
                    not in draw mode so video controls remain usable. */}
                <VideoOverlayCanvas
                  videoEl={videoEls[idx] ?? null}
                  cameraKey={info.filename}
                />
              </div>
            </div>
          );
          // One flat list: the wells keep their keys and their place among
          // the row's children, so a line break coming or going leaves every
          // <video> mounted (a nested array would remount them).
          return lineStartNames.has(info.filename)
            ? [
                <div
                  key={`break:${info.filename}`}
                  className="h-3 basis-full"
                  aria-hidden="true"
                />,
                well,
              ]
            : [well];
        })}
      </div>
    </>
  );
};

export default SimpleVideosPlayer;
