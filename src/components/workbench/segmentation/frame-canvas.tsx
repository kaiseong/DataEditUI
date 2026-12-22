"use client";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import { LuMinus, LuPlus } from "react-icons/lu";
import type {
  SegmentationCorrection,
  SegmentationPrompt,
  SegmentationTarget,
} from "@/lib/segmentation-api";
import { cameraLabel } from "@/lib/segmentation-draft";
import { badgeAt, candidateAt, chosenAt } from "@/lib/candidate-shapes";
import {
  CandidateBadges,
  CandidateOutlines,
  useBadgeLayout,
  type BadgeKeep,
  type BadgeSpot,
  type CandidateLook,
  type CandidateMark,
  type CandidatePointer,
} from "./candidate-overlay";
import { placesHint } from "./editor-use-pointer";
import { SampleFills, useSampleShapes, type SampleFill } from "./sample-fills";

/** Zoom steps of the frame picture (1 = fit the width). */
export const CANVAS_ZOOM_MIN = 1;
export const CANVAS_ZOOM_MAX = 6;

export function nextCanvasZoom(zoom: number, direction: 1 | -1): number {
  const next = direction > 0 ? zoom * 1.5 : zoom / 1.5;
  return Math.min(
    CANVAS_ZOOM_MAX,
    Math.max(CANVAS_ZOOM_MIN, Math.round(next * 100) / 100),
  );
}

type Props = {
  selectionLoading: boolean;
  /** The requested frame is not on screen yet (the last one may still be). */
  frameLoading: boolean;
  /** Why the selection or frame could not be loaded; offers a retry. */
  loadError: string | null;
  frameSource: string;
  /** Which frame the picture on screen is. */
  shownFrame: number | null;
  setSelectionAttempt: Dispatch<SetStateAction<number>>;
  datasetName: string;
  episodeIndex: number;
  videoKey: string;
  frameIndex: number;
  setFrameAspect: (aspect: number) => void;
  frameAspect: number;
  /** When set, clicks are refused until the user makes the named choice. */
  blockedHint: string | null;
  handlePointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  handlePointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  handlePointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void;
  shownBox: [number, number, number, number] | null | undefined;
  target: SegmentationTarget;
  corrections: SegmentationCorrection[];
  prompt: SegmentationPrompt;
  pointRadius: number;
  /** Hints of the other objects on this frame, drawn faintly (read only). */
  otherPrompts?: SegmentationPrompt[];
  otherCorrections?: SegmentationCorrection[];
  /** The last sample's objects on this frame, filled in their kind's colour. */
  maskFills?: SampleFill[];
  /** Points of the current object can be dragged (point tools while editing). */
  pointsDraggable?: boolean;
  /** A point was grabbed; false refuses the drag. */
  onPointGrab?: (index: number) => boolean;
  /** More controls at the end of the viewing group (the sample button). */
  tools?: ReactNode;
  /**
   * The Instruction candidates of the search shown for this frame: outlined and
   * numbered on it. "choose" (Instruction tab): a press on one chooses it or
   * lets it go (like its check box); a press beside them does nothing (no hint
   * is drawn from this tab while the list shows). "label" (Labeling tab): a
   * press on a badge makes its candidate the target (onPick) and, while one
   * must be picked, a press inside a chosen candidate picks it; every other
   * press draws the current tool's hint.
   */
  candidates?: {
    look: CandidateLook;
    marks: CandidateMark[];
    /** The candidate pointed at (on the frame or in the list). */
    pointed: CandidatePointer;
    /** The pointer on the frame came onto a candidate (or off them). */
    onPoint: (id: string | null) => void;
    onToggle: (id: string) => void;
    /** Labeling: make this candidate the target (choosing it first if needed). */
    onPick: (id: string) => void;
    /** The object is open for editing: pointing and pressing choose. */
    interactive: boolean;
    /**
     * Labeling: a press beside every candidate draws a hint. False while a
     * member must be chosen first: such a press then does nothing. (On the
     * Instruction tab a press beside them never draws.)
     */
    drawsBeside: boolean;
  } | null;
};

