import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import SegmentationEditor from "../../segmentation-editor";
import { BatchEstimate, BulkProgress } from "../batch-progress";

const item = (
  job_status: string,
  started?: string,
  finished?: string,
  overall?: number,
) => ({
  id: `${job_status}-${started ?? ""}`,
  episode_index: 0,
  video_key: "wrist",
  preview_id: "p",
  review_status: "pending" as const,
  job_status,
  started_at: started,
  finished_at: finished,
  progress: overall === undefined ? null : { overall },
});

describe("step 3 progress renders on its own clock", () => {
  test("the batch estimate shows while previews remain", () => {
    const html = renderToStaticMarkup(
      createElement(BatchEstimate, {
        items: [
          item("succeeded", "2026-11-15T00:00:00Z", "2026-11-15T00:01:00Z"),
          item("queued"),
        ],
        active: true,
      }),
    );
    expect(html).toContain("전체 마스크 생성 1 / 2");
    expect(html).toContain('role="progressbar"');
  });

  test("a finished batch shows no estimate", () => {
    const html = renderToStaticMarkup(
      createElement(BatchEstimate, {
        items: [item("succeeded"), item("failed"), item("interrupted")],
        active: true,
      }),
    );
    expect(html).toBe("");
  });

  test("a bulk run shows its label and count", () => {
    const html = renderToStaticMarkup(
      createElement(BulkProgress, {
        bulk: { label: "일괄 승인", done: 3, total: 10, startedAt: Date.now() },
        active: false,
      }),
    );
    expect(html).toContain("일괄 승인 중 3 / 10");
    expect(html).toContain('aria-valuenow="3"');
  });
});

describe("the segmentation editor is memoized", () => {
  const editor = SegmentationEditor as unknown as {
    $$typeof: symbol;
    compare: (previous: object, next: object) => boolean;
  };

  test("a new initial draft alone renders nothing again", () => {
    expect(editor.$$typeof).toBe(Symbol.for("react.memo"));
    const shared = { host: null };
    expect(
      editor.compare(
        { datasetId: "d", sharedApply: shared, initialDraft: { prompts: [] } },
        { datasetId: "d", sharedApply: shared, initialDraft: { prompts: [] } },
      ),
    ).toBe(true);
  });

  test("any other new prop renders again", () => {
    expect(
      editor.compare(
        { datasetId: "d", sharedApply: { host: null } },
        { datasetId: "d", sharedApply: { host: null } },
      ),
    ).toBe(false);
    expect(
      editor.compare({ datasetId: "d" }, { datasetId: "d", active: true }),
    ).toBe(false);
  });
});
