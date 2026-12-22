/**
 * Pixel maths of the Instruction candidates over the frame (segmentation step
 * 1): a candidate's whole-frame mask (white = the candidate) becomes its box,
 * outline and fill paths, its badge's place, a hit test and the window its
 * context photo is cut from. No DOM here.
 */
import {
  maskBounds,
  maskEdgePath,
  maskFillPath,
  type MaskBounds,
} from "./sample-mask-fill";

/** One candidate's mask as read, in mask pixels (the frame's size). */
export type CandidateShape = {
  width: number;
  height: number;
  bounds: MaskBounds;
  /** Pixels of the candidate. */
  area: number;
  /** 1 where the pixel is the candidate (hit test). */
  mask: Uint8Array;
  fill: string;
  edge: string;
};

/** A window of the picture in mask pixels. */
export type PictureWindow = { x: number; y: number; w: number; h: number };

/** The mask's shape, or null when it has no pixel. */
export function candidateShape(
  mask: Uint8Array,
  width: number,
  height: number,
): CandidateShape | null {
  const bounds = maskBounds(mask, width, height);
  if (!bounds) return null;
  let area = 0;
  for (let index = 0; index < mask.length; index += 1) area += mask[index];
  return {
    width,
    height,
    bounds,
    area,
    mask,
    fill: maskFillPath(mask, width, height),
    edge: maskEdgePath(mask, width, height),
  };
}

/**
 * The candidate under a point given in fractions of the picture: where
 * several hold it, the smallest; null where none does.
 */
export function candidateAt<T extends { shape: CandidateShape }>(
  items: T[],
  x: number,
  y: number,
): T | null {
  let found: T | null = null;
  for (const item of items) {
    const { width, height, mask, area } = item.shape;
    const column = Math.floor(x * width);
    const row = Math.floor(y * height);
    if (column < 0 || row < 0 || column >= width || row >= height) continue;
    if (!mask[row * width + column]) continue;
    if (!found || area < found.shape.area) found = item;
  }
  return found;
}

/**
 * The chosen candidate under a point (Labeling tab, while the one to correct
 * must be picked): where several chosen ones hold it, the smallest.
 */
export function chosenAt<T extends { shape: CandidateShape; chosen: boolean }>(
  items: T[],
  x: number,
  y: number,
): T | null {
  return candidateAt(
    items.filter((item) => item.chosen),
    x,
    y,
  );
}

/** What a press on a candidate's badge does on the Labeling tab, as its name. */
export function badgePickName(
  number: string,
  chosen: boolean,
  target: boolean,
): string {
  if (target) return `후보 ${number} · 지금 보정 대상`;
  return chosen
    ? `후보 ${number} · 보정 대상으로 고르기`
    : `후보 ${number} · 선택하고 보정 대상으로 고르기`;
}

/** Share of the frame's width a context window covers. */
export const CONTEXT_SHARE = 1 / 3;

/**
 * The window a candidate's context photo is cut from: the frame's shape at a
 * third of its size, centred on the candidate's box, so every candidate is
 * shown at one scale; grown (same shape) only for a box that would not fit,
 * and kept inside the frame.
 */
export function contextWindow(
  bounds: MaskBounds,
  width: number,
  height: number,
  share = CONTEXT_SHARE,
): PictureWindow {
  const boxW = bounds.x1 - bounds.x0;
  const boxH = bounds.y1 - bounds.y0;
  const scale = Math.min(
    1,
    Math.max(share, (boxW + 8) / width, (boxH + 8) / height),
  );
  const w = Math.round(width * scale);
  const h = Math.round(height * scale);
  const cx = (bounds.x0 + bounds.x1) / 2;
  const cy = (bounds.y0 + bounds.y1) / 2;
  return {
    x: Math.round(Math.min(Math.max(cx - w / 2, 0), width - w)),
    y: Math.round(Math.min(Math.max(cy - h / 2, 0), height - h)),
    w,
    h,
  };
}

/** A badge's centre in percent of the picture. */
export type BadgePlace = { left: number; top: number };

/** How many candidates hold each pixel, summed (row-major, (w+1)x(h+1)). */
export type CoverField = { width: number; height: number; sums: Int32Array };

/** A mask with its size and box: a candidate, or a sample's object. */
export type MaskShape = Pick<
  CandidateShape,
  "width" | "height" | "bounds" | "mask"