// The 남길/제거 kind colours (globals.css tokens, shared with the legend and
// the result-video overlay). Include/exclude is told by +/− and solid/dashed.
const PROTECT = "var(--seg-protect)";
const REPLACE = "var(--seg-replace)";
/** Fill under a 제외 (erase) brush stroke: dark, like a − point. */
const ERASE_FILL = "#020617";

function brushShapes(
  corrections: SegmentationCorrection[],
  frameAspect: number,
  faint: boolean,
) {
  // One frame can hold several strokes of one object and operation (one per
  // brush size), so the stroke's place is part of the key.
  return corrections.flatMap((correction, stroke) =>
    correction.points.map((point, index) => (
      <ellipse
        key={`${faint ? "other" : "own"}-${correction.object_id ?? 1}-${correction.operation}-${stroke}-${point.x}-${point.y}-${index}`}
        cx={point.x * 100}
        cy={point.y * 100}
        rx={correction.radius * 100}
        ry={correction.radius * 100 * frameAspect}
        opacity={faint ? 0.45 : 1}
        fill={
          correction.operation === "erase"
            ? ERASE_FILL
            : correction.target === "protect"
              ? PROTECT
              : REPLACE
        }
        fillOpacity={correction.operation === "erase" ? 0.35 : 0.28}
        stroke={correction.target === "protect" ? PROTECT : REPLACE}
        strokeDasharray={
          correction.operation === "erase" || faint ? "4 3" : undefined
        }
        strokeWidth={faint ? 1 : 1.5}
        vectorEffect="non-scaling-stroke"
      />
    )),
  );
}

