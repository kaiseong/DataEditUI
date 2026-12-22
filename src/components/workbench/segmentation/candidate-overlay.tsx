"use client";

import { useEffect, useState, type CSSProperties, type RefObject } from "react";
import {
  sampleArtifactUrl,
  type SegmentationSampleResult,
} from "@/lib/segmentation-api";
import {
  badgePickName,
  candidateShape,
  contextWindow,
  coverField,
  placeBadges,
  type BadgeKeepOff,
  type BadgePlace,
  type CandidateShape,
  type CoverField,
  type MaskShape,
  type Rect,
} from "@/lib/candidate-shapes";
import { readMask } from "./sample-fills";

/** One Instruction candidate as the frame and the list show it. */
export type CandidateMark = {
  id: string;
  /** Its number in the list ("후보 N"). */
  number: string;
  shape: CandidateShape;
  chosen: boolean;
  /** Labeling tab: the candidate points, a Box and brush strokes go to. */
  target?: boolean;
};

/**
 * How the candidates are drawn: "choose" on the Instruction tab (a chosen one
 * tinted, a press chooses), "label" on the Labeling tab (no tint, so the
 * pixels stay visible; the target, the other chosen ones and the rest told
 * apart by line and badge).
 */
export type CandidateLook = "choose" | "label";

/** Which candidate is pointed at, and where the pointer is. */
export type CandidatePointer = { id: string; from: "list" | "frame" } | null;

// Decoded masks by sample, then candidate: each one is fetched and decoded
// once, whoever asks. The last few samples are kept.
const KEPT_SAMPLES = 3;
const shapeCache = new Map<
  string,
  Map<string, Promise<CandidateShape | null>>
>();

function shapeOf(
  sampleId: string,
  candidateId: string,
  url: string,
): Promise<CandidateShape | null> {
  let sample = shapeCache.get(sampleId);
  if (!sample) {
    sample = new Map();
    shapeCache.set(sampleId, sample);
    for (const old of shapeCache.keys()) {
      if (shapeCache.size <= KEPT_SAMPLES) break;
      shapeCache.delete(old);
    }
  }
  let shape = sample.get(candidateId);
  if (!shape) {
    const kept = sample;
    shape = readMask(url).then((read) => {
      // A read that failed is tried again next time; an empty mask is kept.
      if (!read) kept.delete(candidateId);
      return read && candidateShape(read.mask, read.width, read.height);
    });
    sample.set(candidateId, shape);
  }
  return shape;
}

const NO_SHAPES: Record<string, CandidateShape> = {};

/**
 * The shown candidates' masks, by candidate id (null sample: none). A
 * candidate whose mask cannot be read or is empty has no entry.
 */
export function useCandidateShapes(
  sample: SegmentationSampleResult | null,
  profileId: string,
): Record<string, CandidateShape> {
  const [loaded, setLoaded] = useState({ key: "", shapes: NO_SHAPES });
  const sources = sample
    ? sample.candidates
        .map(
          (item) =>
            `${item.candidate_id} ${sampleArtifactUrl(sample.sample_id, item.artifact_name, profileId)}`,
        )
        .join("\n")
    : "";
  const key = sample ? `${sample.sample_id}\n${sources}` : "";
  useEffect(() => {
    if (!key) return;
    const [sampleId, ...lines] = key.split("\n");
    let live = true;
    void Promise.all(
      lines.map(async (line) => {
        const [id, url] = line.split(" ");
        return [id, await shapeOf(sampleId, id, url)] as const;
      }),
    ).then((list) => {
      if (!live) return;
      const shapes: Record<string, CandidateShape> = {};
      for (const [id, shape] of list) if (shape) shapes[id] = shape;
      setLoaded({ key, shapes });
    });
    return () => {
      live = false;
    };
  }, [key]);
  return loaded.key === key ? loaded.shapes : NO_SHAPES;
}

/** Longest side of a context photo in the list, CSS px (drawn at 2x). */
export const CONTEXT_PHOTO = 96;

// Context photos by frame picture, then candidate; a new picture starts over.
const photoCache = {
  source: "",
  photos: new WeakMap<CandidateShape, string>(),
};