>;

/** The shapes' pixel counts as a summed-area table (one pass per shape). */
export function coverField(shapes: MaskShape[]): CoverField | null {
  if (!shapes.length) return null;
  const { width, height } = shapes[0];
  const count = new Uint8Array(width * height);
  for (const shape of shapes) {
    const { mask, bounds } = shape;
    for (let row = bounds.y0; row < bounds.y1; row += 1) {
      const start = row * width;
      for (let column = bounds.x0; column < bounds.x1; column += 1) {
        const index = start + column;
        if (mask[index] && count[index] < 255) count[index] += 1;
      }
    }
  }
  const stride = width + 1;
  const sums = new Int32Array(stride * (height + 1));
  for (let row = 0; row < height; row += 1) {
    let line = 0;
    for (let column = 0; column < width; column += 1) {
      line += count[row * width + column];
      sums[(row + 1) * stride + column + 1] =
        sums[row * stride + column + 1] + line;
    }
  }
  return { width, height, sums };
}

export type Rect = { x0: number; y0: number; x1: number; y1: number };

/**
 * What a badge must also stay off (Labeling tab), in mask pixels: the chosen
 * candidates' pixels (`field`, where points go) and the open object's hint
 * markers and the sample's name (`rects`, so none hides under a badge).
 */
export type BadgeKeepOff = { field?: CoverField | null; rects?: Rect[] };

function fieldSum(field: CoverField, rect: Rect): number {
  const stride = field.width + 1;
  const { sums } = field;
  return (
    sums[rect.y1 * stride + rect.x1] -
    sums[rect.y0 * stride + rect.x1] -
    sums[rect.y1 * stride + rect.x0] +
    sums[rect.y0 * stride + rect.x0]
  );
}

function ownSum(shape: CandidateShape, rect: Rect): number {
  let sum = 0;
  for (let row = rect.y0; row < rect.y1; row += 1)
    for (let column = rect.x0; column < rect.x1; column += 1)
      sum += shape.mask[row * shape.width + column];
  return sum;
}

function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  return w > 0 && h > 0 ? w * h : 0;
}

/**
 * The middle one of the candidate's pixels along a row (or column) of its
 * box: a spot beside that edge that is the candidate's own.
 */
function middleOn(
  shape: CandidateShape,
  fixed: number,
  along: "row" | "column",
): number {
  const { mask, width, bounds } = shape;
  const on: number[] = [];
  if (along === "row") {
    for (let column = bounds.x0; column < bounds.x1; column += 1)
      if (mask[fixed * width + column]) on.push(column);
  } else {
    for (let row = bounds.y0; row < bounds.y1; row += 1)
      if (mask[row * width + fixed]) on.push(row);
  }
  return on.length
    ? on[on.length >> 1]
    : along === "row"
      ? bounds.x0
      : bounds.y0;
}

/**
 * Where each candidate's number badge goes (badge size and gap in mask
 * pixels): the first of these spots, tried in order, that covers least —
 * above the middle of its top row, below that of its bottom row, left and
 * right of the middle of its outer columns, over its box's corners, then the
 * same a step further out, and last inside itself — where covering another
 * badge costs most, another candidate much (a press goes to the pixel's
 * candidate, so a badge should not sit on a neighbour) and its own pixels
 * least. Kept inside the frame. With `keepOff` (Labeling tab) a chosen
 * candidate's pixel costs far more than another's, and a hint marker or the
 * sample's name as much as another badge.
 */
