import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import DatasetRow from "../../components/workbench/dataset-row";
import {
  DatasetUsageDetails,
  DatasetUsageWarnings,
} from "../../components/workbench/dataset-usage-summary";
import {
  datasetPathHint,
  datasetSizeText,
  duplicateNameWarning,
  duplicateNames,
  fileCheckWarning,
  formatBytes,
  formatRegisteredDate,
  MISSING_LABEL,
  otherSegmentationOwners,
  READINESS_LABELS,
  scanErrorText,
  scanEstimate,
  scanProgressText,
  scanResultText,
  segmentationUsageLines,
  totalSizeText,
  workCountsText,
} from "../library-presentation";
import type { DatasetSummary, DatasetUsage, Job } from "../workbench-api";

const dataset: DatasetSummary = {
  id: "dataset-1",
  storage_area: "raw",
  relative_path: "hf/rainbowrobotics/pick-cup/revisions/1a2b3c4d5e6f",
  name: "pick-cup",
  codebase_version: "v3.0",
  readiness: "ready",
  robot_type: "rby1",
  total_episodes: 4,
  total_frames: 120,
  total_tasks: 1,
  fps: 30,
  fingerprint: "fp-1",
  scan_error: null,
  first_seen_at: "2026-11-14T03:00:00Z",
  last_seen_at: "2026-11-14T03:00:00Z",
  available: true,
  total_bytes: 1536 * 1024 * 1024,
};

const usage: DatasetUsage = {
  dataset_id: "dataset-1",
  segmentation: [
    { profile_id: "p1", profile_name: "박가람", workspaces: 3, batches: 1 },
    { profile_id: "p2", profile_name: "다른 사람", workspaces: 0, batches: 0 },
  ],
  current_version: { flags: 2, annotations: 1, recipes: 0 },
  previous_versions: { flags: 1, annotations: 0, recipes: 1 },
  same_content: [
    {
      id: "dataset-2",
      name: "pick-cup-moved",
      storage_area: "raw",
      relative_path: "lab/pick-cup-moved",
    },
  ],
};