/** Draw one candidate's context photo; null when the canvas cannot. */
function drawPhoto(
  image: HTMLImageElement,
  shape: CandidateShape,
  line: string,
  halo: string,
): string | null {
  const cut = contextWindow(shape.bounds, shape.width, shape.height);
  const long = Math.max(cut.w, cut.h);
  const width = Math.round((CONTEXT_PHOTO * 2 * cut.w) / long);
  const height = Math.round((CONTEXT_PHOTO * 2 * cut.h) / long);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return null;
  // The picture may differ in size from the mask: cut the same share of it.
  const sx = image.naturalWidth / shape.width;
  const sy = image.naturalHeight / shape.height;
  context.drawImage(
    image,
    cut.x * sx,
    cut.y * sy,
    cut.w * sx,
    cut.h * sy,
    0,
    0,
    width,
    height,
  );
  const scale = width / cut.w;
  context.setTransform(scale, 0, 0, scale, -cut.x * scale, -cut.y * scale);
  const edge = new Path2D(shape.edge);
  context.lineJoin = "round";
  context.strokeStyle = halo;
  context.lineWidth = 5 / scale;
  context.stroke(edge);
  context.strokeStyle = line;
  context.lineWidth = 2.5 / scale;
  context.stroke(edge);
  try {
    return canvas.toDataURL("image/jpeg", 0.86);
  } catch {
    return null;
  }
}

/**
 * Each shown candidate cut from the frame picture on screen with its
 * surroundings and outlined (see contextWindow), by candidate id. Empty while
 * the picture cannot be read: the list then shows the masks.
 */
export function useContextPhotos(
  frameSource: string,
  shapes: Record<string, CandidateShape>,
): Record<string, string> {
  const [photos, setPhotos] = useState<{
    source: string;
    shapes: Record<string, CandidateShape>;
    photos: Record<string, string>;
  }>({ source: "", shapes: NO_SHAPES, photos: {} });
  useEffect(() => {
    const ids = Object.keys(shapes);
    if (!frameSource || !ids.length) return;
    if (photoCache.source !== frameSource) {
      photoCache.source = frameSource;
      photoCache.photos = new WeakMap();
    }
    let live = true;
    const image = new Image();
    image.src = frameSource;
    void image
      .decode()
      .then(() => {
        if (!live) return;
        const style = getComputedStyle(document.documentElement);
        const line = style.getPropertyValue("--media-accent").trim() || "white";
        const halo = style.getPropertyValue("--media-scrim").trim() || "black";
        const drawn: Record<string, string> = {};
        for (const id of ids) {
          const shape = shapes[id];
          let photo = photoCache.photos.get(shape) ?? null;
          if (!photo) {
            photo = drawPhoto(image, shape, line, halo);
            if (photo) photoCache.photos.set(shape, photo);
          }
          if (photo) drawn[id] = photo;
        }
        setPhotos({ source: frameSource, shapes, photos: drawn });
      })
      .catch(() => {
        // The picture cannot be read: the list keeps the masks.
      });
    return () => {
      live = false;
    };
  }, [frameSource, shapes]);
  return photos.source === frameSource && photos.shapes === shapes
    ? photos.photos
    : {};
}

/**
 * The shown candidates over the frame: each outlined (a dark halo under a
 * light line), a chosen one also tinted (Instruction tab only); the pointed
 * one stands out and the rest step back. On the Labeling tab the target's
 * line is the strongest, the other chosen ones are solid and the rest thin
 * and dashed; once the open object's sample result is on the frame (`found`)
 * the chosen ones are dashed too: they are the masks as found, the result
 * (sample-fills.tsx) is the solid line drawn over them (frame-canvas.tsx
 * puts this layer under it then). Sits in the frame's own box (follows
 * zoom and scroll), under the hints, and takes no pointer events.
 */
export function CandidateOutlines({
  marks,
  pointed,
  look = "choose",
  found = false,
}: {
  marks: CandidateMark[];
  pointed: string | null;
  look?: CandidateLook;
  found?: boolean;
}) {
  if (!marks.length) return null;
  const { width, height } = marks[0].shape;
  // The pointed one last, so its outline is on top; on the Labeling tab the
  // chosen ones over the rest and the target over them.
  const rank = (item: CandidateMark) =>
    item.id === pointed
      ? 3
      : look === "label"
        ? item.target
          ? 2
          : item.chosen
            ? 1
            : 0
        : 0;
  const ordered =
    look === "label" || pointed
      ? [...marks].sort((a, b) => rank(a) - rank(b))
      : marks;
  return (
    <div
      className="segmentation-candidate-overlay"
      data-look={look}
      data-found={found ? "" : undefined}
      data-pointed={pointed ? "" : undefined}
      aria-hidden
    >
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
        {ordered.map((item) => (
          <g
            key={item.id}
            data-candidate={item.id}
            data-chosen={item.chosen || undefined}
            data-target={item.target || undefined}
            data-on={item.id === pointed || undefined}
          >
            {item.chosen && look === "choose" && (
              <path data-fill d={item.shape.fill} />
            )}
            <path d={item.shape.edge} vectorEffect="non-scaling-stroke" />
            <path d={item.shape.edge} vectorEffect="non-scaling-stroke" />
          </g>
        ))}
      </svg>
    </div>
  );
}

