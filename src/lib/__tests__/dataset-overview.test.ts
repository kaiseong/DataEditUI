import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DatasetDerivedList } from "../../components/workbench/dataset-derived-list";
import { DatasetRecentJobs } from "../../components/workbench/dataset-recent-jobs";
import { ProfileProvider } from "../../components/workbench/profile-context";
import { derivedDatasetLine, notReadyGuidance } from "../dataset-overview";
import { readLibraryLocation } from "../library-location";
import type { DatasetSummary } from "../workbench-api";

const dataset = {
  name: "pick_place_demo",
  storage_area: "raw" as const,
  codebase_version: "v2.1",
  available: true,
  readiness: "ready" as const,
};

describe("overview of a dataset that does not open", () => {
  test("a ready dataset needs no guidance", () => {
    expect(notReadyGuidance(dataset)).toBeNull();
  });

  test("each state says what happened and what to do, in Korean", () => {
    const missing = notReadyGuidance({ ...dataset, available: false });
    expect(missing?.title).toBe("폴더를 찾을 수 없습니다");
    expect(missing?.action).toContain("라이브러리에서 새로 확인");

    const incomplete = notReadyGuidance({
      ...dataset,
      readiness: "incomplete",
    });
    expect(incomplete?.title).toBe("필요한 파일이 없거나 끝이 잘렸습니다");
    expect(incomplete?.action).toContain("끝이 잘린 파일");
    expect(incomplete?.action).toContain("복사가 아직 끝나지 않았거나");

    const unsupported = notReadyGuidance({
      ...dataset,
      readiness: "unsupported",
      codebase_version: "v1.6",
    });
    expect(unsupported?.action).toContain("v1.6");
    expect(unsupported?.action).toContain("v2.0, v2.1, v3.0");
    expect(
      notReadyGuidance({
        ...dataset,
        readiness: "unsupported",
        codebase_version: null,
      })?.action,
    ).toContain("(없음)");

    expect(notReadyGuidance({ ...dataset, readiness: "invalid" })?.title).toBe(
      "메타정보나 파일 구조를 읽을 수 없습니다",
    );
  });

  test("the library link opens the list filtered to this dataset", () => {
    const missing = notReadyGuidance({ ...dataset, available: false });
    expect(readLibraryLocation(missing!.libraryHref.split("?")[1])).toEqual({
      source: "nas",
      query: "pick_place_demo",
      area: "raw",
      readiness: "missing",
      page: 0,
    });
    const incomplete = notReadyGuidance({
      ...dataset,
      storage_area: "derived",
      readiness: "incomplete",
    });
    expect(
      readLibraryLocation(incomplete!.libraryHref.split("?")[1]),
    ).toMatchObject({ area: "derived", readiness: "incomplete" });
  });
});

describe("latest jobs of a dataset", () => {
  test("starts by reading the list and links to the jobs page", () => {
    const html = renderToStaticMarkup(
      createElement(
        ProfileProvider,
        null,
        createElement(DatasetRecentJobs, { datasetId: "abc" }),
      ),
    );
    expect(html).toContain("이 데이터셋의 최근 작업");
    expect(html).toContain("작업 기록을 불러오는 중");
    // Every job of the dataset, not the whole record.
    expect(html).toContain('href="/jobs?dataset=abc"');
  });
});

describe("datasets made from a dataset", () => {
  const made: DatasetSummary = {
    id: "out-1",
    storage_area: "derived",
    relative_path: "curated/pick_place_demo_train",
    name: "pick_place_demo_train",
    codebase_version: "v3.0",
    readiness: "ready",
    robot_type: "rby1",
    total_episodes: 1200,
    total_frames: 360000,
    total_tasks: 1,
    fps: 30,
    fingerprint: "fp",
    scan_error: null,
    first_seen_at: "2026-11-14T03:00:00Z",
    last_seen_at: "2026-11-14T03:00:00Z",
    available: true,
  };
  const item = {
    dataset: made,
    trashed: false,
    job_id: "job-1",
    kind: "curation.materialize",
    finished_at: "2026-11-14T03:00:00Z",
  };

  test("each links to its overview with what made it", () => {
    const line = derivedDatasetLine(item);
    expect(line.name).toBe("pick_place_demo_train");
    expect(line.href).toBe("/datasets/out-1");
    expect(line.detail).toContain("선별·가공 데이터셋 생성");
    expect(line.detail).toContain("작업본 · 1,200 EP");
  });

  test("one in the trash is named without a link; a missing folder says so", () => {
    const trashed = derivedDatasetLine({ ...item, trashed: true });
    expect(trashed.href).toBeNull();
    expect(trashed.detail).toContain("휴지통에 있음");
    const missing = derivedDatasetLine({
      ...item,
      dataset: { ...made, available: false },
    });
    expect(missing.href).toBe("/datasets/out-1");
    expect(missing.detail).toContain("폴더를 찾을 수 없음");
  });

  test("the section starts by reading the list", () => {
    const html = renderToStaticMarkup(
      createElement(DatasetDerivedList, { datasetId: "abc" }),
    );
    expect(html).toContain("이 데이터셋으로 만든 데이터셋");
    expect(html).toContain("만든 데이터셋을 확인하는 중");
  });
});
