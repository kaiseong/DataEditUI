/**
 * The viewer's camera row: every shown camera at one common video
 * height, as large as the row's width allows, so a window of usual size
 * (1440×900, 1100×900) keeps all of them on one line above the playback bar.
 */

/** The widest a camera's video is drawn (a 400px well less its 16px of
 * padding). */
export const CAMERA_MAX_WIDTH = 384;
/** The tallest a video is drawn: a 3:4 camera at that width. */
export const CAMERA_MAX_HEIGHT = 512;
/** Below this the row stops shrinking and wraps instead. */
export const CAMERA_MIN_HEIGHT = 120;

/**
 * The video widths (whole pixels) for cameras of the given aspect ratios
 * (width / height) in a row `rowWidth` wide: each well adds `chrome` px
 * around its video and wells stand `gap` px apart. The common height is the
 * largest one, at most `maxHeight`, whose widths (each at most `maxWidth`)
 * fit; when even `minHeight` does not fit, the widths for `minHeight`.
 */
export function cameraRowWidths(
  aspects: readonly number[],
  rowWidth: number,
  {
    gap = 8,
    chrome = 16,
    maxWidth = CAMERA_MAX_WIDTH,
    maxHeight = CAMERA_MAX_HEIGHT,
    minHeight = CAMERA_MIN_HEIGHT,
  }: {
    gap?: number;
    chrome?: number;
    maxWidth?: number;
    maxHeight?: number;
    minHeight?: number;
  } = {},
): number[] {
  const valid = aspects.map((aspect) =>
    Number.isFinite(aspect) && aspect > 0 ? aspect : 4 / 3,
  );
  const widthsAt = (height: number) =>
    valid.map((aspect) => Math.floor(Math.min(maxWidth, height * aspect)));
  const room =
    rowWidth - valid.length * chrome - Math.max(0, valid.length - 1) * gap;
  const fits = (height: number) =>
    widthsAt(height).reduce((sum, width) => sum + width, 0) <= room;
  const top = Math.max(minHeight, maxHeight);
  if (!valid.length || fits(top)) return widthsAt(top);
  if (!fits(minHeight)) return widthsAt(minHeight);
  let low = minHeight;
  let high = top;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle;
  }
  return widthsAt(low);
}

/** A well's name line (the camera's name and its two buttons) above the video. */
export const CAMERA_CAPTION_HEIGHT = 30;

/**
 * The room from `element`'s top down to the playback bar (about 74px, and
 * 24px of air above it) with the episode's column scrolled to its top: what
 * is seen of the element without scrolling.
 */
export function roomAbovePlaybackBar(element: HTMLElement): number {
  const scrolled =
    element.closest<HTMLElement>(".episode-workspace-main")?.scrollTop ?? 0;
  return Math.round(
    window.innerHeight -
      (element.getBoundingClientRect().top + scrolled) -
      24 -
      74,
  );
}

/**
 * The room for the cameras' videos and name lines under `row`'s top. Above the
 * charts: to the playback bar with the episode's column scrolled to its top,
 * less 22px for a camera's name line (measured in a scrolled column, as when
 * the tab bar wraps while the next episode loads, the scrolled distance would
 * count as room and the videos grow under the playback bar). In a box: the part
 * of its column seen without scrolling (the column is as tall as the 3D panel,
 * which may reach under the playback bar; the column's own height, not the
 * box's: the box is held to the room and would only ever measure smaller).
 */
export function cameraRoom(row: HTMLElement, layout: "row" | "box"): number {
  if (layout === "row") return roomAbovePlaybackBar(row) - 22;
  const box = row.getBoundingClientRect();
  const column = row.parentElement?.getBoundingClientRect() ?? box;
  return Math.min(
    Math.floor(column.bottom - box.top),
    roomAbovePlaybackBar(row),
  );
}

/**
 * Calls `measure` when the window or the episode's column changes size, or
 * an item of the column comes or goes: the tab bar above the column wrapping
 * to a second line (a notice, 「에피소드 N 불러오는 중…」) moves everything in
 * it down without resizing the window, and the episode's title above the
 * videos (in 「에피소드 보기」; 「언어 주석」 shows it below them) moves what
 * stands under it. Returns the clean-up.
 */
