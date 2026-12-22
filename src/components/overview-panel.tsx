"use client";

import React, { useState, useEffect, useRef, useCallback } from "react";
import type {
  EpisodeFrameInfo,
  EpisodeFramesData,
} from "@/app/[org]/[dataset]/[episode]/fetch-data";
import { useFlaggedEpisodes } from "@/context/flagged-episodes-context";
import { AnalysisLoadError } from "./analysis-load-error";
import { FlagIcon } from "./flag-buttons";

const PAGE_SIZE = 48;
// A thumbnail opens its video within this distance of the screen and closes
// it beyond the far one; the gap keeps a scroll near the edge from reopening.
export const OPEN_VIDEO_MARGIN = "200px";
export const CLOSE_VIDEO_MARGIN = "1200px";
// The viewer's workspace, which the thumbnails scroll in (not the page).
export const THUMBNAIL_SCROLL_AREA = ".episode-workspace-main";

/**
 * The server's JPEG of the frame the thumbnail's video would show (its first
 * frame, or the last one), or null when only the browser can decode the video
 * (a Hugging Face dataset).
 */
export function frameThumbnailSrc(
  info: Pick<
    EpisodeFrameInfo,
    "thumbnailUrl" | "firstFrameTime" | "lastFrameTime"
  >,
  showLast: boolean,
): string | null {
  if (!info.thumbnailUrl) return null;
  const at = showLast ? info.lastFrameTime : info.firstFrameTime;
  return at === null
    ? `${info.thumbnailUrl}?last=true`
    : `${info.thumbnailUrl}?t=${encodeURIComponent(String(at))}`;
}

/** Stops a thumbnail video's download and frees its decoder right away. */
export function releaseVideo(
  video: Pick<HTMLVideoElement, "removeAttribute" | "load">,
) {
  video.removeAttribute("src");
  video.load();
}

/**
 * Calls `setInView(true)` when `el` comes within OPEN_VIDEO_MARGIN of the
 * visible part of its scroll area and `setInView(false)` once it is beyond
 * CLOSE_VIDEO_MARGIN; returns the cleanup.
 *
 * The margins widen only the observer's root. With the page as the root, the
 * workspace that scrolls the thumbnails would cut them off at its own edge
 * with no margin at all, so the workspace is the root when there is one.
 */
export function watchThumbnailDistance(
  el: Element,
  setInView: (inView: boolean) => void,
  Observer: typeof IntersectionObserver = IntersectionObserver,
): () => void {
  const root = el.closest(THUMBNAIL_SCROLL_AREA);
  const latest = (entries: IntersectionObserverEntry[]) =>
    entries[entries.length - 1];
  const near = new Observer(
    (entries) => {
      if (latest(entries)?.isIntersecting) setInView(true);
    },
    { root, rootMargin: OPEN_VIDEO_MARGIN },
  );
  const far = new Observer(
    (entries) => {
      const entry = latest(entries);
      if (entry && !entry.isIntersecting) setInView(false);
    },
    { root, rootMargin: CLOSE_VIDEO_MARGIN },
  );
  near.observe(el);
  far.observe(el);
  return () => {
    near.disconnect();
    far.disconnect();
  };
}

