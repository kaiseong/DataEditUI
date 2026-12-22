"use client";

import React from "react";

interface UrdfPlaybackBarProps {
  frame: number;
  totalFrames: number;
  fps: number;
  playing: boolean;
  onPlayPause: () => void;
  trailEnabled: boolean;
  onTrailToggle: () => void;
  onFrameChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  disabled?: boolean;
}

export default function UrdfPlaybackBar({
  frame,
  totalFrames,
  fps,
  playing,
  onPlayPause,
  trailEnabled,
  onTrailToggle,
  onFrameChange,
  disabled = false,
}: UrdfPlaybackBarProps) {
  const currentTime = totalFrames > 0 ? (frame / fps).toFixed(2) : "0.00";
  const totalTime = (totalFrames / fps).toFixed(2);

  return (
    <div
      className={`flex items-center gap-3 ${disabled ? "opacity-50" : ""}`}
      aria-busy={disabled}
    >
      {/* Play/Pause */}
      <button
        type="button"
        onClick={onPlayPause}
        disabled={disabled}
        title={playing ? "일시정지 (Space)" : "재생 (Space)"}
        aria-label={playing ? "일시정지" : "재생"}
        className="icon-button workbench-button--primary"
      >
        {playing ? (
          <svg width="12" height="14" viewBox="0 0 12 14">
            <rect x="1" y="1" width="3" height="12" fill="currentColor" />
            <rect x="8" y="1" width="3" height="12" fill="currentColor" />
          </svg>
        ) : (
          <svg width="12" height="14" viewBox="0 0 12 14">
            <polygon points="2,1 11,7 2,13" fill="currentColor" />
          </svg>
        )}
      </button>

      {/* Trail toggle */}
      <button
        type="button"
        onClick={onTrailToggle}
        disabled={disabled}
        aria-pressed={trailEnabled}
        className="workbench-button shrink-0"
        title={trailEnabled ? "궤적 숨기기" : "궤적 보이기"}
      >
        궤적
      </button>

      {/* Scrubber */}
      <input
        type="range"
        min={0}
        max={Math.max(totalFrames - 1, 0)}
        value={frame}
        onChange={onFrameChange}
        disabled={disabled}
        aria-label="재생 위치"
        className="episode-seek flex-1 cursor-pointer disabled:cursor-not-allowed"
        style={
          {
            "--seek": `${totalFrames > 1 ? (frame / (totalFrames - 1)) * 100 : 0}%`,
          } as React.CSSProperties
        }
      />
      <span className="text-xs text-slate-400 tabular-nums w-28 text-right shrink-0">
        {currentTime}s / {totalTime}s
      </span>
      <span className="text-xs text-slate-500 tabular-nums w-20 text-right shrink-0">
        F {frame}/{Math.max(totalFrames - 1, 0)}
      </span>

      {/* Keyboard hints */}
      <div className="text-xs text-slate-500 select-none hidden md:flex flex-col gap-y-0.5 ml-2 shrink-0">
        <p>
          <span className="px-1.5 py-0.5 rounded-md border border-[var(--border-strong)] bg-[var(--surface-1)] text-slate-400 text-xs">
            Space
          </span>{" "}
          재생/일시정지
        </p>
        <p>
          <span className="font-mono">↑/↓</span> 이전/다음 에피소드
        </p>
      </div>
    </div>
  );
}