export function watchEpisodeColumn(
  element: HTMLElement,
  measure: () => void,
): () => void {
  window.addEventListener("resize", measure);
  const column = element.closest<HTMLElement>(".episode-workspace-main");
  const resized = column ? new ResizeObserver(measure) : null;
  const changed = column ? new MutationObserver(measure) : null;
  if (column) {
    resized?.observe(column);
    changed?.observe(column, { childList: true });
  }
  return () => {
    window.removeEventListener("resize", measure);
    resized?.disconnect();
    changed?.disconnect();
  };
}

/** [width, height] of a video as info.json records it: where its names say,
 *  when they name both; else by place, [height, width, channels] or [height,
 *  width], but a shape whose first value is a channel count (1, 3 or 4) and
 *  whose last is not as [channels, height, width]. undefined when it does not
 *  say (no shape, another number of values, a size of 0). */
export function videoFeatureSize(
  feature: { shape?: readonly number[]; names?: unknown } | undefined,
): [number, number] | undefined {
  if (!feature?.shape) return undefined;
  const { shape } = feature;
  const names = Array.isArray(feature.names) ? feature.names : [];
  let width: number;
  let height: number;
  if (names.includes("width") && names.includes("height")) {
    width = shape[names.indexOf("width")];
    height = shape[names.indexOf("height")];
  } else {
    if (shape.length !== 2 && shape.length !== 3) return undefined;
    const channels = (value: number) => [1, 3, 4].includes(value);
    const first =
      shape.length === 3 && channels(shape[0]) && !channels(shape[2]);
    width = shape[first ? 2 : 1];
    height = shape[first ? 1 : 0];
  }
  return width > 0 && height > 0 ? [width, height] : undefined;
}

/** The length of what every name begins with, up to and with a dot (0 when
 *  there is one name, or a name would be left empty). */
export function commonNamePrefix(names: string[]): number {
  if (names.length < 2) return 0;
  let length = names[0].lastIndexOf(".") + 1;
  for (const name of names)
    while (length > 0 && !name.startsWith(names[0].slice(0, length)))
      // the dot before the one the prefix ends with (none before a prefix
      // of one dot: lastIndexOf would find that dot again)
      length = length >= 2 ? names[0].lastIndexOf(".", length - 2) + 1 : 0;
  return names.some((name) => name.length <= length) ? 0 : length;
}

/** The shape (width / height) a camera is laid out and drawn at: the one its
 *  video told, else the one info.json records, else 4:3. A shape that is not
 *  a number from 1:20 to 20:1 (broken) counts as 4:3. */
export function cameraAspect(told?: number, recorded?: number): number {
  const aspect = told ?? recorded;
  return aspect !== undefined && aspect >= 1 / 20 && aspect <= 20
    ? aspect
    : 4 / 3;
}

export type CameraBoxLayout = {
  /** Each camera's video width (whole pixels). */
  widths: number[];
  /** The cameras (by index, never 0) that begin a new line. */
  lineStarts: number[];
  /** The lines are taller together than the box, which then scrolls (only
   *  when the cameras do not fit even made smaller, see below). */
  scrolls: boolean;
};

/**
 * The cameras shown beside the 3D view, in a box `boxWidth` × `boxHeight`:
 * which cameras share a line and how wide each video is. A line's cameras
 * have one video height, as large as the box's width allows (each video at
 * most `maxWidth` × `maxHeight`: a landscape video held at `maxWidth` is
 * lower than the rest of its line). Cameras of one shape are drawn at one
 * size (their lines within a pixel of height): a line is no taller than the
 * smallest video a shape it holds has on another line. Lines taller together
 * than the box (each is `caption` + `chrome` px taller than its video, and
 * they stand `rowGap` px apart) give up height from the tallest down (one
 * limit for all), none under `minHeight` (or than it already is). Of the ways
 * to cut the camera list into lines that fit so, the one that shows the most
 * video area (then the fewest lines); a camera too wide for the box at
 * `minHeight` stands alone on its line there, as wide as the box.
 *
 * When none fits, a video may be as small as half of `minHeight` (a camera
 * not that tall alone in the box: as tall as it is there). Every cut gives up
 * height the same way without a floor (a line too wide for the box at
 * `minHeight` from the height the box's width allows it): the one whose
 * smallest video (at the height of its line, against the least it may be) is
 * largest, then of two the same in size (every video within a pixel of
 * height, or areas within a pixel of width on every video) the one with fewer
 * lines, else the one with more video area, if no video is under the least it
 * may be. Else every line at the least its videos may be, in the cut, of
 * those whose lines fit the box's width so, that needs the least height,
 * then the fewest lines, then the narrowest widest line: the box scrolls when
 * that is taller than it. A shape that is not a number from 1:20 to 20:1
 * (unknown or broken) counts as 4:3 (`cameraAspect`).
 */