function FrameThumbnail({
  info,
  showLast,
}: {
  info: EpisodeFrameInfo;
  showLast: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [inView, setInView] = useState(false);
  // A registered dataset's thumbnail is a server JPEG: no <video>, no range
  // request into the shared v3 file. One that fails (thumbnails switched off,
  // a frame the server cannot decode) falls back to the video.
  const [imageFailed, setImageFailed] = useState(false);
  const imageSrc = imageFailed ? null : frameThumbnailSrc(info, showLast);

  // Only thumbnails near the screen hold a video; scrolled far away (or off
  // the page) they give it back, so a long scroll does not pile them up.
  const usesVideo = imageSrc === null;
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !usesVideo) return;
    return watchThumbnailDistance(el, setInView);
  }, [usesVideo]);

  // A closed video (scrolled away, or the thumbnail gone) is let go at once
  // rather than when the browser collects it.
  useEffect(() => {
    const video = videoRef.current;
    if (!inView || !video) return;
    return () => releaseVideo(video);
  }, [inView]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !inView) return;

    const seek = () => {
      if (showLast) {
        video.currentTime =
          info.lastFrameTime ?? Math.max(0, video.duration - 0.05);
      } else {
        video.currentTime = info.firstFrameTime;
      }
    };

    if (video.readyState >= 1) {
      seek();
    } else {
      video.addEventListener("loadedmetadata", seek, { once: true });
      return () => video.removeEventListener("loadedmetadata", seek);
    }
  }, [inView, showLast, info]);

  const { has, toggle } = useFlaggedEpisodes();
  const isFlagged = has(info.episodeIndex);

  return (
    <div ref={containerRef} className="flex flex-col items-center">
      <div className="w-full aspect-video bg-[var(--surface-1)] rounded-md overflow-hidden relative group">
        {imageSrc !== null ? (
          // eslint-disable-next-line @next/next/no-img-element -- same-origin frame thumbnail
          <img
            src={imageSrc}
            alt={`에피소드 ${info.episodeIndex} ${showLast ? "마지막" : "첫"} 프레임`}
            loading="lazy"
            decoding="async"
            onError={() => setImageFailed(true)}
            className="w-full h-full object-cover"
          />
        ) : inView ? (
          <video
            ref={videoRef}
            src={info.videoUrl}
            preload="metadata"
            muted
            className="w-full h-full object-cover"
          />
        ) : (
          <div className="w-full h-full animate-pulse bg-white/5" />
        )}
        {/* Over the video: a surface pill keeps the Flag colour readable in
            both themes. */}
        <button
          type="button"
          onClick={() => toggle(info.episodeIndex)}
          aria-pressed={isFlagged}
          aria-label={`에피소드 ${info.episodeIndex} 검토 표시 ${isFlagged ? "해제" : "추가"}`}
          className={`absolute top-1 right-1 inline-grid size-6 place-items-center rounded-md bg-[var(--surface-0)] transition-opacity ${
            isFlagged
              ? "opacity-100 text-flag"
              : "opacity-0 group-hover:opacity-100 focus-visible:opacity-100 text-[var(--text-muted)] hover:text-flag"
          }`}
          title={isFlagged ? "검토 표시 해제" : "검토 표시"}
        >
          <FlagIcon size={14} filled={isFlagged} />
        </button>
      </div>
      <p
        className={`text-xs mt-1 tabular-nums ${
          isFlagged
            ? "rounded-md bg-[var(--surface-0)] px-1 text-flag"
            : "text-[var(--on-glass-2)]"
        }`}
      >
        에피소드 {info.episodeIndex}
        {isFlagged ? " ⚑" : ""}
      </p>
    </div>
  );
}

/**
 * Shows only the flagged episodes' frames. Same Flag colour (--flag) and
 * name as the episode list's filter (⚑ 검토 표시 · N). It sits on the wash,
 * so in both states it is a surface pill: the text sits on --surface-0, and
 * a --surface-0 rim outside the edge (Flag when pressed, --border-input when
 * not) gives that edge the same ground on both sides at every wash point.
 */
export function FlaggedOnlyToggle({
  count,
  pressed,
  onToggle,
}: {
  count: number;
  pressed: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={pressed}
      title="검토 표시한 에피소드만 보기"
      className={`text-xs min-h-8 px-2.5 rounded-md transition-colors flex items-center gap-1.5 ${
        pressed
          ? "border border-flag bg-[var(--surface-0)] text-flag shadow-[0_0_0_1px_var(--surface-0)]"
          : "border border-[var(--border-input)] bg-[var(--surface-0)] text-[var(--text-muted)] hover:text-[var(--text-primary)] shadow-[0_0_0_1px_var(--surface-0)]"
      }`}
    >
      <FlagIcon size={12} filled={pressed} />
      검토 표시 · {count}
    </button>
  );
}

interface OverviewPanelProps {
  data: EpisodeFramesData | null;
  loading: boolean;
  /** Why the frame list could not be read; null when it was. */
  error?: string | null;
  onRetry?: () => void;
  flaggedOnly?: boolean;
  onFlaggedOnlyChange?: (v: boolean) => void;
}

