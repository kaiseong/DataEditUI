import { describe, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { jobLabel } from "../job-presentation";
import type { Job } from "../workbench-api";

let pathname = "/augment";
// The band reads the dataset context (its tab title), whose module
// imports the router hooks too.
mock.module("next/navigation", () => ({
  usePathname: () => pathname,
  useRouter: () => ({}),
  useSearchParams: () => new URLSearchParams(),
}));

const {
  bandWaitEntry,
  jobInputDataset,
  trackMedia,
  UnknownAddressContext,
  WorkbenchBand,
} = await import("../../components/workbench/workbench-band");

const NOW = Date.parse("2026-11-28T10:00:00Z");
const DATASET = "5f0e1d2c-3b4a-4968-8776-655443322110";
const OTHER = "0e1b6c8d-2b55-4e8e-9d0a-5d4b1b7a4c11";

function job(fields: Partial<Job>): Job {
  return {
    id: "job",
    kind: "segmentation.preview",
    queue_name: "gpu",
    status: "running",
    profile_id: "p",
    payload: {},
    result: null,
    error_code: null,
    error_message: null,
    idempotency_key: "k",
    rq_job_id: null,
    created_at: "2026-11-28T09:00:00Z",
    enqueued_at: null,
    started_at: null,
    finished_at: null,
    cancellation_requested: false,
    cancellation_requested_at: null,
    cancellation_guarded_at: null,
    ...fields,
  };
}

describe("band wait entry", () => {
  test("reads the input dataset from the payload or a segmentation spec", () => {
    expect(jobInputDataset(job({ payload: { dataset_id: DATASET } }))).toBe(
      DATASET,
    );
    expect(
      jobInputDataset(job({ payload: { spec: { dataset_id: DATASET } } })),
    ).toBe(DATASET);
    expect(jobInputDataset(job({ payload: { source_ids: [DATASET] } }))).toBe(
      null,
    );
  });

  test("only a job whose input is exactly this dataset", () => {
    const merge = job({
      id: "merge",
      kind: "datasets.merge",
      payload: { source_ids: [DATASET], output_name: DATASET },
    });
    const other = job({ id: "other", payload: { dataset_id: OTHER } });
    expect(bandWaitEntry([merge, other], { datasetId: DATASET }, NOW)).toBe(
      null,
    );
    expect(bandWaitEntry([other], { datasetId: "" }, NOW)).toBe(null);
    expect(bandWaitEntry([], { datasetId: DATASET }, NOW)).toBe(null);
  });

  test("the first running job wins over a queued one", () => {
    const queued = job({
      id: "q",
      status: "queued",
      queue_position: 2,
      payload: { dataset_id: DATASET },
    });
    const running = job({
      id: "r",
      payload: { spec: { dataset_id: DATASET } },
      started_at: "2026-11-28T09:58:00Z",
      progress: {
        stage: "preview",
        completed: 31,
        total: 50,
        unit: "frames",
        elapsed_seconds: 120,
        overall: 0.62,
      },
    });
    // 120 s for 62 % ⇒ about 74 s more
    expect(
      bandWaitEntry([queued, running], { datasetId: DATASET }, NOW),
    ).toEqual({
      label: `${jobLabel({ kind: "segmentation.preview" })} · 62%`,
      percent: 62,
      detail: "약 1분 남음",
    });
    expect(bandWaitEntry([queued], { datasetId: DATASET }, NOW)).toEqual({
      label: jobLabel({ kind: "segmentation.preview" }),
      percent: null,
      detail: "대기 중 · 2번째",
    });
  });

  test("no estimate reads 실행 중; a job id is followed exactly", () => {
    const scan = job({ id: "scan", kind: "datasets.scan" });
    expect(bandWaitEntry([scan], { jobId: "scan" }, NOW)).toEqual({
      label: jobLabel({ kind: "datasets.scan" }),
      percent: null,
      detail: "실행 중",
    });
    expect(bandWaitEntry([scan], { jobId: "other" }, NOW)).toBe(null);
  });
});

describe("media under the band", () => {
  function band() {
    const attributes = new Map<string, string>();
    return {
      attributes,
      setAttribute: (name: string, value: string) =>
        void attributes.set(name, value),
      removeAttribute: (name: string) => void attributes.delete(name),
    };
  }
  const frame = { tagName: "VIDEO" } as unknown as Element;
  const box = (width: number, height: number) =>
    ({ width, height }) as DOMRectReadOnly;

  test("an intersecting frame turns the band solid; leaving clears it", () => {
    const target = band();
    const callback = trackMedia(target, new Set());
    callback([
      {
        target: frame,
        isIntersecting: true,
        boundingClientRect: box(640, 360),
      },
    ]);
    expect(target.attributes.get("data-over-media")).toBe("true");
    callback([
      {
        target: frame,
        isIntersecting: false,
        boundingClientRect: box(640, 360),
      },
    ]);
    expect(target.attributes.has("data-over-media")).toBe(false);
  });

  test("icons and avatars are no frame", () => {
    const target = band();
    trackMedia(
      target,
      new Set(),
    )([
      { target: frame, isIntersecting: true, boundingClientRect: box(24, 24) },
    ]);
    expect(target.attributes.has("data-over-media")).toBe(false);
  });
});

describe("band markup", () => {
  test("numeral and title come from the route; the frost is a leaf", () => {
    pathname = "/augment";
    const html = renderToStaticMarkup(
      createElement(WorkbenchBand, {
        name: "tray_sorting_01",
        line: "32 EP",
      }),
    );
    expect(html).toContain('<header class="workbench-page__heading"');
    expect(html).toContain('data-route="augment"');
    expect(html).toContain(
      '<i class="workbench-page__frost" aria-hidden="true"></i>',
    );
    expect(html).toContain(
      '<span class="workbench-band__numeral" aria-hidden="true">3</span>',
    );
    expect(html).toContain("<h1>영역 분할</h1>");
    expect(html).toContain(
      '<strong title="tray_sorting_01">tray_sorting_01</strong>',
    );
  });

  test("shared pages have no numeral; other routes use their own title", () => {
    pathname = "/library";
    const library = renderToStaticMarkup(createElement(WorkbenchBand, {}));
    expect(library).not.toContain("workbench-band__numeral");
    expect(library).toContain("<h1>라이브러리</h1>");
    pathname = "/viewer";
    expect(
      renderToStaticMarkup(
        createElement(WorkbenchBand, { title: "Hugging Face 데이터셋 보기" }),
      ),
    ).toContain("<h1>Hugging Face 데이터셋 보기</h1>");
    // the shell's fallback band on a route without a label: no empty h1
    expect(
      renderToStaticMarkup(createElement(WorkbenchBand, {})),
    ).not.toContain("<h1");
  });

  test("an unknown address that starts like a page is not that page", () => {
    pathname = "/jobs/abc";
    const html = renderToStaticMarkup(
      createElement(
        UnknownAddressContext.Provider,
        { value: true },
        createElement(WorkbenchBand, { title: "없는 화면" }),
      ),
    );
    expect(html).toContain("<h1>없는 화면</h1>");
    expect(html).not.toContain("작업 기록");
    expect(html).not.toContain("data-route");
    pathname = "/datasets/x/nothing";
    expect(
      renderToStaticMarkup(
        createElement(
          UnknownAddressContext.Provider,
          { value: true },
          createElement(WorkbenchBand, { title: "없는 화면" }),
        ),
      ),
    ).not.toContain("workbench-band__numeral");
  });
});

/** The JSX of every `<WorkbenchBand …/>` and of every control portalled into
 * the band's host, in the source files that render them. */
async function bandSlots(): Promise<[string, string][]> {
  const glob = new Bun.Glob("src/**/*.tsx");
  const slots: [string, string][] = [];
  for await (const path of glob.scan(".")) {
    if (path.includes("__tests__")) continue;
    const source = await Bun.file(path).text();
    for (const match of source.matchAll(/<WorkbenchBand\b/g)) {
      // the band is self-closing: it ends where the tag nesting returns to 0
      let depth = 0;
      let end = source.length;
      for (let at = match.index; at < source.length; at++) {
        if (source.startsWith("</", at) || source.startsWith("/>", at)) {
          depth--;
          if (depth === 0) {
            end = at + 2;
            break;
          }
        } else if (source[at] === "<" && /[A-Za-z>]/.test(source[at + 1]))
          depth++;
      }
      slots.push([path, source.slice(match.index, end)]);
    }
    for (const match of source.matchAll(
      /createPortal\(([\s\S]*?),\s*bandHost\s*,?\s*\)/g,
    ))
      slots.push([path, match[1]]);
  }
  return slots;
}

describe("nothing floats in the band", () => {
  test("no band slot renders a Hint", async () => {
    const slots = await bandSlots();
    // every page heading, the shell fallback, and the two moved controls
    expect(slots.length).toBeGreaterThanOrEqual(15);
    expect(
      slots
        .filter(([, jsx]) => /<Hint\b|workbench-hint/.test(jsx))
        .map(([path]) => path),
    ).toEqual([]);
  });

  test("each slot is one whole band element", async () => {
    for (const [path, jsx] of (await bandSlots()).filter(([, jsx]) =>
      jsx.startsWith("<WorkbenchBand"),
    )) {
      expect([path, jsx.endsWith("/>")]).toEqual([path, true]);
      expect([path, jsx.match(/<WorkbenchBand\b/g)?.length]).toEqual([path, 1]);
    }
  });
});