export function placeBadges(
  shapes: CandidateShape[],
  badge: { w: number; h: number; gap: number },
  field: CoverField | null = coverField(shapes),
  keepOff: BadgeKeepOff = {},
): BadgePlace[] {
  if (!field) return [];
  const cover = field;
  const { width, height } = field;
  const w = Math.min(badge.w, width);
  const h = Math.min(badge.h, height);
  /** The best spot for one badge given the others placed so far. */
  function spotFor(
    shape: CandidateShape,
    placed: Array<Rect | null>,
  ): { rect: Rect; cost: number } {
    const { bounds } = shape;
    const top = bounds.y0;
    const bottom = bounds.y1 - 1;
    const left = bounds.x0;
    const right = bounds.x1 - 1;
    const topX = middleOn(shape, top, "row");
    const bottomX = middleOn(shape, bottom, "row");
    const leftY = middleOn(shape, left, "column");
    const rightY = middleOn(shape, right, "column");
    const g = badge.gap;
    const above = top - g - h / 2;
    const below = bottom + 1 + g + h / 2;
    const before = left - g - w / 2;
    const after = right + 1 + g + w / 2;
    // The middle of its middle row: inside, the last resort.
    const middle = (bounds.y0 + bounds.y1) / 2;
    const middleX = middleOn(
      shape,
      Math.min(Math.floor(middle), bounds.y1 - 1),
      "row",
    );
    const spots: Array<[number, number]> = [
      [topX + 0.5, above],
      [bottomX + 0.5, below],
      [before, leftY + 0.5],
      [after, rightY + 0.5],
      [left + w / 2, above],
      [right + 1 - w / 2, above],
      [right + 1 - w / 2, below],
      [left + w / 2, below],
      [topX + 0.5 - w, above],
      [topX + 0.5 + w, above],
      [bottomX + 0.5 - w, below],
      [bottomX + 0.5 + w, below],
      [topX + 0.5, above - h - g],
      [bottomX + 0.5, below + h + g],
      [before - w / 2 - g, leftY + 0.5],
      [after + w / 2 + g, rightY + 0.5],
      [middleX + 0.5, middle],
    ];
    // Labeling: two steps further out before covering a chosen candidate (a
    // candidate on the frame's edge has few spots of its own). On the
    // Instruction tab there is nothing to keep off, and these are not tried.
    if (keepOff.field || keepOff.rects?.length)
      spots.splice(
        spots.length - 1,
        0,
        [topX + 0.5, above - 2 * (h + g)],
        [bottomX + 0.5, below + 2 * (h + g)],
        [before - w - 2 * g, leftY + 0.5],
        [after + w + 2 * g, rightY + 0.5],
      );
    let best: { rect: Rect; cost: number } | null = null;
    for (const [order, [cx, cy]] of spots.entries()) {
      const x0 = Math.round(Math.min(Math.max(cx - w / 2, 0), width - w));
      const y0 = Math.round(Math.min(Math.max(cy - h / 2, 0), height - h));
      const rect = { x0, y0, x1: x0 + w, y1: y0 + h };
      const own = ownSum(shape, rect);
      const others = fieldSum(cover, rect) - own;
      let badges = 0;
      for (const other of placed) if (other) badges += overlap(rect, other);
      for (const other of keepOff.rects ?? []) badges += overlap(rect, other);
      const kept = keepOff.field ? fieldSum(keepOff.field, rect) : 0;
      const cost = others * 4 + badges * 1000 + kept * 200 + own + order * 0.5;
      if (!best || cost < best.cost) best = { rect, cost };
      if (others + badges + own + kept === 0) break;
    }
    return best!;
  }
  // In list order; then each badge that still covers something is tried
  // again against all the others (a later badge may have left it room).
  const placed: Array<Rect | null> = [];
  const costs: number[] = [];
  for (const shape of shapes) {
    const spot = spotFor(shape, placed);
    placed.push(spot.rect);
    costs.push(spot.cost);
  }
  for (const [index, shape] of shapes.entries()) {
    if (costs[index] < 1) continue;
    const kept = placed[index];
    placed[index] = null;
    const spot = spotFor(shape, placed);
    placed[index] = spot.cost < costs[index] ? spot.rect : kept;
  }
  return placed.map((rect) => ({
    left: ((rect!.x0 + rect!.x1) / 2 / width) * 100,
    top: ((rect!.y0 + rect!.y1) / 2 / height) * 100,
  }));
}

/**
 * The badge whose box holds a point, both in fractions of the picture (the
 * box's half size too); the last drawn wins. -1: none.
 */
export function badgeAt(
  places: BadgePlace[],
  half: { x: number; y: number },
  x: number,
  y: number,
): number {
  for (let index = places.length - 1; index >= 0; index -= 1) {
    const { left, top } = places[index];
    if (Math.abs(x - left / 100) <= half.x && Math.abs(y - top / 100) <= half.y)
      return index;
  }
  return -1;
}

/** The number a candidate goes by in the list ("후보 N"). */
export function candidateNumber(candidateId: string, index: number): string {
  return /-(\d+)$/.exec(candidateId)?.[1] ?? String(index + 1);
}