export function FrameCanvas({
  selectionLoading,
  frameLoading,
  loadError,
  frameSource,
  shownFrame,
  setSelectionAttempt,
  datasetName,
  episodeIndex,
  videoKey,
  frameIndex,
  setFrameAspect,
  frameAspect,
  blockedHint,
  handlePointerDown,
  handlePointerMove,
  handlePointerUp,
  shownBox,
  target,
  corrections,
  prompt,
  pointRadius,
  otherPrompts = [],
  otherCorrections = [],
  maskFills = [],
  pointsDraggable = false,
  onPointGrab,
  tools,
  candidates = null,
}: Props) {
  const [zoom, setZoom] = useState(1);
  const [showOthers, setShowOthers] = useState(true);
  const [showFills, setShowFills] = useState(true);
  // Read here, once per sample, so the check box knows whether there is a fill.
  const sampleShapes = useSampleShapes(maskFills);
  const scrollRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const pictureRef = useRef<HTMLDivElement>(null);
  // Where Ctrl+wheel pointed, kept under the cursor after the zoom changes.
  const anchorRef = useRef<{
    rx: number;
    ry: number;
    cx: number;
    cy: number;
  } | null>(null);

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const cx = event.clientX - rect.left;
      const cy = event.clientY - rect.top;
      anchorRef.current = {
        rx: (element.scrollLeft + cx) / Math.max(1, element.scrollWidth),
        ry: (element.scrollTop + cy) / Math.max(1, element.scrollHeight),
        cx,
        cy,
      };
      setZoom((current) => nextCanvasZoom(current, event.deltaY < 0 ? 1 : -1));
    };
    // Not passive: Ctrl+wheel zooms the picture instead of the page.
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, []);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    const anchor = anchorRef.current;
    anchorRef.current = null;
    if (!element || !anchor) return;
    element.scrollLeft = anchor.rx * element.scrollWidth - anchor.cx;
    element.scrollTop = anchor.ry * element.scrollHeight - anchor.cy;
  }, [zoom]);

  // Hints go on the requested frame only: while it loads, or when it could
  // not be loaded, the picture is another frame's.
  const ready = !!frameSource && !frameLoading && shownFrame === frameIndex;
  // 「샘플 마스크 겹쳐 보기」 is offered only while there is a fill to switch.
  const hasFills = ready && maskFills.some((item) => sampleShapes[item.id]);
  const othersShown = showOthers && ready;
  const otherPoints = othersShown
    ? otherPrompts.flatMap((item) =>
        item.points.map((point) => ({ point, target: item.target })),
      )
    : [];
  const otherBoxes = othersShown
    ? otherPrompts.flatMap((item) =>
        item.box ? [{ box: item.box, target: item.target }] : [],
      )
    : [];
  const hasOthers =
    otherPrompts.some((item) => item.points.length || item.box) ||
    otherCorrections.some((item) => item.points.length);
  // The candidates go with the frame they were found on.
  const layer = ready && candidates?.marks.length ? candidates : null;
  // The open object's sample result is on the frame: the candidates drawn
  // with it are the masks as found.
  const resultShown =
    hasFills &&
    showFills &&
    maskFills.some((item) => item.current && sampleShapes[item.id]);
  const labeling = layer?.look === "label";
  // On the Labeling tab the sample's name is a spot the badges stay off; it
  // keeps its screen size, so it is read from the page after each drawing.
  const [nameSpot, setNameSpot] = useState<BadgeSpot | null>(null);
  useLayoutEffect(() => {
    const picture = pictureRef.current;
    const name =
      labeling && resultShown
        ? picture?.querySelector(".segmentation-canvas-fill-label > span")
        : null;
    if (!picture || !name) {
      setNameSpot(null);
      return;
    }
    // Read again whenever the picture (zoom, window) or the name changes size.
    const measure = () => {
      const box = picture.getBoundingClientRect();
      const rect = name.getBoundingClientRect();
      const next =
        box.width && box.height
          ? {
              x: (rect.left + rect.width / 2 - box.left) / box.width,
              y: (rect.top + rect.height / 2 - box.top) / box.height,
              w: Math.ceil(rect.width) + 4,
              h: Math.ceil(rect.height) + 4,
            }
          : null;
      setNameSpot((current) =>
        JSON.stringify(current) === JSON.stringify(next) ? current : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(picture);
    observer.observe(name);
    return () => observer.disconnect();
  }, [labeling, resultShown, maskFills, sampleShapes]);
  // The Labeling tab: the badges also stay off the chosen candidates, the
  // open object's sample result and its points, Box corners and name, so none
  // of them hides under a badge whatever the zoom.
  const badgeKeep: BadgeKeep = labeling
    ? {
        spots: [
          ...prompt.points.map((point) => ({
            x: point.x,
            y: point.y,
            w: pointRadius * 2 + 4,
            h: pointRadius * 2 + 4,
          })),
          ...(shownBox
            ? [
                [shownBox[0], shownBox[1]],
                [shownBox[0] + shownBox[2], shownBox[1]],
                [shownBox[0], shownBox[1] + shownBox[3]],
                [shownBox[0] + shownBox[2], shownBox[1] + shownBox[3]],
              ].map(([x, y]) => ({ x, y, w: 12, h: 12 }))
            : []),
          ...(nameSpot ? [nameSpot] : []),
        ],
        // The open object's result (with the corrections) is where points
        // go next, like the chosen candidates.
        masks: resultShown
          ? maskFills.flatMap((item) =>
              item.current && sampleShapes[item.id]
                ? [sampleShapes[item.id]]
                : [],
            )
          : [],
      }
    : null;
  const badgeLayout = useBadgeLayout(layer?.marks ?? [], pictureRef, badgeKeep);
  // A badge had the keyboard focus and went away with the frame or the
  // candidates: the focus goes back to the frame's box, where ←/→ and Ctrl+Z
  // are heard (a badge pressed by mouse never takes it, see CandidateBadges).
  const focusedBadge = useRef<Element | null>(null);
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const element = event.target as Element | null;
      focusedBadge.current = element?.closest?.(
        ".segmentation-candidate-badges > button",
      )
        ? element
        : null;
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);
  useEffect(() => {
    const badge = focusedBadge.current;
    if (!badge || badge.isConnected) return;
    focusedBadge.current = null;
    const active = document.activeElement;
    if (!active || active === document.body)
      scrollRef.current?.focus({ preventScroll: true });
  });
  /**
   * The candidate under the pointer: the smallest whose pixels are there;
   * where none is, the one whose badge is. Null: none, or not choosable now.
   */
  function candidateUnder(event: ReactPointerEvent<HTMLDivElement>) {
    if (!layer?.interactive) return null;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    // Labeling: only while the target must be picked, and only a chosen one
    // (the badges are buttons of their own).
    if (layer.look === "label")
      return layer.drawsBeside ? null : chosenAt(layer.marks, x, y);
    const hit = candidateAt(layer.marks, x, y);
    if (hit || !badgeLayout) return hit;
    const index = badgeAt(
      badgeLayout.places,
      {
        x: badgeLayout.w / 2 / rect.width,
        y: badgeLayout.h / 2 / rect.height,
      },
      x,
      y,
    );
    return index < 0 ? null : layer.marks[index];
  }
  // On the Labeling tab only the frame's own pointing counts, and only while
  // a press there picks the target.
  const pointed =
    layer?.look === "label"
      ? !layer.drawsBeside && layer.pointed?.from === "frame"
        ? layer.pointed.id
        : null
      : (layer?.pointed?.id ?? null);
  const outlines = layer && (
    <CandidateOutlines
      marks={layer.marks}
      pointed={pointed}
      look={layer.look}
      found={resultShown}
    />
  );
  const hintOnFrame = layer?.look !== "label";
  const pointedOnFrame = useRef<string | null>(null);
  function pointAt(id: string | null) {
    if (pointedOnFrame.current === id) return;
    pointedOnFrame.current = id;
    layer?.onPoint(id);
  }
  return (
    <>
      {!frameSource && (selectionLoading || frameLoading) && (
        <p role="status" className="segmentation-canvas-status">
          <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-[var(--accent)] border-t-transparent" />{" "}
          {selectionLoading
            ? "선택한 에피소드·카메라 준비 중…"
            : "선택한 프레임 로딩 중…"}
        </p>
      )}
      {!selectionLoading && loadError && (
        <button
          type="button"
          className="workbench-button"
          onClick={() => setSelectionAttempt((value) => value + 1)}
        >
          로딩 재시도
        </button>
      )}
      {/* The frame in its well: sized by the editor (--frame-w), dark in
          both themes. The scroll box inside keeps the zoom anchor exact. */}
      <div
        className="segmentation-frame-well"
        data-media-well
        data-blocked={blockedHint ? "" : undefined}
      >
        <div
          ref={scrollRef}
          tabIndex={0}
          aria-label="프레임 그림 · ←/→ 프레임 이동, Ctrl+Z 되돌리기, Ctrl+휠 확대"
          className="segmentation-canvas-scroll"
          data-zoomed={zoom > 1 || undefined}
        >
          <div
            ref={pictureRef}
            className="relative"
            style={{ width: `${zoom * 100}%` }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- authenticated same-origin frame endpoint */}
            <img
              hidden={!frameSource}
              src={frameSource || undefined}
              alt={`${datasetName} Episode ${episodeIndex} · ${cameraLabel(videoKey)} 카메라 · 프레임 ${shownFrame ?? frameIndex}`}
              className="block h-auto w-full select-none"
              draggable={false}
              onLoad={(event) => {
                const image = event.currentTarget;
                if (image.naturalHeight > 0) {
                  setFrameAspect(image.naturalWidth / image.naturalHeight);
                }
              }}
            />
            {/* With the open object's result on the Labeling tab the
                candidates as found go under it: the result's line (with
                the corrections) stays whole on top. */}
            {layer && labeling && resultShown && outlines}
            {hasFills && showFills && (
              <SampleFills fills={maskFills} shapes={sampleShapes} />
            )}
            {layer && !(labeling && resultShown) && outlines}
            <div
              ref={overlayRef}
              className={`absolute inset-0 touch-none ${blockedHint ? "cursor-not-allowed" : layer?.look === "choose" && layer.interactive ? "cursor-default" : "cursor-crosshair"} ${!ready ? "pointer-events-none hidden" : ""}`}
              data-candidate-pointed={
                pointed && layer?.pointed?.from === "frame" ? "" : undefined
              }
              onPointerDown={(event) => {
                const hit = candidateUnder(event);
                if (hit && layer?.look === "label") {
                  // The target must be picked: this press picks it and
                  // places nothing.
                  if (event.button === 0) layer.onPick(hit.id);
                  return;
                }
                if (hit && layer) {
                  // A candidate: chosen or let go, like its check box (the
                  // main button only).
                  if (event.button === 0) layer.onToggle(hit.id);
                  return;
                }
                // Beside them on the Instruction tab: nothing. A Labeling
                // hint placed from there would change the search's input and
                // take the list away (Labeling draws on its own tab).
                if (layer?.look === "choose" && layer.interactive) return;
                handlePointerDown(event);
              }}
              onPointerMove={(event) => {
                if (
                  layer &&
                  !event.currentTarget.hasPointerCapture(event.pointerId)
                )
                  pointAt(candidateUnder(event)?.id ?? null);
                handlePointerMove(event);
              }}
              onPointerLeave={() => pointAt(null)}
              onPointerUp={handlePointerUp}
            >
              <svg
                className="h-full w-full"
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                aria-hidden
              >
                {otherBoxes.map(({ box, target: kind }, index) => (
                  <rect
                    key={`other-box-${index}`}
                    x={box[0] * 100}
                    y={box[1] * 100}
                    width={box[2] * 100}
                    height={box[3] * 100}
                    fill="none"
                    opacity={0.5}
                    stroke={kind === "protect" ? PROTECT : REPLACE}
                    strokeDasharray="5 4"
                    strokeWidth={1.5}
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
                {othersShown &&
                  brushShapes(otherCorrections, frameAspect, true)}
                {shownBox && (
                  <rect
                    x={shownBox[0] * 100}
                    y={shownBox[1] * 100}
                    width={shownBox[2] * 100}
                    height={shownBox[3] * 100}
                    fill={target === "protect" ? PROTECT : REPLACE}
                    fillOpacity={0.12}
                    stroke={target === "protect" ? PROTECT : REPLACE}
                    strokeWidth={2}
                    vectorEffect="non-scaling-stroke"
                  />
                )}
                {brushShapes(corrections, frameAspect, false)}
              </svg>
              {otherPoints.map(({ point, target: kind }, index) => (
                <span
                  key={`other-${index}`}
                  className="pointer-events-none absolute rounded-full border border-slate-950"
                  style={{
                    left: `${point.x * 100}%`,
                    top: `${point.y * 100}%`,
                    transform: "translate(-50%, -50%)",
                    width: pointRadius * 1.4,
                    height: pointRadius * 1.4,
                    opacity: 0.45,
                    background: kind === "protect" ? PROTECT : REPLACE,
                  }}
                />
              ))}
              {prompt.points.map((point, index) => (
                <span
                  key={index}
                  className={`segmentation-point ${pointsDraggable ? "cursor-grab" : "pointer-events-none"}`}
                  data-label={point.label ? "include" : "exclude"}
                  title={
                    pointsDraggable ? "끌어서 옮길 수 있습니다" : undefined
                  }
                  onPointerDown={
                    pointsDraggable
                      ? (event) => {
                          // A point moves with the main button only.
                          if (!placesHint(event)) return;
                          event.stopPropagation();
                          if (onPointGrab?.(index))
                            overlayRef.current?.setPointerCapture(
                              event.pointerId,
                            );
                        }
                      : undefined
                  }
                  style={{
                    left: `${point.x * 100}%`,
                    top: `${point.y * 100}%`,
                    transform: "translate(-50%, -50%)",
                    width: pointRadius * 2,
                    height: pointRadius * 2,
                    fontSize: pointRadius * 1.4,
                  }}
                >
                  {point.label ? "+" : "−"}
                </span>
              ))}
            </div>
            {layer && (
              <CandidateBadges
                marks={layer.marks}
                layout={badgeLayout}
                pointed={pointed}
                frameRef={scrollRef}
                onPick={
                  layer.look === "label" && layer.interactive
                    ? layer.onPick
                    : undefined
                }
              />
            )}
          </div>
        </div>
        {blockedHint && ready && hintOnFrame && (
          <p
            role="status"
            className="pointer-events-none absolute inset-x-0 top-4 mx-auto w-fit max-w-[calc(100%_-_32px)] rounded-md bg-[var(--media-scrim)] px-3 py-1 text-sm text-[var(--on-media)]"
          >
            {blockedHint}
          </p>
        )}
        {frameSource && frameLoading && (
          <p role="status" className="segmentation-canvas-loading">
            <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-[var(--accent)] border-t-transparent" />{" "}
            프레임 {frameIndex} 불러오는 중… (지금 그림은 프레임 {shownFrame})
          </p>
        )}
        {frameSource && !frameLoading && shownFrame !== frameIndex && (
          <p
            role="alert"
            className="segmentation-canvas-loading"
            data-tone="warn"
          >
            프레임 {frameIndex}을(를) 불러오지 못했습니다. 지금 그림은 프레임{" "}
            {shownFrame}이라 힌트를 찍을 수 없습니다. 위의 &apos;로딩
            재시도&apos;를 누르세요.
          </p>
        )}
      </div>
      {/* With the candidates on the Labeling tab the hint stands under the
          frame: over it, it would cover the candidates near the top. */}
      {blockedHint && ready && !hintOnFrame && (
        <p role="status" className="segmentation-frame-hint">
          {blockedHint}
        </p>
      )}
      {/* The viewing group: how the frame is shown. */}
      <div className="segmentation-canvas-tools" aria-label="프레임 보기">
        <span>확대</span>
        <button
          type="button"
          aria-label="축소"
          disabled={zoom <= CANVAS_ZOOM_MIN}
          onClick={() => setZoom((current) => nextCanvasZoom(current, -1))}
        >
          <LuMinus aria-hidden />
        </button>
        <output aria-live="polite">{Math.round(zoom * 100)}%</output>
        <button
          type="button"
          aria-label="확대"
          disabled={zoom >= CANVAS_ZOOM_MAX}
          onClick={() => setZoom((current) => nextCanvasZoom(current, 1))}
        >
          <LuPlus aria-hidden />
        </button>
        <button
          type="button"
          className="segmentation-canvas-tools__fit"
          disabled={zoom === 1}
          onClick={() => setZoom(1)}
          title="Ctrl+휠로도 확대·축소합니다. 확대하면 스크롤로 옮겨 봅니다."
        >
          맞춤
        </button>
        <label>
          <input
            type="checkbox"
            checked={showOthers}
            disabled={!hasOthers}
            onChange={(event) => setShowOthers(event.target.checked)}
          />
          다른 객체 힌트
        </label>
        {tools && (
          <span className="segmentation-canvas-tools__end">{tools}</span>
        )}
        {/* After the sample button and on its own line: the row above keeps its
            place when a sample arrives. */}
        {hasFills && (
          <label
            className="segmentation-canvas-tools__mask"
            title="마지막 샘플이 찾은 객체를 남길 색·제거할 색으로 칠합니다."
          >
            <input
              type="checkbox"
              checked={showFills}
              onChange={(event) => setShowFills(event.target.checked)}
            />
            샘플 마스크 겹쳐 보기
          </label>
        )}
      </div>
    </>
  );
}
