import { describe, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  SegmentationBatch,
  SegmentationScope,
} from "@/lib/segmentation-api";
import {
  pickCountInput,
  rectOnScreen,
  rerunItemsText,
} from "@/lib/segmentation-review";
import { robotReleaseWords } from "../robot-body-bar";
import { candidateTrackLabel, seekVideoToFrame } from "../support";
import { WorkflowOutputCard } from "../workflow-output-card";
import { WorkflowScopeSelection } from "../workflow-scope-selection";

const noop = () => {};

describe("robot body objects that would release approvals", () => {
  const ref = { calibration_id: "c", role: "head" } as never;
  test("a newer calibration: notice, one button, one question with the count", () => {
    const words = robotReleaseWords({ front: ref, left: ref, right: ref }, 6);
    expect(words.notice).toContain("지금 캘리브레이션과 다릅니다");
    expect(words.notice).toContain("카메라 3대");
    expect(words.notice).toContain("승인 6건이 해제됩니다");
    expect(words.notice).toContain("아직 바꾸지 않았습니다");
    expect(words.button).toBe("모든 카메라 바꾸기");
    expect(words.question).toContain("승인 6건이 해제됩니다");
    expect(words.question.endsWith("계속할까요?")).toBe(true);
  });
  test("the switch turned off: removal words", () => {
    const words = robotReleaseWords({ front: null, left: null }, 2);
    expect(words.notice).toContain("지우면 승인 2건");
    expect(words.button).toBe("모든 카메라에서 지우기");
  });
  test("the count could not be read: says so instead of a number", () => {
    const words = robotReleaseWords({ front: ref }, null);
    expect(words.notice).toContain("미리 확인하지 못했습니다");
    expect(words.question).not.toContain("null");
  });
});

describe("review keys act only on what is on screen", () => {
  const view = { width: 1440, height: 900 };
  const rect = (top: number, height: number) => ({
    top,
    bottom: top + height,
    left: 0,
    right: 800,
    width: 800,
    height,
  });
  test("an editor with a quarter of the window or more in view counts", () => {
    expect(rectOnScreen(rect(-3000, 3300), view)).toBe(true);
    expect(rectOnScreen(rect(600, 400), view)).toBe(true);
    expect(rectOnScreen(rect(-100, 200), view)).toBe(false);
    expect(rectOnScreen(rect(800, 100), view)).toBe(true); // short, all in view
  });
  test("only a sliver at the edge (40–100 px): not on screen", () => {
    expect(rectOnScreen(rect(-3000, 3040), view)).toBe(false);
    expect(rectOnScreen(rect(-3000, 3100), view)).toBe(false);
    expect(rectOnScreen(rect(850, 400), view)).toBe(false);
  });
  test("scrolled above or below the window, or not drawn: not on screen", () => {
    expect(rectOnScreen(rect(-3268, 3000), view)).toBe(false);
    expect(rectOnScreen(rect(900, 400), view)).toBe(false);
    expect(rectOnScreen(rect(100, 0), view)).toBe(false);
  });
});

describe("a signal moves the result videos too", () => {
  test("a loaded video pauses on the frame's middle", () => {
    const pause = mock(noop);
    const video = {
      duration: 10,
      currentTime: 0,
      pause,
      addEventListener: mock(noop),
    };
    seekVideoToFrame(video as never, 77, 100);
    expect(pause).toHaveBeenCalled();
    expect(video.currentTime).toBeCloseTo(7.75);
  });
  test("a video without its length yet goes there when it knows it", () => {
    let listener: (() => void) | null = null;
    const video = {
      duration: Number.NaN,
      currentTime: 0,
      pause: mock(noop),
      addEventListener: (_: string, fn: () => void) => {
        listener = fn;
      },
    };
    seekVideoToFrame(video as never, 40, 80);
    expect(video.currentTime).toBe(0);
    video.duration = 8;
    (listener as unknown as () => void)();
    expect(video.currentTime).toBeCloseTo(4.05);
  });
});

