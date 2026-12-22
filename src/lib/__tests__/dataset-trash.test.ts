import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DatasetDeleteDisclosure } from "../../components/workbench/dataset-delete-control";
import {
  DatasetTrashPanel,
  trashEntryDetails,
} from "../../components/workbench/dataset-trash-panel";
import {
  createUsageReader,
  datasetStorageLabel,
  datasetTrashAction,
  datasetTrashErrorMessage,
} from "../dataset-trash";
import {
  WorkbenchApiError,
  type DatasetSummary,
  type DatasetTrashEntry,
  type DatasetUsage,
} from "../workbench-api";

const dataset: DatasetSummary = {
  id: "dataset-1",
  storage_area: "raw",
  relative_path: "lab/raw-source",
  name: "raw-source",
  codebase_version: "v3.0",
  readiness: "ready",
  robot_type: "rby1",
  total_episodes: 4,
  total_frames: 120,
  total_tasks: 1,
  fps: 30,
  fingerprint: "fp-1",
  scan_error: null,
  first_seen_at: "2026-09-21T00:00:00Z",
  last_seen_at: "2026-09-21T00:00:00Z",
  available: true,
};

function renderDisclosure(
  confirmation: string,
  usage?: DatasetUsage[] | "failed" | null,
  options: { currentProfileId?: string; othersConfirmed?: boolean } = {},
) {
  return renderToStaticMarkup(
    createElement(DatasetDeleteDisclosure, {
      dataset,
      confirmation,
      pending: false,
      error: null,
      usage,
      ...options,
      onConfirmationChange: () => undefined,
      onCancel: () => undefined,
      onConfirm: () => undefined,
    }),
  );
}

function confirmButton(html: string) {
  return html.match(
    /<button[^>]*class="dataset-delete-disclosure__confirm"[^>]*>/,
  )?.[0];
}

