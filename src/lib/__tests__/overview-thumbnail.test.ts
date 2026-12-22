import { expect, test } from "bun:test";
import {
  CLOSE_VIDEO_MARGIN,
  OPEN_VIDEO_MARGIN,
  THUMBNAIL_SCROLL_AREA,
  frameThumbnailSrc,
  releaseVideo,
  watchThumbnailDistance,
} from "@/components/overview-panel";

test("registered datasets show the server's JPEG of the frame the video would", () => {
  const base =
    "/api/v1/datasets/d-1/frame-thumbnails/videos/top/chunk-000/file-000.mp4";
  // A v3 episode inside a shared file: its own first frame, and the moment
  // 0.05 s before its end that the video was asked for.
  const v3 = { thumbnailUrl: base, firstFrameTime: 12.5, lastFrameTime: 45.95 };
  expect(frameThumbnailSrc(v3, false)).toBe(`${base}?t=12.5`);
  expect(frameThumbnailSrc(v3, true)).toBe(`${base}?t=45.95`);
  // A v2 episode file: its last frame, wherever the file ends.
  const v2 = { thumbnailUrl: base, firstFrameTime: 0, lastFrameTime: null };
  expect(frameThumbnailSrc(v2, false)).toBe(`${base}?t=0`);
  expect(frameThumbnailSrc(v2, true)).toBe(`${base}?last=true`);
  // A Hugging Face dataset keeps the browser's video.
  expect(frameThumbnailSrc({ ...v3, thumbnailUrl: null }, false)).toBeNull();
});

test("a closed thumbnail video drops its source and reloads empty", () => {
  const calls: string[] = [];
  releaseVideo({
    removeAttribute: (name: string) => calls.push(`remove ${name}`),
    load: () => calls.push("load"),
  });
  // Removing the source first makes load() abort the download.
  expect(calls).toEqual(["remove src", "load"]);
});

/** Records what watchThumbnailDistance asks of its observers. */
function fakeObservers() {
  const made: Array<{
    callback: IntersectionObserverCallback;
    options: IntersectionObserverInit | undefined;
    observed: Element[];
    disconnected: boolean;
  }> = [];
  class FakeObserver {
    private readonly record: (typeof made)[number];
    constructor(
      callback: IntersectionObserverCallback,
      options?: IntersectionObserverInit,
    ) {
      this.record = { callback, options, observed: [], disconnected: false };
      made.push(this.record);
    }
    observe(target: Element) {
      this.record.observed.push(target);
    }
    disconnect() {
      this.record.disconnected = true;
    }
  }
  const report = (index: number, isIntersecting: boolean) =>
    made[index].callback(
      [{ isIntersecting } as IntersectionObserverEntry],
      made[index] as unknown as IntersectionObserver,
    );
  return {
    made,
    report,
    Observer: FakeObserver as unknown as typeof IntersectionObserver,
  };
}

test("thumbnails measure their distance inside the viewer's scroll area", () => {
  const scrollArea = { id: "workspace" } as unknown as Element;
  const asked: string[] = [];
  const thumbnail = {
    closest: (selector: string) => {
      asked.push(selector);
      return scrollArea;
    },
  } as unknown as Element;
  const { made, report, Observer } = fakeObservers();
  const seen: boolean[] = [];

  const stop = watchThumbnailDistance(thumbnail, (v) => seen.push(v), Observer);

  expect(asked).toEqual([THUMBNAIL_SCROLL_AREA]);
  // Both margins widen the scroll area itself; with the page as the root the
  // area would cut the thumbnail off at its edge whatever the margin.
  expect(made.map(({ options }) => options)).toEqual([
    { root: scrollArea, rootMargin: OPEN_VIDEO_MARGIN },
    { root: scrollArea, rootMargin: CLOSE_VIDEO_MARGIN },
  ]);
  expect(made.every(({ observed }) => observed[0] === thumbnail)).toBe(true);

  report(0, false); // still beyond the open margin: nothing changes
  report(0, true); // within it: the video opens
  report(1, true); // within the close margin: stays open
  report(1, false); // beyond it: the video closes
  expect(seen).toEqual([true, false]);

  stop();
  expect(made.every(({ disconnected }) => disconnected)).toBe(true);
});

test("outside the viewer the page is the root", () => {
  const thumbnail = { closest: () => null } as unknown as Element;
  const { made, Observer } = fakeObservers();
  watchThumbnailDistance(thumbnail, () => {}, Observer);
  expect(made.map(({ options }) => options?.root)).toEqual([null, null]);
});
