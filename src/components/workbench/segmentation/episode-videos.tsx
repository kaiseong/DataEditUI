"use client";

import { useEffect, useRef, useState, type RefObject } from "react";
import {
  RENDER_MODE_LABEL,
  segmentationArtifactUrl,
  type SegmentationPreviewResult,
} from "@/lib/segmentation-api";
import { cameraLabel, type SegmentationDraft } from "@/lib/segmentation-draft";
import {
  linkVideos,
  overlayLabels,
  seekVideoToFrame,
  videoFrameAt,
  videoFrameTime,
  type ReviewOverlay,
} from "./support";

type Props = {
  preview: SegmentationPreviewResult;
  episodeIndex: number;
  videoKey: string;
  renderMode: SegmentationDraft["render_mode"];
  /** Jump the editor to a frame seen while playing, to add or fix an object. */
  onEditFrame?: (frame: number) => void;
  /** Object names for the review overlay labels. */
  objectNames?: Record<number, string>;
  /**
   * A review signal pressed: every result video pauses on its frame (a new
   * `serial` each press, so the same frame twice moves them again).
   */
  seek?: VideoSeek | null;
};

/** Where a review signal sends the result videos. */
export type VideoSeek = { frame: number; serial: number };

/**
 * The 남길/제거 kind colours from the --seg-* tokens (a 2D canvas needs
 * resolved values), so the overlay matches the editor and its legend.
 */
function overlayColors(canvas: HTMLCanvasElement) {
  const style = getComputedStyle(canvas);
  return {
    protect: style.getPropertyValue("--seg-protect").trim() || "#c084fc",
    replace: style.getPropertyValue("--seg-replace").trim() || "#fb7185",
  };
}

/** Draw the tracks' boxes and "name score" labels over the shown video area. */
function drawOverlay(
  canvas: HTMLCanvasElement,
  video: HTMLVideoElement,
  labels: ReturnType<typeof overlayLabels>,
) {
  const ratio = window.devicePixelRatio || 1;
  const width = video.clientWidth;
  const height = video.clientHeight;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const context = canvas.getContext("2d");
  if (!context) return;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  if (!video.videoWidth || !video.videoHeight) return;
  // <video> letterboxes its picture (object-fit: contain).
  const scale = Math.min(width / video.videoWidth, height / video.videoHeight);
  const shownWidth = video.videoWidth * scale;
  const shownHeight = video.videoHeight * scale;
  const left = (width - shownWidth) / 2;
  const top = (height - shownHeight) / 2;
  if (!labels.length) return;
  const colors = overlayColors(canvas);
  context.font = "12px sans-serif";
  context.lineWidth = 2;
  for (const label of labels) {
    const color = colors[label.target ?? "protect"];
    const [x, y, w, h] = label.box;
    const bx = left + x * shownWidth;
    const by = top + y * shownHeight;
    context.strokeStyle = color;
    context.strokeRect(bx, by, w * shownWidth, h * shownHeight);
    const textWidth = context.measureText(label.text).width + 8;
    const ty = Math.max(top, by - 18);
    context.fillStyle = "rgba(2, 6, 23, 0.8)";
    context.fillRect(bx, ty, textWidth, 18);
    context.fillStyle = color;
    context.fillText(label.text, bx + 4, ty + 13);
  }
}

/**
 * A result video that shows which episode frame is on screen while it plays,
 * with one-frame steps (they pause it).
 */
function FrameVideo({
  src,
  className,
  frameCount,
  onEditFrame,
  overlay = null,
  objectNames,
  videoRef,
}: {
  src: string;
  className: string;
  frameCount: number;
  onEditFrame?: (frame: number) => void;
  overlay?: ReviewOverlay | null;
  objectNames?: Record<number, string>;
  /** The video element, for playing it together with another one. */
  videoRef?: RefObject<HTMLVideoElement | null>;
}) {
  const ownRef = useRef<HTMLVideoElement>(null);
  const ref = videoRef ?? ownRef;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [frame, setFrame] = useState(0);
  const [, setLayout] = useState(0);

  useEffect(() => {
    const video = ref.current;
    if (!video || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setLayout((value) => value + 1));
    observer.observe(video);
    return () => observer.disconnect();
  }, [ref]);

  useEffect(() => {
    const video = ref.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;
    drawOverlay(canvas, video, overlayLabels(overlay, frame, objectNames));
  });

  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const update = () =>
      setFrame(videoFrameAt(video.currentTime, video.duration, frameCount));
    let handle = 0;
    const perFrame = () => {
      update();
      handle = video.requestVideoFrameCallback(perFrame);
    };
    if ("requestVideoFrameCallback" in video) {
      handle = video.requestVideoFrameCallback(perFrame);
    }
    const events = ["timeupdate", "seeked", "loadedmetadata"] as const;
    events.forEach((name) => video.addEventListener(name, update));
    video.addEventListener("loadeddata", update);
    return () => {
      if (handle && "cancelVideoFrameCallback" in video) {
        video.cancelVideoFrameCallback(handle);
      }
      events.forEach((name) => video.removeEventListener(name, update));
      video.removeEventListener("loadeddata", update);
    };
  }, [frameCount, ref]);

  const step = (delta: number) => {
    const video = ref.current;
    if (!video || !(video.duration > 0)) return;
    video.pause();
    const shown = videoFrameAt(video.currentTime, video.duration, frameCount);
    video.currentTime = videoFrameTime(
      shown + delta,
      video.duration,
      frameCount,
    );
  };

  return (
    <>
      {/* The video in its well; the overlay canvas covers the video alone
          (segmentation-workflow.css keeps it inside the well's padding). */}
      <div className="segmentation-video-well relative" data-media-well>
        <video
          ref={ref}
          className={className}
          controls
          muted
          preload="metadata"
          src={src}
        />
        {overlay && (
          <canvas
            ref={canvasRef}
            aria-hidden
            data-review-overlay
            className="pointer-events-none absolute inset-0 h-full w-full"
          />
        )}
      </div>
      {/* The frame-step group under the well. */}
      <div className="segmentation-video-steps">
        <button
          type="button"
          className="segmentation-timeline__step"
          aria-label="이전 프레임"
          title="이전 프레임 (영상 정지)"
          disabled={frame <= 0}
          onClick={() => step(-1)}
        >
          ◀ 1
        </button>
        <span className="tabular" aria-live="off">
          프레임 {frame} / {Math.max(0, frameCount - 1)}
        </span>
        <button
          type="button"
          className="segmentation-timeline__step"
          aria-label="다음 프레임"
          title="다음 프레임 (영상 정지)"
          disabled={frame >= frameCount - 1}
          onClick={() => step(1)}
        >
          1 ▶
        </button>
        {onEditFrame && (
          <button
            type="button"
            className="workbench-button"
            onClick={() => {
              ref.current?.pause();
              onEditFrame(frame);
            }}
          >
            이 프레임에서 객체 수정
          </button>
        )}
      </div>
    </>
  );
}