describe("dataset trash presentation", () => {
  test("explains shared recoverable deletion before enabling confirmation", () => {
    const unconfirmed = renderDisclosure("wrong");
    expect(unconfirmed).toContain("공유 원본");
    expect(unconfirmed).toContain("모든 팀원의 라이브러리와 에피소드 보기");
    expect(unconfirmed).toContain("복구 가능한 휴지통");
    expect(unconfirmed).toContain("외부 학습 작업이 없는지도 확인하세요");
    expect(unconfirmed).toContain("Flag·Recipe·검증·작업 기록");
    expect(unconfirmed).toContain("Hugging Face");
    expect(unconfirmed).toMatch(
      /class="dataset-delete-disclosure__confirm"[^>]*disabled/,
    );

    const confirmed = renderDisclosure(dataset.name);
    const button = confirmed.match(
      /<button[^>]*class="dataset-delete-disclosure__confirm"[^>]*>/,
    )?.[0];
    expect(button).toBeDefined();
    expect(button).not.toContain("disabled");
  });

  test("warns, without blocking, when segmentation work uses the dataset", () => {
    const warned = renderDisclosure(dataset.name, [
      {
        dataset_id: dataset.id,
        segmentation: [
          {
            profile_id: "p",
            profile_name: "박가람",
            workspaces: 2,
            batches: 0,
          },
        ],
        current_version: { flags: 0, annotations: 0, recipes: 0 },
        previous_versions: { flags: 0, annotations: 0, recipes: 0 },
        same_content: [],
      },
    ]);
    expect(warned).toContain(
      "박가람 프로필의 분할 작업: 저장된 객체가 있는 영상 2개",
    );
    expect(warned).toContain("복구하면 다시 열 수 있습니다");
  });

  test("asks once more when another user's segmentation work uses it", () => {
    const usage: DatasetUsage[] = [
      {
        dataset_id: dataset.id,
        segmentation: [
          {
            profile_id: "bada",
            profile_name: "박가람",
            workspaces: 0,
            batches: 1,
            templates: 2,
          },
        ],
        current_version: { flags: 0, annotations: 0, recipes: 0 },
        previous_versions: { flags: 0, annotations: 0, recipes: 0 },
        same_content: [],
      },
    ];
    const own = renderDisclosure(dataset.name, usage, {
      currentProfileId: "bada",
    });
    expect(own).not.toContain("다른 사용자(");
    expect(confirmButton(own)).not.toContain("disabled");

    const others = renderDisclosure(dataset.name, usage, {
      currentProfileId: "haneul",
    });
    expect(others).toContain("작업 묶음 1개 · 템플릿 2개");
    expect(others).toContain("다른 사용자(박가람)의 분할 작업");
    expect(confirmButton(others)).toContain("disabled");
    const checked = renderDisclosure(dataset.name, usage, {
      currentProfileId: "haneul",
      othersConfirmed: true,
    });
    expect(confirmButton(checked)).not.toContain("disabled");

    // The counts are read before the move can be confirmed.
    expect(confirmButton(renderDisclosure(dataset.name, null))).toContain(
      "disabled",
    );
  });

  test("shows the size and episodes being moved", () => {
    const html = renderToStaticMarkup(
      createElement(DatasetDeleteDisclosure, {
        dataset: { ...dataset, total_bytes: 3 * 1024 ** 3 },
        confirmation: "",
        pending: false,
        error: null,
        onConfirmationChange: () => undefined,
        onCancel: () => undefined,
        onConfirm: () => undefined,
      }),
    );
    expect(html).toContain("크기 3.0 GiB · 에피소드 4개");
    expect(renderDisclosure("")).toContain(
      "크기 미확인(새로 확인 후 표시) · 에피소드 4개.",
    );
  });

  test("shows a confirmed team-trash purge alongside recoverable entries", () => {
    const entries: DatasetTrashEntry[] = [
      {
        dataset: { ...dataset, total_bytes: 3 * 1024 * 1024 },
        original_relative_path: "lab/raw-source",
        trashed_at: "2026-09-21T01:00:00Z",
        state: "trashed",
        requested_by_profile_id: "profile-1",
        requested_by_profile_name: "박가람",
        trashed_by_profile_id: "profile-1",
        trashed_by_profile_name: "박가람",
      },
      {
        dataset: {
          ...dataset,
          id: "dataset-3",
          name: "moving-copy",
          fingerprint: "fp-3",
        },
        original_relative_path: "lab/moving-copy",
        trashed_at: null,
        state: "moving",
        requested_by_profile_id: "profile-1",
      },
      {
        dataset: {
          ...dataset,
          id: "dataset-4",
          name: "restoring-copy",
          fingerprint: "fp-4",
        },
        original_relative_path: "lab/restoring-copy",
        trashed_at: null,
        state: "restoring",
        requested_by_profile_id: "profile-1",
        requested_by_profile_name: "haneul",
        trashed_by_profile_id: "profile-2",
        trashed_by_profile_name: "박가람",
      },
      {
        dataset: {
          ...dataset,
          id: "dataset-2",
          name: "derived-copy",
          storage_area: "derived",
          fingerprint: "fp-2",
        },
        original_relative_path: "outputs/derived-copy",
        trashed_at: null,
        state: "recovery_required",
        requested_by_profile_id: "profile-1",
      },
    ];

    const html = renderToStaticMarkup(
      createElement(DatasetTrashPanel, {
        entries,
        currentProfileId: "profile-1",
        error: null,
        onRestored: () => undefined,
        onRefresh: async () => undefined,
      }),
    );

    // Permanent deletion takes only the entries picked one by one.
    expect(html).toContain("복구 가능한 1개 모두 선택");
    expect(html).toContain("선택한 0개 영구 삭제");
    // The size follows as its own sentence, not in nested parentheses.
    expect(html).toContain(
      "영구 삭제합니다. 크기 미확인(새로 확인 후 표시). 이 작업은 되돌릴 수 없습니다.",
    );
    expect(html).toContain('aria-label="raw-source 영구 삭제 대상으로 선택"');
    expect(html).not.toContain("moving-copy 영구 삭제 대상으로 선택");
    expect(html).toContain("옮긴 사람 박가람");
    expect(html).toContain("3.0 MiB");
    expect(html).toContain("옮긴 사람 알 수 없음");
    // A restore names who asked for it next to who moved the dataset.
    expect(html).toContain("옮긴 사람 박가람 · 복구 요청 haneul");
    expect(html).toContain("복구할 수 없습니다");
    expect(html).toContain("복구 가능");
    expect(html).toContain("관리자 확인 필요");
    expect(html).toContain("공유 원본");
    expect(html).toContain("생성 작업본");
    expect(html).toContain("1분 후 재시도하세요");
    expect(html).toContain("이동 재시도");
    expect(html).toContain("복구 재시도");
  });

  test("names the mover, not a later restorer, for a trash entry", () => {
    const entry: DatasetTrashEntry = {
      dataset,
      original_relative_path: "lab/raw-source",
      trashed_at: null,
      // A restore that went back to the trash: its requester is the restorer.
      state: "trashed",
      requested_by_profile_id: "profile-2",
      requested_by_profile_name: "haneul",
      trashed_by_profile_id: "profile-1",
      trashed_by_profile_name: "박가람",
    };
    const details = trashEntryDetails(entry);
    expect(details).toContain("옮긴 사람 박가람");
    expect(details).not.toContain("haneul");
    expect(trashEntryDetails({ ...entry, state: "restoring" })).toContain(
      "옮긴 사람 박가람 · 복구 요청 haneul",
    );
    expect(
      trashEntryDetails({
        ...entry,
        trashed_by_profile_id: null,
        trashed_by_profile_name: null,
      }),
    ).toContain("옮긴 사람 알 수 없음");
  });

  test("drops a usage answer for an earlier opening of a dialog", async () => {
    const usageOf = (id: string): DatasetUsage => ({
      dataset_id: id,
      segmentation: [],
      current_version: { flags: 0, annotations: 0, recipes: 0 },
      previous_versions: { flags: 0, annotations: 0, recipes: 0 },
      same_content: [],
    });
    const requests: {
      ids: string[];
      signal: AbortSignal;
      resolve: (usage: DatasetUsage[]) => void;
      reject: (error: unknown) => void;
    }[] = [];
    const delivered: (DatasetUsage[] | "failed")[] = [];
    const reader = createUsageReader(
      (ids, signal) =>
        new Promise((resolve, reject) =>
          requests.push({ ids, signal, resolve, reject }),
        ),
      (usage) => delivered.push(usage),
    );
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    // Closed and opened again for other datasets before the first answer.
    reader.open(["first"]);
    reader.open(["second"]);
    expect(requests[0].signal.aborted).toBe(true);
    requests[0].resolve([usageOf("first")]);
    await settle();
    expect(delivered).toEqual([]);
    requests[1].resolve([usageOf("second")]);
    await settle();
    expect(delivered).toEqual([[usageOf("second")]]);

    // A failure counts only for the current opening.
    reader.open(["third"]);
    reader.open(["fourth"]);
    requests[2].reject(new Error("aborted"));
    requests[3].reject(new Error("offline"));
    await settle();
    expect(delivered).toEqual([[usageOf("second")], "failed"]);

    // Cancelled (the dialog went away): a late answer is dropped.
    reader.open(["fifth"]);
    reader.cancel();
    requests[4].resolve([usageOf("fifth")]);
    await settle();
    expect(delivered).toHaveLength(2);
    expect(requests.map((request) => request.ids[0])).toEqual([
      "first",
      "second",
      "third",
      "fourth",
      "fifth",
    ]);
  });

  test("only the original requester can retry interrupted transitions", () => {
    expect(datasetTrashAction("moving", "profile-1", "profile-1")).toBe(
      "retry_trash",
    );
    expect(datasetTrashAction("restoring", "profile-1", "profile-1")).toBe(
      "retry_restore",
    );
    expect(datasetTrashAction("moving", "profile-1", "profile-2")).toBeNull();
    expect(
      datasetTrashAction("restoring", "profile-1", "profile-2"),
    ).toBeNull();
    expect(datasetTrashAction("trashed", "profile-1", "profile-2")).toBe(
      "restore",
    );
    expect(
      datasetTrashAction("recovery_required", "profile-1", "profile-1"),
    ).toBeNull();
  });

  test("does not offer restore during permanent deletion", () => {
    for (const state of ["purge_queued", "purging", "purged"] as const) {
      expect(datasetTrashAction(state, "profile-1", "profile-1")).toBeNull();
    }
  });

  test("maps backend conflict codes to safe actionable messages", () => {
    const rawMessage = "secret /mnt/internal/path";
    const message = datasetTrashErrorMessage(
      new WorkbenchApiError(rawMessage, 409, "restore_path_occupied"),
      "restore",
    );

    expect(message).toContain("덮어쓰지 않고");
    expect(message).not.toContain(rawMessage);
    expect(
      datasetTrashErrorMessage(
        new WorkbenchApiError(rawMessage, 409, "trash_content_mismatch"),
        "restore",
      ),
    ).toContain("원래 데이터셋 폴더를 확인할 수 없어");
    expect(
      datasetTrashErrorMessage(
        new WorkbenchApiError(rawMessage, 409, "dataset_in_use"),
        "trash",
      ),
    ).toContain("대기·실행 중인 관련 작업");
    // The answer names the job to wait for and its owner.
    const named = datasetTrashErrorMessage(
      new WorkbenchApiError(rawMessage, 409, "dataset_in_use", {
        id: "job-1",
        kind: "hf.import",
        status: "running",
        profile_name: "박가람",
      }),
      "trash",
    );
    expect(named).toContain("Hugging Face 원본 가져오기");
    expect(named).toContain("(박가람)");
    expect(named).not.toContain(rawMessage);
    expect(
      datasetTrashErrorMessage(
        new WorkbenchApiError(rawMessage, 409, "confirmation_mismatch"),
        "trash",
      ),
    ).toContain("메타데이터 지문(meta/info.json)");
    expect(
      datasetTrashErrorMessage(
        new WorkbenchApiError(rawMessage, 409, "trash_operation_in_progress"),
        "restore",
      ),
    ).toContain("1분 후 다시 시도하세요");
  });

  test("labels raw and generated datasets explicitly", () => {
    expect(datasetStorageLabel("raw")).toBe("공유 원본");
    expect(datasetStorageLabel("derived")).toBe("생성 작업본");
  });
});
