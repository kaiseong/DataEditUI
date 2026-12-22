/**
 * Pixel maths of the sample fills over the frame (segmentation step 1): a
 * sample's per-object mask (object-<id>.png, white = the object) becomes a
 * fill path, an outline path and the place of the name label. No DOM here.
 */

/** A mask's box in mask pixels; x1 and y1 are one past the last pixel. */
export type MaskBounds = { x0: number; y0: number; x1: number; y1: number };

/** Which objects of a sample are filled: the ones it found and wrote a mask of. */
export function sampleFillIds(sample: {
  object_masks?: Record<string, number>;
  robot_objects?: Array<{ object_id: number; area_pixels: number }>;
  artifacts: Record<string, string>;
}): number[] {
  const areas = new Map<number, number>();
  for (const [id, area] of Object.entries(sample.object_masks ?? {}))
    areas.set(Number(id), area);
  for (const item of sample.robot_objects ?? [])
    areas.set(
      item.object_id,
      Math.max(areas.get(item.object_id) ?? 0, item.area_pixels),
    );
  return [...areas]
    .filter(
      ([id, area]) =>
        Number.isInteger(id) && area > 0 && !!sample.artifacts[maskName(id)],
    )
    .map(([id]) => id)
    .sort((left, right) => left - right);
}

/** The sample artifact that holds one object's mask. */
export function maskName(id: number): string {
  return `object-${id}.png`;
}

/**
 * RGBA pixels to a mask: 1 where the pixel is the object. Luminance times the
 * pixel's own alpha is the mask's alpha; half or more counts as the object.
 */
export function maskFromRgba(
  rgba: ArrayLike<number>,
  width: number,
  height: number,
): Uint8Array {
  const mask = new Uint8Array(width * height);
  for (let index = 0; index < mask.length; index += 1) {
    const at = index * 4;
    const luminance =
      (rgba[at] * 299 + rgba[at + 1] * 587 + rgba[at + 2] * 114) / 1000;
    mask[index] = (luminance * rgba[at + 3]) / 255 >= 128 ? 1 : 0;
  }
  return mask;
}

/** The box around the mask's pixels, or null when it has none. */
export function maskBounds(
  mask: Uint8Array,
  width: number,
  height: number,
): MaskBounds | null {
  let x0 = width;
  let y0 = height;
  let x1 = 0;
  let y1 = 0;
  for (let y = 0; y < height; y += 1)
    for (let x = 0; x < width; x += 1)
      if (mask[y * width + x]) {
        if (x < x0) x0 = x;
        if (x >= x1) x1 = x + 1;
        if (y < y0) y0 = y;
        y1 = y + 1;
      }
  return x1 > x0 ? { x0, y0, x1, y1 } : null;
}

/** The mask as an SVG path in mask pixels: one rectangle per run of a row. */
export function maskFillPath(
  mask: Uint8Array,
  width: number,
  height: number,
): string {
  const parts: string[] = [];
  for (let y = 0; y < height; y += 1) {
    let start = -1;
    for (let x = 0; x <= width; x += 1) {
      const inside = x < width && mask[y * width + x] === 1;
      if (inside && start < 0) start = x;
      else if (!inside && start >= 0) {
        parts.push(`M${start} ${y}h${x - start}v1h${start - x}z`);
        start = -1;
      }
    }
  }
  return parts.join("");
}

/**
 * The mask's edge as an SVG path in mask pixels: the lines between an object
 * pixel and a pixel outside it (or the picture's border), runs joined. Stroked
 * at a fixed width it is the outline at every zoom.
 */
export function maskEdgePath(
  mask: Uint8Array,
  width: number,
  height: number,
): string {
  const at = (x: number, y: number) =>
    x >= 0 && y >= 0 && x < width && y < height ? mask[y * width + x] : 0;
  const parts: string[] = [];
  // Lines along the top of row y (between row y - 1 and row y).
  for (let y = 0; y <= height; y += 1) {
    let start = -1;
    for (let x = 0; x <= width; x += 1) {
      const edge = x < width && at(x, y - 1) !== at(x, y);
      if (edge && start < 0) start = x;
      else if (!edge && start >= 0) {
        parts.push(`M${start} ${y}h${x - start}`);
        start = -1;
      }
    }
  }
  // Lines along the left of column x (between column x - 1 and column x).
  for (let x = 0; x <= width; x += 1) {
    let start = -1;
    for (let y = 0; y <= height; y += 1) {
      const edge = y < height && at(x - 1, y) !== at(x, y);
      if (edge && start < 0) start = y;
      else if (!edge && start >= 0) {
        parts.push(`M${x} ${start}v${y - start}`);
        start = -1;
      }
    }
  }
  return parts.join("");
}

/**
 * Where the name label hangs: the top-left corner of the mask's box, in
 * percent of the picture. The style sheet lifts it above the corner and keeps
 * it inside the frame.
 */
export function labelAnchor(
  bounds: MaskBounds,
  width: number,
  height: number,
): { left: number; top: number } {
  return {
    left: (bounds.x0 / width) * 100,
    top: (bounds.y0 / height) * 100,
  };
}