export function EpisodeVideos({
  preview,
  episodeIndex,
  videoKey,
  renderMode,
  onEditFrame,
  objectNames,
  seek = null,
}: Props) {
  const frameCount = preview.frame_count;
  const [overlay, setOverlay] = useState<ReviewOverlay | null>(null);
  const [showOverlay, setShowOverlay] = useState(true);
  // The source and the result play, pause, move and change speed together
  // unless unlinked (to look at one alone); linking again puts the result
  // where the source is.
  const [linked, setLinked] = useState(true);
  const originalRef = useRef<HTMLVideoElement>(null);
  const compositeRef = useRef<HTMLVideoElement>(null);
  const maskRef = useRef<HTMLVideoElement>(null);

  // Each pressed signal, once: the source, the result and the mask video.
  const seekSerial = seek?.serial;
  const seekFrame = seek?.frame;
  useEffect(() => {
    if (seekSerial === undefined || seekFrame === undefined) return;
    for (const ref of [originalRef, compositeRef, maskRef])
      if (ref.current) seekVideoToFrame(ref.current, seekFrame, frameCount);
  }, [seekSerial, seekFrame, frameCount]);

  useEffect(() => {
    const original = originalRef.current;
    const composite = compositeRef.current;
    if (!linked || !original || !composite) return;
    return linkVideos(original, composite);
  }, [linked, preview.preview_id]);

  useEffect(() => {
    const controller = new AbortController();
    setOverlay(null);
    fetch(segmentationArtifactUrl(preview.preview_id, "overlay.json"), {
      signal: controller.signal,
    })
      .then((response) => (response.ok ? response.json() : null))
      .then((value) => setOverlay(value as ReviewOverlay | null))
      .catch(() => undefined); // older previews have no overlay
    return () => controller.abort();
  }, [preview.preview_id]);
  const shown = showOverlay ? overlay : null;
  return (
    <section className="segmentation-videos" aria-label="에피소드 영상 결과">
      <div className="segmentation-video-toggles">
        <label
          className="segmentation-checkbox"
          title="다시 켜면 작업 영역 영상을 원본 영상의 위치·속도·재생 상태에 맞춥니다."
        >
          <input
            type="checkbox"
            checked={linked}
            onChange={(event) => setLinked(event.target.checked)}
          />{" "}
          원본·작업 영역 영상 함께 재생·이동 (정지하면 같은 프레임)
        </label>
        {overlay && (
          <label className="segmentation-checkbox">
            <input
              type="checkbox"
              checked={showOverlay}
              onChange={(event) => setShowOverlay(event.target.checked)}
            />{" "}
            객체 Box·SAM 신뢰도 표시 (화면 확인용, 내보내기에는 없음)
          </label>
        )}
      </div>
      <div className="segmentation-video-pair">
        <figure>
          <figcaption>
            원본 · Episode {episodeIndex} / {cameraLabel(videoKey)}
          </figcaption>
          <FrameVideo
            className="w-full rounded-lg border border-white/15 bg-black"
            src={segmentationArtifactUrl(preview.preview_id, "original.mp4")}
            frameCount={frameCount}
            onEditFrame={onEditFrame}
            overlay={shown}
            objectNames={objectNames}
            videoRef={originalRef}
          />
        </figure>
        <figure>
          <figcaption data-result>
            작업 영역 · {RENDER_MODE_LABEL[renderMode ?? "black"]}
          </figcaption>
          <FrameVideo
            className="w-full rounded-lg border border-cyan-400/30 bg-black"
            src={segmentationArtifactUrl(preview.preview_id, "composite.mp4")}
            frameCount={frameCount}
            onEditFrame={onEditFrame}
            overlay={shown}
            objectNames={objectNames}
            videoRef={compositeRef}
          />
        </figure>
      </div>
      <details className="segmentation-disclosure segmentation-video-mask">
        <summary>Mask video 보기</summary>
        <div>
          <FrameVideo
            className="w-full rounded-lg border border-white/15 bg-black"
            src={segmentationArtifactUrl(preview.preview_id, "mask.mp4")}
            frameCount={frameCount}
            onEditFrame={onEditFrame}
            videoRef={maskRef}
          />
        </div>
      </details>
    </section>
  );
}
