"use client";

import { LuChevronLeft, LuChevronRight } from "react-icons/lu";
import { adjacentHintFrame } from "@/lib/segmentation-draft";
import { Hint } from "../hint";

/** Hint frames of one object on this video. */
export type TimelineHints = {
  objectId: number;
  name: string;
  frames: number[];
  /** The object being edited (drawn in the accent colour). */
  current: boolean;
};

type Props = {
  frameIndex: number;
  maxFrame: number;
  setFrameIndex: (frame: number) => void;
  hints?: TimelineHints[];
};

/** The stepping group above the frame: where in time, and the slider. */
export function FrameTimeline({
  frameIndex,
  maxFrame,
  setFrameIndex,
  hints = [],
}: Props) {
  const go = (frame: number) =>
    setFrameIndex(Math.min(maxFrame, Math.max(0, frame)));
  // Hint steps follow the object being edited, else every object.
  const own = hints.find((item) => item.current)?.frames ?? [];
  const stepFrames = own.length
    ? own
    : [...new Set(hints.flatMap((item) => item.frames))];
  const previousHint = adjacentHintFrame(stepFrames, frameIndex, -1);
  const nextHint = adjacentHintFrame(stepFrames, frameIndex, 1);
  // A frame with hints of several objects draws a tick for each; the first
  // one takes the pointer (they all go to that frame).
  const drawn = new Set<number>();
  const ticks = hints.flatMap((item) =>
    item.frames.map((frame) => {
      const repeat = drawn.has(frame);
      drawn.add(frame);
      return { item, frame, repeat };
    }),
  );
  const step = (label: string, delta: number, title: string) => (
    <button
      key={label}
      type="button"
      className="segmentation-timeline__step"
      aria-label={title}
      title={title}
      disabled={delta < 0 ? frameIndex <= 0 : frameIndex >= maxFrame}
      onClick={() => go(frameIndex + delta)}
    >
      {label}
    </button>
  );
  return (
    <div className="segmentation-timeline">
      <div className="segmentation-timeline__controls">
        <strong className="segmentation-timeline__label">프레임</strong>
        <Hint label="단축키와 눈금 설명">
          ←/→ 1프레임 · Shift+←/→ 10프레임 · Ctrl+Z 되돌리기 (프레임 그림을 누른
          뒤)
          {hints.some((item) => item.frames.length)
            ? " · 눈금: 힌트를 넣은 프레임 (편집 중인 객체는 강조)"
            : ""}
        </Hint>
        <button
          type="button"
          className="segmentation-timeline__step"
          disabled={previousHint === null}
          title={
            previousHint === null
              ? "앞쪽에 힌트를 넣은 프레임이 없습니다"
              : `힌트 프레임 ${previousHint}`
          }
          onClick={() => previousHint !== null && go(previousHint)}
        >
          {/* Chevrons are drawn; the names keep their arrows. */}
          <LuChevronLeft aria-hidden />
          <span className="sr-only">◀ </span>
          힌트
        </button>
        {step("−10", -10, "이전 10프레임")}
        {step("−1", -1, "이전 프레임")}
        <label
          className="segmentation-timeline__field"
          title="점·박스·브러시는 선택한 프레임에 기록되고, 같은 객체를 보정하면 그 객체를 다시 추적합니다."
        >
          {/* The group's label above says 프레임; the field keeps its name. */}
          <span className="sr-only">프레임</span>
          <input
            className="workbench-input"
            type="number"
            min={0}
            max={maxFrame}
            value={frameIndex}
            onChange={(event) => go(Number(event.target.value))}
          />
          <span>/ {maxFrame}</span>
        </label>
        {step("+1", 1, "다음 프레임")}
        {step("+10", 10, "다음 10프레임")}
        <button
          type="button"
          className="segmentation-timeline__step"
          disabled={nextHint === null}
          title={
            nextHint === null
              ? "뒤쪽에 힌트를 넣은 프레임이 없습니다"
              : `힌트 프레임 ${nextHint}`
          }
          onClick={() => nextHint !== null && go(nextHint)}
        >
          힌트
          <span className="sr-only"> ▶</span>
          <LuChevronRight aria-hidden />
        </button>
      </div>
      <input
        className="segmentation-range"
        aria-label="프레임 타임라인"
        type="range"
        min={0}
        max={maxFrame}
        value={frameIndex}
        onChange={(event) => go(Number(event.target.value))}
      />
      {hints.some((item) => item.frames.length) && (
        <div className="segmentation-timeline__ticks" aria-label="힌트 프레임">
          {ticks.map(({ item, frame, repeat }) => (
            <button
              key={`${item.objectId}:${frame}`}
              type="button"
              tabIndex={-1}
              className="segmentation-timeline__tick"
              data-current={item.current || undefined}
              data-here={frame === frameIndex || undefined}
              data-repeat={repeat || undefined}
              style={{
                left: `calc(8px + (100% - 16px) * ${maxFrame > 0 ? frame / maxFrame : 0})`,
              }}
              title={`${item.name} · 프레임 ${frame}`}
              aria-label={`${item.name} 힌트 프레임 ${frame}로 이동`}
              onClick={() => go(frame)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