/** A number badge's size on screen, CSS px (the gap is to its candidate). */
const BADGE_H = 18;
const BADGE_GAP = 4;
function badgeWidth(marks: CandidateMark[]): number {
  const digits = Math.max(1, ...marks.map((item) => item.number.length));
  // Room for the tick and the digits, so ticking does not move it.
  return 12 + 8 * (digits + 1);
}

/** The badges' places and size, for the frame's box as drawn now. */
export type BadgeLayout = {
  places: BadgePlace[];
  /** Badge size in CSS px. */
  w: number;
  h: number;
};

// The cover table of the last set of shapes (a new set or order starts over).
let lastField: { shapes: CandidateShape[]; field: CoverField | null } | null =
  null;
function fieldOf(shapes: CandidateShape[]): CoverField | null {
  if (
    !lastField ||
    lastField.shapes.length !== shapes.length ||
    lastField.shapes.some((shape, index) => shape !== shapes[index])
  )
    lastField = { shapes, field: coverField(shapes) };
  return lastField.field;
}

/**
 * A spot on the frame a badge must stay off (Labeling tab): its centre in
 * fractions of the picture and its size in CSS px (a point marker, a Box
 * corner, the sample's name), so it keeps its screen size through zoom.
 */
export type BadgeSpot = { x: number; y: number; w: number; h: number };

/**
 * What the badges stay off on the Labeling tab besides each other: the chosen
 * candidates' pixels (where points go) and these spots. Null on the Instruction
 * tab, where the badges keep off the candidates and each other only.
 */
export type BadgeKeep = {
  spots: BadgeSpot[];
  /** More masks to keep off: the open object's sample result. */
  masks: MaskShape[];
} | null;

/**
 * Where the badges go: off the other candidates and off each other
 * (placeBadges), at the scale the frame is drawn (its box, followed through
 * zoom and resizing); with `keep` (Labeling tab) also off the chosen
 * candidates and the open object's hints. Recomputed only when the shapes,
 * the choice, the spots or the scale change.
 */
export function useBadgeLayout(
  marks: CandidateMark[],
  boxRef: RefObject<HTMLElement | null>,
  keep: BadgeKeep = null,
): BadgeLayout | null {
  const [boxWidth, setBoxWidth] = useState(0);
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const observer = new ResizeObserver(() =>
      setBoxWidth(Math.round(box.getBoundingClientRect().width)),
    );
    observer.observe(box);
    return () => observer.disconnect();
  }, [boxRef]);
  if (!marks.length || !boxWidth) return null;
  return layoutOf(marks, boxWidth, badgeWidth(marks), keep);
}

// The cover table of the chosen candidates and the result (Labeling tab),
// for the last choice.
let lastChosen: { shapes: MaskShape[]; field: CoverField | null } | null = null;
function chosenFieldOf(
  marks: CandidateMark[],
  masks: MaskShape[],
): CoverField | null {
  const { width, height } = marks[0].shape;
  const shapes: MaskShape[] = [
    ...marks.filter((item) => item.chosen).map((item) => item.shape),
    // A result of another size (not this frame's) is left out.
    ...masks.filter((item) => item.width === width && item.height === height),
  ];
  if (!shapes.length) return null;
  if (
    !lastChosen ||
    lastChosen.shapes.length !== shapes.length ||
    lastChosen.shapes.some((shape, index) => shape !== shapes[index])
  )
    lastChosen = { shapes, field: coverField(shapes) };
  return lastChosen.field;
}

/** The keep-off spots as mask-pixel boxes at this scale. */
function keepRects(
  spots: BadgeSpot[],
  shape: CandidateShape,
  scale: number,
): Rect[] {
  return spots.map(({ x, y, w, h }) => {
    const cx = x * shape.width;
    const cy = y * shape.height;
    const hw = w / 2 / scale;
    const hh = h / 2 / scale;
    return {
      x0: Math.floor(cx - hw),
      y0: Math.floor(cy - hh),
      x1: Math.ceil(cx + hw),
      y1: Math.ceil(cy + hh),
    };
  });
}

