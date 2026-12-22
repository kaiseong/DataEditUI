import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DatasetBulkTrashBar } from "../../components/workbench/dataset-bulk-trash-bar";
import {
  BULK_TRASH_LIMIT,
  bulkTrashConfirmed,
  bulkTrashSelectable,
  bulkTrashSummary,
  trashDatasetsInOrder,
} from "../dataset-bulk-trash";
import {
  WorkbenchApiError,
  type DatasetSummary,
  type DatasetTrashEntry,
} from "../workbench-api";

const dataset: DatasetSummary = {
  id: "dataset-1",
  storage_area: "raw",
  relative_path: "hf/rainbowrobotics/one",
  name: "one",
  codebase_version: "v3.0",
  readiness: "ready",
  robot_type: "rby1",
  total_episodes: 4,
  total_frames: 120,
  total_tasks: 1,
  fps: 30,
  fingerprint: "fp-1",
  scan_error: null,
  first_seen_at: "2026-10-12T00:00:00Z",
  last_seen_at: "2026-10-12T00:00:00Z",
  available: true,
};
const second: DatasetSummary = {
  ...dataset,
  id: "dataset-2",
  name: "two",
  storage_area: "derived",
  fingerprint: "fp-2",
};

function entryFor(target: DatasetSummary): DatasetTrashEntry {
  return {
    dataset: target,
    original_relative_path: target.relative_path,
    trashed_at: "2026-10-12T01:00:00Z",
    state: "trashed",
    requested_by_profile_id: "profile-1",
  };
}

describe("bulk dataset trash", () => {
  test("only available datasets can be selected and the count confirms", () => {
    expect(bulkTrashSelectable(dataset)).toBe(true);
    expect(bulkTrashSelectable({ ...dataset, available: false })).toBe(false);
    expect(bulkTrashConfirmed("2", 2)).toBe(true);
    expect(bulkTrashConfirmed(" 2 ", 2)).toBe(true);
    expect(bulkTrashConfirmed("3", 2)).toBe(false);
    expect(bulkTrashConfirmed("", 0)).toBe(false);
  });

  test("moves datasets one at a time with name and fingerprint, continuing after a failure", async () => {
    const calls: string[][] = [];
    const outcomes = await trashDatasetsInOrder(
      [dataset, second],
      "profile-1",
      {
        trash: async (id, profileId, name, fingerprint) => {
          calls.push([id, profileId, name, fingerprint]);
          if (id === "dataset-1")
            throw new WorkbenchApiError("conflict", 409, "dataset_in_use");
          return entryFor(second);
        },
      },
    );
    expect(calls).toEqual([
      ["dataset-1", "profile-1", "one", "fp-1"],
      ["dataset-2", "profile-1", "two", "fp-2"],
    ]);
    expect(outcomes[0]).toMatchObject({ status: "failed" });
    expect(outcomes[0].status === "failed" && outcomes[0].message).toContain(
      "대기·실행 중인 관련 작업",
    );
    expect(outcomes[1]).toMatchObject({ status: "trashed" });
    expect(bulkTrashSummary(outcomes)).toBe(
      "1개 이동, 1개 실패. 실패한 데이터셋은 목록에 남아 있습니다.",
    );
    expect(
      bulkTrashSummary([
        { dataset, status: "trashed", entry: entryFor(dataset) },
      ]),
    ).toBe("1개 데이터셋을 휴지통으로 이동했습니다.");
  });

  test("renders the selection bar with the shared-trash warning and a disabled confirm", () => {
    const html = renderToStaticMarkup(
      createElement(DatasetBulkTrashBar, {
        selected: [dataset, second],
        currentProfileId: "profile-1",
        onRequireProfile: () => undefined,
        onClear: () => undefined,
        onTrashed: () => undefined,
        onRefresh: async () => undefined,
      }),
    );
    expect(html).toContain("휴지통으로 이동 (2)");
    expect(html).toContain("선택 해제");
    expect(html).toContain("복구 가능한 휴지통");
    expect(html).toContain("Hugging Face");
    expect(html).toMatch(
      /class="[^"]*dataset-bulk-dialog__submit"[^>]*disabled/,
    );
  });

  test("refuses selections above the per-request limit", () => {
    const many = Array.from({ length: BULK_TRASH_LIMIT + 1 }, (_, index) => ({
      ...dataset,
      id: `dataset-${index}`,
      name: `set-${index}`,
    }));
    const html = renderToStaticMarkup(
      createElement(DatasetBulkTrashBar, {
        selected: many,
        currentProfileId: "profile-1",
        onRequireProfile: () => undefined,
        onClear: () => undefined,
        onTrashed: () => undefined,
        onRefresh: async () => undefined,
      }),
    );
    expect(html).toContain(`최대 ${BULK_TRASH_LIMIT}개`);
    expect(html).toMatch(
      /class="workbench-button workbench-button--danger"[^>]*disabled/,
    );
  });

  test("hides the bar when nothing is selected", () => {
    const html = renderToStaticMarkup(
      createElement(DatasetBulkTrashBar, {
        selected: [],
        currentProfileId: "profile-1",
        onRequireProfile: () => undefined,
        onClear: () => undefined,
        onTrashed: () => undefined,
        onRefresh: async () => undefined,
      }),
    );
    expect(html).toBe("");
  });
});