describe("library presentation", () => {
  test("formats sizes with 1024-based units and a dash before a scan", () => {
    expect(formatBytes(null)).toBe("—");
    expect(formatBytes(undefined)).toBe("—");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KiB");
    expect(formatBytes(1536 * 1024 * 1024)).toBe("1.5 GiB");
    expect(formatBytes(200 * 1024 ** 3)).toBe("200 GiB");
  });

  test("shows the registration day and a dash for an unreadable date", () => {
    expect(formatRegisteredDate("2026-11-14T03:00:00Z")).toContain("2026");
    expect(formatRegisteredDate("not a date")).toBe("—");
  });

  test("tells same-named rows apart by revision or path tail", () => {
    expect(
      [...duplicateNames([{ name: "a" }, { name: "b" }, { name: "a" }])].sort(),
    ).toEqual(["a"]);
    expect(datasetPathHint(dataset)).toBe("revisions/1a2b3c4");
    expect(datasetPathHint({ relative_path: "lab/2026/pick-cup" })).toBe(
      "2026/pick-cup",
    );
    expect(datasetPathHint({ relative_path: "pick-cup" })).toBe("pick-cup");
  });

  test("counts linked work and names each profile's segmentation work", () => {
    expect(workCountsText(usage.current_version)).toBe("Flag 2 · 주석 1");
    expect(workCountsText({ flags: 0, annotations: 0, recipes: 0 })).toBe("");
    // The segmentation screen's words: saved objects per video, 작업 묶음.
    expect(segmentationUsageLines(usage)).toEqual([
      "박가람 프로필의 분할 작업: 저장된 객체가 있는 영상 3개 · 작업 묶음 1개",
    ]);
    const templates = {
      ...usage,
      segmentation: [
        {
          profile_id: "p2",
          profile_name: "다른 사람",
          workspaces: 0,
          batches: 0,
          templates: 1,
        },
      ],
    };
    expect(segmentationUsageLines(templates)).toEqual([
      "다른 사람 프로필의 분할 작업: 템플릿 1개",
    ]);
  });

  test("names only other users' segmentation work for the extra confirmation", () => {
    expect(otherSegmentationOwners([usage], "p1")).toEqual([]);
    expect(otherSegmentationOwners([usage], "p2")).toEqual(["박가람"]);
    expect(otherSegmentationOwners([usage], undefined)).toEqual(["박가람"]);
    expect(otherSegmentationOwners(null, "p2")).toEqual([]);
    expect(otherSegmentationOwners("failed", "p2")).toEqual([]);
  });

  test("adds up the size of the datasets being moved", () => {
    const gib = 1024 ** 3;
    expect(
      totalSizeText([{ total_bytes: gib }, { total_bytes: 2 * gib }]),
    ).toBe("합계 3.0 GiB");
    expect(totalSizeText([{ total_bytes: gib }, { total_bytes: null }])).toBe(
      "합계 1.0 GiB 이상(크기 미확인 1개 제외)",
    );
    // One wording for an unmeasured size, alone or for a single dataset.
    expect(totalSizeText([{}])).toBe("크기 미확인(새로 확인 후 표시)");
    expect(datasetSizeText(null)).toBe("크기 미확인(새로 확인 후 표시)");
    expect(datasetSizeText(3 * gib)).toBe("크기 3.0 GiB");
  });

  test("shows the scan's own progress line and its counts at the end", () => {
    const running: Pick<Job, "status" | "progress" | "started_at"> = {
      status: "running",
      started_at: "2026-11-14T03:00:00Z",
      progress: {
        stage: "scan",
        completed: 12,
        total: 0,
        unit: "items",
        elapsed_seconds: 3,
        current_item: "raw: 데이터셋 12개 발견",
      },
    };
    expect(scanProgressText(running, Date.parse("2026-11-14T03:00:15Z"))).toBe(
      "공유 저장소를 확인하고 있습니다 · 원본: 데이터셋 12개 발견 · 경과 15초",
    );
    expect(
      scanProgressText({ status: "queued", progress: null, started_at: null }),
    ).toContain("기다리고");
    expect(
      scanResultText({
        storage_areas: {
          raw: { discovered: 12, added: 2, missing: 1 },
          derived: { discovered: 30, added: 0, missing: 0 },
        },
      }),
    ).toBe(
      "공유 저장소 확인이 끝났습니다 · 원본 12개 · 작업본 30개 · 새로 2개 · 사라짐 1개",
    );
    expect(
      scanResultText({
        storage_areas: { raw: { discovered: 0, missing: 0, stale: 1 } },
      }),
    ).toContain("원본은 더 최근 확인 결과로 대신함");
  });

  test("adds the estimated share and remaining time while a scan runs", () => {
    const running: Pick<Job, "status" | "progress" | "started_at"> = {
      status: "running",
      started_at: "2026-11-14T03:00:00Z",
      progress: {
        stage: "scan",
        completed: 30,
        total: 0,
        unit: "items",
        elapsed_seconds: 20,
        current_item: "derived: 데이터셋 30개 발견",
        overall: 0.4,
      },
    };
    const now = Date.parse("2026-11-14T03:00:20Z");
    // 40 % in 20 s: about 30 s left.
    expect(scanEstimate(running, now)).toEqual({
      percent: 40,
      remainingSeconds: 30,
    });
    expect(scanProgressText(running, now)).toBe(
      "공유 저장소를 확인하고 있습니다 · 작업본: 데이터셋 30개 발견 · 약 40% · 남은 예상 약 30초 · 경과 20초",
    );
    expect(
      scanProgressText(running, Date.parse("2026-11-14T03:02:05Z")),
    ).toContain("경과 2분 5초");
    // A first scan (nothing registered yet) and a queued one have none.
    const unestimated = {
      ...running,
      progress: { ...running.progress!, overall: undefined },
    };
    expect(scanEstimate(unestimated, now)).toBeNull();
    expect(scanProgressText(unestimated, now)).not.toContain("%");
    expect(scanEstimate({ ...running, status: "queued" }, now)).toBeNull();
  });

  test("a duplicate name only warns and says how to save anyway", () => {
    const message = duplicateNameWarning("pick-cup", [
      { storage_area: "raw", relative_path: "lab/pick-cup" },
    ]);
    expect(message).toContain("1개");
    expect(message).toContain("원본 lab/pick-cup");
    expect(message).toContain("한 번 더");
  });
});