// The last layout worked out (pointing and choosing reuse it).
let lastLayout: {
  shapes: CandidateShape[];
  masks: MaskShape[];
  boxWidth: number;
  key: string;
  layout: BadgeLayout;
} | null = null;
function layoutOf(
  marks: CandidateMark[],
  boxWidth: number,
  w: number,
  keep: BadgeKeep,
): BadgeLayout {
  const shapes = marks.map((item) => item.shape);
  const masks = keep?.masks ?? [];
  const key = keep
    ? JSON.stringify([
        marks.map((item) => (item.chosen ? 1 : 0)).join(""),
        keep.spots,
      ])
    : "";
  if (
    lastLayout &&
    lastLayout.boxWidth === boxWidth &&
    lastLayout.layout.w === w &&
    lastLayout.key === key &&
    lastLayout.masks.length === masks.length &&
    lastLayout.masks.every((mask, index) => mask === masks[index]) &&
    lastLayout.shapes.length === shapes.length &&
    lastLayout.shapes.every((shape, index) => shape === shapes[index])
  )
    return lastLayout.layout;
  const scale = boxWidth / shapes[0].width;
  const keepOff: BadgeKeepOff = keep
    ? {
        field: chosenFieldOf(marks, masks),
        rects: keepRects(keep.spots, shapes[0], scale),
      }
    : {};
  const layout = {
    places: placeBadges(
      shapes,
      {
        w: Math.ceil(w / scale),
        h: Math.ceil(BADGE_H / scale),
        gap: BADGE_GAP / scale,
      },
      fieldOf(shapes),
      keepOff,
    ),
    w,
    h: BADGE_H,
  };
  lastLayout = { shapes, masks, boxWidth, key, layout };
  return layout;
}

/**
 * The candidates' number badges, above the hints: each placed beside its
 * candidate off the others (useBadgeLayout). A chosen one is filled and
 * ticked, the Labeling target also ringed. Without `onPick` (Instruction tab)
 * they take no pointer events: the frame decides from the masks (and from a
 * badge's box only where no candidate is under the pointer). With it
 * (Labeling tab) each is a button that makes its candidate the target, so a
 * press on a badge never draws a hint.
 */
export function CandidateBadges({
  marks,
  layout,
  pointed,
  onPick,
  frameRef,
}: {
  marks: CandidateMark[];
  layout: BadgeLayout | null;
  pointed: string | null;
  onPick?: (id: string) => void;
  /**
   * The frame's own focus box: a mouse press on a badge leaves the keyboard
   * focus there (as a press on the picture does), so ←/→ and Ctrl+Z keep
   * working after the badges go away with the frame.
   */
  frameRef?: RefObject<HTMLElement | null>;
}) {
  if (!marks.length || !layout) return null;
  return (
    <div
      className="segmentation-candidate-badges"
      data-pointed={pointed ? "" : undefined}
      data-pickable={onPick ? "" : undefined}
      aria-hidden={onPick ? undefined : true}
      role={onPick ? "group" : undefined}
      aria-label={onPick ? "프레임의 후보 번호" : undefined}
    >
      {marks.map((item, index) => {
        const place = layout.places[index];
        if (!place) return null;
        const props = {
          "data-candidate": item.id,
          "data-chosen": item.chosen || undefined,
          "data-target": item.target || undefined,
          "data-on": item.id === pointed || undefined,
          style: {
            "--badge-x": `${place.left}%`,
            "--badge-y": `${place.top}%`,
            "--badge-w": `${layout.w}px`,
          } as CSSProperties,
        };
        const text = item.chosen ? `✓${item.number}` : item.number;
        if (!onPick)
          return (
            <span key={item.id} {...props}>
              {text}
            </span>
          );
        const name = badgePickName(item.number, item.chosen, !!item.target);
        return (
          <button
            key={item.id}
            type="button"
            {...props}
            aria-label={name}
            aria-pressed={!!item.target}
            title={name}
            // A drag that starts here starts no Box or stroke underneath.
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => {
              event.preventDefault();
              frameRef?.current?.focus({ preventScroll: true });
            }}
            onClick={() => onPick(item.id)}
          >
            {text}
          </button>
        );
      })}
    </div>
  );
}