function card(overrides: Record<string, unknown> = {}) {
  const batch = {
    id: "b",
    items: [{ episode_index: 1 }],
    source_stale: false,
  } as unknown as SegmentationBatch;
  return renderToStaticMarkup(
    createElement(WorkflowOutputCard, {
      outputName: "out",
      setOutputName: noop,
      setOutputNameEdited: noop,
      nameProblem: null,
      nameTaken: false,
      group: undefined,
      batch,
      exportScope: "batch",
      setExportScope: noop,
      approvedOnly: false,
      setApprovedOnly: noop,
      exportEpisodes: "processed",
      setExportEpisodes: noop,
      recomputeStatistics: false,
      setRecomputeStatistics: noop,
      includeAnnotations: false,
      setIncludeAnnotations: noop,
      exportBackground: "preview",
      setExportBackground: noop,
      exportMargin: null,
      setExportMargin: noop,
      sharedRender: {
        render_mode: "black",
        background_base64: "",
        edge_margin_px: 0,
      },
      datasetName: "ds",
      groupScope: false,
      exportApproved: 1,
      exportTotal: 1,
      exportEpisodeCount: 1,
      exportMin: 1,
      exportMax: 1,
      canExport: true,
      dirtyItems: new Set<string>(),
      busy: false,
      prepareAgain: noop,
      exportQueued: false,
      exportPending: false,
      setExportQueued: noop,
      exportBatch: async () => {},
      currentProfile: null,
      exportHistory: [],
      ...overrides,
    }),
  );
}

describe("the export button says what the request is doing", () => {
  test("idle, pending, registered", () => {
    expect(card()).toContain(">데이터셋 생성</button>");
    expect(card({ exportPending: true, busy: true })).toContain(
      ">등록 중…</button>",
    );
    expect(card({ exportQueued: true })).toContain(
      ">데이터셋 생성 등록됨</button>",
    );
  });
});

describe("the rerun question names how the videos ended", () => {
  const items = (statuses: string[]) =>
    statuses.map((job_status) => ({ job_status })) as never;
  test("failed and interrupted apart", () => {
    expect(
      rerunItemsText(
        items([...Array(9).fill("failed"), ...Array(3).fill("interrupted")]),
      ),
    ).toBe("실패한 영상 9개와 중단된 영상 3개");
  });
  test("one kind, three kinds", () => {
    expect(rerunItemsText(items(["failed", "failed"]))).toBe("실패한 영상 2개");
    expect(rerunItemsText(items(["failed", "interrupted", "cancelled"]))).toBe(
      "실패한 영상 1개, 중단된 영상 1개와 중지된 영상 1개",
    );
  });
});

describe("a confirm-queue card names its track, not the object again", () => {
  test("the track number alone", () => {
    expect(candidateTrackLabel("6-11")).toBe("후보 11");
    expect(candidateTrackLabel("odd")).toBe("후보 odd");
  });
});

describe("step 2's 개수 field and its buttons agree", () => {
  test("untouched: the default, no more than the dataset has", () => {
    expect(pickCountInput(null, 85, 2000)).toEqual({
      text: "85",
      count: 85,
      error: null,
    });
    expect(pickCountInput(null, 256, 32).count).toBe(32);
    expect(pickCountInput(null, 256, 0).count).toBe(256);
  });
  test("a usable count", () => {
    expect(pickCountInput("12", 85, 2000)).toEqual({
      text: "12",
      count: 12,
      error: null,
    });
  });
  test("empty, 0, negative, fractional or over the total: no count, a reason", () => {
    for (const text of ["", "0", "-3", "2.5", "99999"]) {
      const value = pickCountInput(text, 85, 2000);
      expect(value.text).toBe(text);
      expect(value.count).toBeNull();
      expect(value.error).toContain("1–2000");
    }
  });
  test("the buttons show the field's number and wait while it is not usable", () => {
    const scope = { episodes: [] } as unknown as SegmentationScope;
    const render = (text: string) =>
      renderToStaticMarkup(
        createElement(WorkflowScopeSelection, {
          episodes: [],
          setEpisodes: noop,
          allEpisodes: [0, 1, 2],
          episodeText: "",
          setEpisodeText: noop,
          episodeTextError: null,
          setEpisodeTextError: noop,
          pick: pickCountInput(text, 85, 3),
          setPickText: noop,
          coverageMarks: new Map(),
          coveredCount: 0,
          scope,
          chosenEpisodes: new Set<number>(),
          cameras: [],
          setCameras: noop,
          workflowCameras: [],
        }),
      );
    const ok = render("2");
    expect(ok).toContain("묶음에 없는 다음 2개");
    expect(ok).not.toContain('role="alert"');
    const bad = render("0");
    expect(bad).toContain("묶음에 없는 다음 0개");
    expect(bad).toMatch(/disabled=""[^>]*>묶음에 없는 다음 0개/);
    expect(bad).toContain("개수는 1–3 사이의 정수로 넣으세요.");
  });
});