export function cameraBoxLayout(
  aspects: readonly number[],
  boxWidth: number,
  boxHeight: number,
  {
    gap = 8,
    rowGap = 12,
    chrome = 16,
    caption = CAMERA_CAPTION_HEIGHT,
    maxWidth = CAMERA_MAX_WIDTH,
    maxHeight = CAMERA_MAX_HEIGHT,
    minHeight = CAMERA_MIN_HEIGHT,
  }: {
    gap?: number;
    rowGap?: number;
    chrome?: number;
    caption?: number;
    maxWidth?: number;
    maxHeight?: number;
    minHeight?: number;
  } = {},
): CameraBoxLayout {
  const valid = aspects.map((aspect) => cameraAspect(aspect));
  const count = valid.length;
  if (!count) return { widths: [], lineStarts: [], scrolls: false };
  const total = (values: number[]) =>
    values.reduce((sum, value) => sum + value, 0);
  /** The layout, and whether its lines (each as tall as its tallest video)
   *  are taller together than the box. */
  const laidOut = (widths: number[], lineStarts: number[]) => {
    const bounds = [0, ...lineStarts, count];
    const height = bounds.slice(0, -1).reduce((sum, start, i) => {
      const videos = widths
        .slice(start, bounds[i + 1])
        .map((width, k) => width / valid[start + k]);
      return sum + caption + chrome + Math.max(...videos);
    }, lineStarts.length * rowGap);
    return { widths, lineStarts, scrolls: height > boxHeight + 0.5 };
  };
  const widthsAt = (line: number[], height: number) =>
    line.map((aspect) => Math.floor(Math.min(maxWidth, height * aspect)));
  /** A video's height in a line `height` tall (its width at most maxWidth). */
  const videoHeight = (aspect: number, height: number) =>
    Math.min(height, maxWidth / aspect);
  /** Each line lowered to the smallest video height a shape it holds (its
   *  aspect to 0.1 %) has on any line; a lowered line can lower others. */
  const oneSizePerShape = (lines: number[][], heights: number[]) => {
    const shape = (aspect: number) => Math.round(aspect * 1000);
    let next = heights;
    for (let pass = 0; pass < lines.length; pass++) {
      const least = new Map<number, number>();
      lines.forEach((line, i) => {
        for (const aspect of line)
          least.set(
            shape(aspect),
            Math.min(
              least.get(shape(aspect)) ?? Infinity,
              videoHeight(aspect, next[i]),
            ),
          );
      });
      const lowered = next.map((height, i) =>
        lines[i].reduce((value, aspect) => {
          const smallest = least.get(shape(aspect)) ?? Infinity;
          return videoHeight(aspect, value) > smallest + 1
            ? Math.min(value, Math.floor(smallest))
            : value;
        }, height),
      );
      if (lowered.every((height, i) => height === next[i])) break;
      next = lowered;
    }
    return next;
  };
  /** Lines taller together than `room` give up height from the tallest down
   *  (one limit for all), none under its floor (the floors fit). */
  const fromTheTallest = (
    heights: number[],
    floors: number[],
    room: number,
  ) => {
    if (total(heights) <= room) return heights;
    const at = (limit: number) =>
      heights.map((height, i) => Math.max(floors[i], Math.min(height, limit)));
    let low = 0;
    let high = Math.max(...heights);
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (total(at(middle)) <= room) low = middle;
      else high = middle;
    }
    return at(low);
  };
  /** The tallest video height at which a line fits the box's width (0: none),
   *  however small: for when no cut fits at the floors. */
  const widestHeight = (line: number[]) => {
    const room = boxWidth - line.length * chrome - (line.length - 1) * gap;
    if (room < 0) return 0;
    const fits = (height: number) => total(widthsAt(line, height)) <= room;
    let low = 0;
    let high = Math.min(
      maxHeight,
      Math.floor(Math.max(...line.map((aspect) => maxWidth / aspect))),
    );
    if (fits(high)) return high;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (fits(middle)) low = middle;
      else high = middle;
    }
    return low;
  };
  /** The video height of a line as large as the box's width allows, no
   *  higher than its tallest video is at `maxWidth`. 0: the line does not
   *  fit the width at `minHeight` (a camera alone on its line always fits:
   *  as wide as the box, the tallest it fits, when it is too wide at
   *  `minHeight`). */
  const lineHeight = (line: number[]) => {
    const room = boxWidth - line.length * chrome - (line.length - 1) * gap;
    const fits = (height: number) => total(widthsAt(line, height)) <= room;
    const top = Math.min(
      maxHeight,
      Math.floor(Math.max(...line.map((aspect) => maxWidth / aspect))),
    );
    let low = Math.min(minHeight, top);
    if (!fits(low)) {
      if (line.length > 1) return 0;
      return widestHeight(line);
    }
    if (fits(top)) return top;
    let high = top;
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (fits(middle)) low = middle;
      else high = middle;
    }
    return low;
  };
  // Every way to cut a short list; a long one only into lines of equal length.
  const cuts: number[][] = [];
  if (count <= 8)
    for (let mask = 0; mask < 1 << Math.max(0, count - 1); mask++)
      cuts.push(
        Array.from({ length: count - 1 }, (_, i) => i + 1).filter(
          (index) => mask & (1 << (index - 1)),
        ),
      );
  else
    for (let perLine = 1; perLine <= count; perLine++)
      cuts.push(
        Array.from({ length: count - 1 }, (_, i) => i + 1).filter(
          (index) => index % perLine === 0,
        ),
      );
  /** The video area of a layout. */
  const areaOf = (widths: number[]) =>
    total(widths.map((width, i) => (width * width) / valid[i]));
  /** A cut's lines, and the index of the camera each line begins with. */
  const linesOf = (lineStarts: number[]) => {
    const bounds = [0, ...lineStarts, count];
    const lines = bounds
      .slice(0, -1)
      .map((start, i) => valid.slice(start, bounds[i + 1]));
    return { lines, bounds };
  };
  // for when no cut fits: the least each video may be, half of minHeight, or
  // as tall as the camera is alone in the box when that is less
  const least = valid.map((aspect) =>
    Math.min(Math.floor(minHeight / 2), widestHeight([aspect])),
  );
  let best: { widths: number[]; lineStarts: number[]; area: number } | null =
    null;
  // and the squeezed cut whose smallest video, against the least it may be,
  // is largest, then the one with the most video area
  let squeezed: {
    widths: number[];
    lineStarts: number[];
    kept: number;
    area: number;
    /** Each video's height, at the height of its line. */
    tall: number[];
  } | null = null;
  for (const lineStarts of cuts) {
    const { lines, bounds } = linesOf(lineStarts);
    const natural = lines.map(lineHeight);
    const room =
      boxHeight -
      lines.length * (caption + chrome) -
      (lines.length - 1) * rowGap;
    // a line is never made lower than minHeight (or than it already is)
    const floors = natural.map((height) => Math.min(minHeight, height));
    const over = total(floors) - room;
    const tooSmall = natural.some((height) => height < 1);
    if (tooSmall || over > 0) {
      if (best) continue;
      const highest = natural.map((height, i) =>
        height < 1 ? widestHeight(lines[i]) : Math.min(minHeight, height),
      );
      if (room > 0 && highest.every((height) => height >= 1)) {
        // from the tallest down, one limit for all (one factor for every line
        // would take the low lines under half of minHeight where one limit
        // keeps them at it)
        const heights = oneSizePerShape(
          lines,
          fromTheTallest(
            highest,
            highest.map(() => 0),
            room,
          ),
        );
        const widths = lines.flatMap((line, i) => widthsAt(line, heights[i]));
        // each video at the height of its line (width ÷ aspect is a whole
        // width's: a 16:9 video in a line 60px tall would count as 59.6), over
        // the least it may be (never 0 here: its line is a pixel tall)
        const kept = Math.min(
          ...lines.flatMap((line, i) =>
            line.map(
              (aspect, k) =>
                videoHeight(aspect, heights[i]) / least[bounds[i] + k],
            ),
          ),
        );
        // then, of two the same in size, the one with fewer lines (of as many,
        // the first seen), else the one with more video area (so a camera
        // pinned at its least, too wide to grow, does not decide on the fewest
        // lines alone). The same: every video within a pixel of the other's
        // height (else a box a pixel taller could take five 16:9 cameras from
        // three lines to four and back), or areas within a pixel of width on
        // every video (rounding: a wrist 1px wider alone on a third line is not
        // worth it). Each cut is compared in turn with the best so far.
        const area = areaOf(widths);
        const tall = lines.flatMap((line, i) =>
          line.map((aspect) => videoHeight(aspect, heights[i])),
        );
        const pixel = total(
          widths.map((width, i) => (2 * width + 1) / valid[i]),
        );
        const previous = squeezed;
        const same =
          previous !== null &&
          (tall.every(
            (height, i) => Math.abs(height - previous.tall[i]) <= 1 + 1e-9,
          ) ||
            Math.abs(area - previous.area) < pixel);
        if (
          !previous ||
          kept > previous.kept + 1e-9 ||
          (kept >= previous.kept - 1e-9 &&
            (same
              ? lineStarts.length < previous.lineStarts.length
              : area > previous.area))
        )
          squeezed = { widths, lineStarts, kept, area, tall };
      }
      continue;
    }
    const heights = fromTheTallest(
      oneSizePerShape(lines, natural),
      floors,
      room,
    );
    const widths = lines.flatMap((line, i) => widthsAt(line, heights[i]));
    const area = areaOf(widths);
    // equal within rounding: the same widths in another order of summing
    const same =
      best !== null &&
      Math.abs(area - best.area) <=
        1e-9 * Math.max(1, Math.abs(area), Math.abs(best.area));
    if (
      !best ||
      (same ? lineStarts.length < best.lineStarts.length : area > best.area)
    )
      best = { widths, lineStarts, area };
  }
  if (best) return laidOut(best.widths, best.lineStarts);
  if (squeezed && squeezed.kept >= 1 - 1e-9)
    return laidOut(squeezed.widths, squeezed.lineStarts);
  // Else every line at the least its videos may be, in the cut, of those
  // whose lines fit the box's width so, that needs the least height, then
  // the fewest lines, then the narrowest widest line (two and two, not one
  // and three). A camera alone on its line always fits (as wide as the box),
  // so there is always one.
  let lowest: {
    widths: number[];
    lineStarts: number[];
    height: number;
    lines: number;
    widest: number;
  } = { widths: [], lineStarts: [], height: Infinity, lines: 0, widest: 0 };
  for (const lineStarts of cuts) {
    const { lines, bounds } = linesOf(lineStarts);
    const heights = lines.map((line, i) =>
      Math.max(...line.map((_, k) => least[bounds[i] + k])),
    );
    if (
      lines.some(
        (line, i) =>
          line.length > 1 &&
          total(widthsAt(line, heights[i])) >
            boxWidth - line.length * chrome - (line.length - 1) * gap,
      )
    )
      continue;
    const height =
      total(heights) +
      lines.length * (caption + chrome) +
      (lines.length - 1) * rowGap;
    const widest = Math.max(
      ...lines.map(
        (line, i) =>
          total(widthsAt(line, heights[i])) +
          line.length * chrome +
          (line.length - 1) * gap,
      ),
    );
    if (
      height < lowest.height ||
      (height === lowest.height &&
        (lines.length < lowest.lines ||
          (lines.length === lowest.lines && widest < lowest.widest)))
    ) {
      const sized = oneSizePerShape(lines, heights);
      lowest = {
        widths: lines.flatMap((line, i) => widthsAt(line, sized[i])),
        lineStarts,
        height,
        lines: lines.length,
        widest,
      };
    }
  }
  return laidOut(lowest.widths, lowest.lineStarts);
}