describe("library rows and linked work", () => {
  test("a row shows size, registration day and the path hint for a shared name", () => {
    const html = renderToStaticMarkup(
      createElement(DatasetRow, {
        dataset,
        onRenamed: () => undefined,
        pathHint: "revisions/1a2b3c4",
      }),
    );
    expect(html).toContain("1.5 GiB");
    expect(html).toContain("등록일");
    expect(html).toContain("revisions/1a2b3c4");
    expect(html).toContain("열람 가능");
  });

  test("flags file counts short of info.json under the name", () => {
    const short: DatasetSummary = {
      ...dataset,
      file_check: {
        data_files: 3,
        video_files: { "observation.images.top": 2 },
        problems: [
          {
            what: "video",
            key: "observation.images.top",
            files: 2,
            expected: 3,
            exact: true,
          },
        ],
      },
    };
    const warning = fileCheckWarning(short);
    expect(warning?.badge).toBe("파일 수 확인 필요");
    expect(warning?.lines).toEqual([
      "영상(observation.images.top) 파일 2개 · info.json 기준 3개",
    ]);
    expect(warning?.advice).toContain("복사가 아직 끝나지 않았거나");
    expect(
      fileCheckWarning({
        file_check: {
          data_files: 0,
          video_files: {},
          problems: [
            { what: "data", key: null, files: 0, expected: 1, exact: false },
          ],
        },
      })?.lines,
    ).toEqual(["데이터(parquet) 파일 0개 · info.json 기준 1개 이상"]);
    expect(fileCheckWarning(dataset)).toBeNull();
    expect(
      fileCheckWarning({
        file_check: { data_files: 1, video_files: {}, problems: [] },
      }),
    ).toBeNull();

    const html = renderToStaticMarkup(
      createElement(DatasetRow, { dataset: short, onRenamed: () => undefined }),
    );
    expect(html).toContain("파일 수 확인 필요");
    // The readiness itself is unchanged.
    expect(html).toContain("열람 가능");
  });

  test("a v3.0 dataset is held to its meta/episodes, cut files first", () => {
    const recording = {
      file_check: {
        data_files: 2,
        video_files: { "observation.images.top": 1 },
        problems: [
          {
            what: "episodes" as const,
            key: null,
            files: 3,
            expected: 4,
            exact: true,
            basis: "info" as const,
            cut: 0,
          },
          {
            what: "data" as const,
            key: null,
            files: 2,
            expected: 2,
            exact: true,
            basis: "episodes" as const,
            cut: 1,
          },
          {
            what: "video" as const,
            key: "observation.images.top",
            files: 1,
            expected: 2,
            exact: true,
            basis: "episodes" as const,
            cut: 0,
          },
        ],
      },
    };
    const warning = fileCheckWarning(recording);
    expect(warning?.badge).toBe("잘린 파일 확인 필요");
    expect(warning?.lines).toEqual([
      "에피소드 목록(meta/episodes) 3개 · info.json 기준 4개",
      "데이터(parquet) 파일 2개 · meta/episodes 기준 2개 · 그중 끝부분이 잘린 파일 1개",
      "영상(observation.images.top) 파일 1개 · meta/episodes 기준 2개",
    ]);
    expect(warning?.advice).toContain("끝부분(footer)이 없는 parquet");
    // Without a cut file it is a count warning, as for v2.x.
    const copying = fileCheckWarning({
      file_check: {
        ...recording.file_check,
        problems: recording.file_check.problems.filter(
          (problem) => problem.what !== "data",
        ),
      },
    });
    expect(copying?.badge).toBe("파일 수 확인 필요");
    expect(copying?.advice).toContain("복사가 아직 끝나지 않았거나");
  });

  test("badges use the same status names as the library filter", () => {
    const html = renderToStaticMarkup(
      createElement(DatasetRow, {
        dataset: {
          ...dataset,
          readiness: "invalid",
          scan_error: "Invalid meta/info.json: Expecting value",
        },
        onRenamed: () => undefined,
      }),
    );
    expect(html).toContain(READINESS_LABELS.invalid);
    expect(READINESS_LABELS).toEqual({
      ready: "열람 가능",
      incomplete: "파일 확인 필요",
      unsupported: "지원하지 않는 버전",
      invalid: "정보를 읽을 수 없음",
    });
    expect(MISSING_LABEL).toBe("사라짐");
  });

  test("scan errors read as a Korean cause and next step", () => {
    expect(scanErrorText("Invalid meta/info.json: Expecting value")).toContain(
      "JSON으로 읽을 수 없습니다",
    );
    // The scanner writes it for a data link or file too.
    expect(scanErrorText("Dataset data directory is missing")).toBe(
      "data 폴더가 없거나, 폴더가 아닌 링크·파일입니다. 복사가 끝났는지, data가 실제 폴더인지 확인한 뒤 라이브러리에서 새로 확인하세요.",
    );
    for (const raw of [
      "Unable to read meta/info.json safely",
      "Unsupported or missing codebase_version",
      "meta/info.json is missing the features object",
      "Dataset contains a symlink, an unsafe file or an unreadable folder",
    ]) {
      expect(scanErrorText(raw)).toContain("새로 확인하세요");
      expect(scanErrorText(raw)).not.toContain(raw);
    }
    // A sentence from a newer scanner still points to its original text.
    expect(scanErrorText("Something new")).toContain("아래 원문");
  });

  test("files cut short are counted and named", () => {
    expect(
      scanErrorText(
        "Dataset has truncated files: 1 (data/chunk-000/file-003.parquet)",
      ),
    ).toBe(
      "끝이 잘린 파일 1개: data/chunk-000/file-003.parquet. 복사·업로드나 기록이 아직 끝나지 않았거나 중간에 멈췄을 수 있습니다. 끝난 뒤 라이브러리에서 새로 확인하고, 그래도 남으면 원본에서 다시 복사하세요.",
    );
    const many = scanErrorText(
      "Dataset has truncated files: 1204 (videos/a/file-000.mp4, videos/a/file-001.mp4, videos/a/file-002.mp4, ...)",
    );
    expect(many).toStartWith(
      "끝이 잘린 파일 1,204개: videos/a/file-000.mp4, videos/a/file-001.mp4, videos/a/file-002.mp4 등. ",
    );
    expect(many).not.toContain("...");
  });

  test("a missing row is read-only and marked as gone", () => {
    const html = renderToStaticMarkup(
      createElement(DatasetRow, {
        dataset: { ...dataset, available: false },
        onRenamed: () => undefined,
        selected: false,
        onSelectedChange: () => undefined,
      }),
    );
    expect(html).toContain("사라짐");
    expect(html).not.toContain("이름 변경");
    expect(html).toMatch(/type="checkbox"[^>]*disabled/);
  });

  test("lists previous-version work and same-content datasets without linking", () => {
    const html = renderToStaticMarkup(
      createElement(DatasetUsageDetails, { usage, missing: true }),
    );
    // one item per kind with its count; a kind with nothing is left out
    expect(html).toContain("Flag <strong>2</strong>");
    expect(html).toContain("주석 <strong>1</strong>");
    expect(html).not.toContain("Recipe <strong>");
    expect(html).toContain("이전 메타데이터 지문");
    expect(html).toContain("Flag 1 · Recipe 1");
    expect(html).toContain(
      "박가람 프로필의 분할 작업: 저장된 객체가 있는 영상 3개",
    );
    expect(html).toContain("pick-cup-moved");
    expect(html).toContain("자동으로 연결하지 않습니다");

    const present = renderToStaticMarkup(
      createElement(DatasetUsageDetails, {
        usage: { ...usage, same_content: [] },
        missing: false,
      }),
    );
    expect(present).not.toContain("찾지 못했습니다");
  });

  test("warns about segmentation work before a trash move or purge", () => {
    const waiting = renderToStaticMarkup(
      createElement(DatasetUsageWarnings, { datasets: [dataset], usage: null }),
    );
    expect(waiting).toContain("확인하는 중");
    const purge = renderToStaticMarkup(
      createElement(DatasetUsageWarnings, {
        datasets: [dataset],
        usage: [usage],
        permanent: true,
      }),
    );
    expect(purge).toContain("다시 열 수 없습니다");
    expect(purge).toContain(
      "pick-cup: 박가람 프로필의 분할 작업: 저장된 객체가 있는 영상 3개",
    );
    const move = renderToStaticMarkup(
      createElement(DatasetUsageWarnings, {
        datasets: [dataset],
        usage: [usage],
      }),
    );
    expect(move).toContain("복구하면 다시 열 수 있습니다");
    const unused = renderToStaticMarkup(
      createElement(DatasetUsageWarnings, {
        datasets: [dataset],
        usage: [{ ...usage, segmentation: [] }],
      }),
    );
    expect(unused).toBe("");
    const failed = renderToStaticMarkup(
      createElement(DatasetUsageWarnings, {
        datasets: [dataset],
        usage: "failed",
      }),
    );
    expect(failed).toContain("확인하지 못했습니다");
    expect(failed).toContain("저장된 객체나 작업 묶음");
  });
});