export default function OverviewPanel({
  data,
  loading,
  error = null,
  onRetry,
  flaggedOnly = false,
  onFlaggedOnlyChange,
}: OverviewPanelProps) {
  const { flagged, count: flagCount } = useFlaggedEpisodes();
  const [selectedCamera, setSelectedCamera] = useState<string>("");
  const [showLast, setShowLast] = useState(false);
  const [page, setPage] = useState(0);

  // Auto-select first camera when data arrives
  useEffect(() => {
    if (data && data.cameras.length > 0 && !selectedCamera) {
      setSelectedCamera(data.cameras[0]);
    }
  }, [data, selectedCamera]);

  const handleCameraChange = useCallback(
    (e: React.ChangeEvent<HTMLSelectElement>) => {
      setSelectedCamera(e.target.value);
      setPage(0);
    },
    [],
  );

  if (error && !loading) {
    return (
      <div className="max-w-3xl mx-auto py-6">
        <AnalysisLoadError
          label="프레임 개요"
          message={error}
          onRetry={onRetry}
        />
      </div>
    );
  }

  if (loading || !data) {
    return (
      <div className="flex items-center gap-2 text-[var(--on-glass-2)] text-sm py-12 justify-center">
        <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24" fill="none">
          <circle
            className="opacity-25"
            cx="12"
            cy="12"
            r="10"
            stroke="currentColor"
            strokeWidth="4"
          />
          <path
            className="opacity-75"
            fill="currentColor"
            d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
          />
        </svg>
        에피소드 프레임을 불러오는 중…
      </div>
    );
  }

  const allFrames = data.framesByCamera[selectedCamera] ?? [];
  const frames = flaggedOnly
    ? allFrames.filter((f) => flagged.has(f.episodeIndex))
    : allFrames;

  if (frames.length === 0) {
    return (
      <div className="text-center py-8 space-y-2">
        <p className="text-[var(--on-glass-2)] italic">
          {flaggedOnly
            ? "보여 줄 검토 표시 에피소드가 없습니다."
            : "보여 줄 에피소드 프레임이 없습니다."}
        </p>
        {flaggedOnly && onFlaggedOnlyChange && (
          <button
            type="button"
            onClick={() => onFlaggedOnlyChange(false)}
            className="text-xs text-cyan-300 hover:text-cyan-200 underline"
          >
            모든 에피소드 보기
          </button>
        )}
      </div>
    );
  }

  const totalPages = Math.ceil(frames.length / PAGE_SIZE);
  const pageFrames = frames.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  return (
    <div className="max-w-7xl mx-auto py-6 space-y-5">
      {/* Text on the viewer's ground takes the wash inks (--on-glass*):
          muted, faint and the Flag colour fall below 4.5:1 on the light wash. */}
      <p className="text-sm text-[var(--on-glass-2)]">
        첫 프레임과 마지막 프레임을 훑어보며 끝 상태가 잘못되었거나 이상한
        에피소드를 찾습니다. 섬네일에 마우스를 올리고 깃발 아이콘을 누르면
        결과가 잘못된 에피소드에 검토 표시를 합니다.
      </p>

      {/* Controls row */}
      <div className="flex items-center justify-between flex-wrap gap-4">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-4">
          {/* Camera selector */}
          {data.cameras.length > 1 && (
            <select
              value={selectedCamera}
              onChange={handleCameraChange}
              aria-label="카메라"
              className="workbench-input"
            >
              {data.cameras.map((cam) => (
                <option key={cam} value={cam}>
                  {cam}
                </option>
              ))}
            </select>
          )}

          {flagCount > 0 && onFlaggedOnlyChange && (
            <FlaggedOnlyToggle
              count={flagCount}
              pressed={flaggedOnly}
              onToggle={() => {
                onFlaggedOnlyChange(!flaggedOnly);
                setPage(0);
              }}
            />
          )}

          {/* First / Last toggle */}
          <div className="flex items-center gap-3">
            <span
              className={`text-sm ${!showLast ? "text-slate-100 font-medium" : "text-[var(--on-glass-2)]"}`}
            >
              첫 프레임
            </span>
            <button
              type="button"
              onClick={() => setShowLast((v) => !v)}
              className={`episode-switch relative inline-flex items-center w-9 h-5 rounded-full transition-colors shrink-0 ${showLast ? "bg-cyan-500" : "bg-[var(--border-input)]"}`}
              aria-label="첫 프레임 / 마지막 프레임 전환"
            >
              <span
                className={`inline-block w-3.5 h-3.5 bg-[var(--on-primary)] rounded-full transition-transform ${showLast ? "translate-x-[18px]" : "translate-x-[3px]"}`}
              />
            </button>
            <span
              className={`text-sm ${showLast ? "text-slate-100 font-medium" : "text-[var(--on-glass-2)]"}`}
            >
              마지막 프레임
            </span>
          </div>
        </div>

        {/* Pagination */}
        {totalPages > 1 && (
          <div className="flex items-center gap-2 text-sm text-[var(--on-glass-2)]">
            <button
              type="button"
              disabled={page === 0}
              onClick={() => setPage((p) => p - 1)}
              className="workbench-button"
            >
              ← 이전
            </button>
            <span className="tabular-nums">
              {page + 1} / {totalPages}
            </span>
            <button
              type="button"
              disabled={page === totalPages - 1}
              onClick={() => setPage((p) => p + 1)}
              className="workbench-button"
            >
              다음 →
            </button>
          </div>
        )}
      </div>

      {/* Adaptive grid — only current page's thumbnails are mounted */}
      <div
        className="grid gap-3"
        style={{ gridTemplateColumns: "repeat(auto-fill, minmax(140px, 1fr))" }}
      >
        {pageFrames.map((info) => (
          <FrameThumbnail
            key={`${selectedCamera}-${info.episodeIndex}`}
            info={info}
            showLast={showLast}
          />
        ))}
      </div>
    </div>
  );
}
