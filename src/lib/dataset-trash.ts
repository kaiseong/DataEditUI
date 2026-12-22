import { jobLabel } from "./job-presentation";
import { REFUSAL_MESSAGES, statusMessage } from "./request-errors";
import {
  WorkbenchApiError,
  type DatasetTrashEntry,
  type DatasetTrashState,
  type DatasetUsage,
} from "./workbench-api";

/** The trash list gets a search field when it holds more than this. */
export const TRASH_SEARCH_FROM = 10;

/**
 * The trash rows shown for a search: the search applies only while its field
 * is on screen, so a trash that shrinks to TRASH_SEARCH_FROM or fewer shows
 * every row again even if a search was left in the field.
 */
export function visibleTrashEntries(
  entries: DatasetTrashEntry[],
  query: string,
): DatasetTrashEntry[] {
  if (entries.length <= TRASH_SEARCH_FROM) return entries;
  return entries.filter((entry) => matchesTrashQuery(entry, query));
}

/**
 * Whether a trash entry matches the trash search: its name, original path or
 * the person who moved it, ignoring case; an empty search matches all.
 */
export function matchesTrashQuery(
  entry: DatasetTrashEntry,
  query: string,
): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const text = [
    entry.dataset.name,
    entry.original_relative_path,
    entry.trashed_by_profile_name ?? "",
  ]
    .join("\n")
    .toLowerCase();
  return words.every((word) => text.includes(word));
}

export function datasetStorageLabel(storageArea: "raw" | "derived") {
  return storageArea === "raw" ? "공유 원본" : "생성 작업본";
}

export function datasetTrashStateLabel(state: DatasetTrashState) {
  return {
    moving: "휴지통 이동 중",
    trashed: "복구 가능",
    restoring: "복구 중",
    recovery_required: "관리자 확인 필요",
    purge_queued: "영구 삭제 대기",
    purging: "영구 삭제 중",
    purged: "영구 삭제 완료",
  }[state];
}

/**
 * Reads the segmentation usage a trash or purge dialog warns about, once per
 * opening: a new read cancels the one before it, and an answer for an
 * earlier opening is dropped, so a dialog reopened for other datasets is
 * never filled (or its confirm button unlocked) by the first answer.
 */
export function createUsageReader(
  read: (datasetIds: string[], signal: AbortSignal) => Promise<DatasetUsage[]>,
  deliver: (usage: DatasetUsage[] | "failed") => void,
): { open: (datasetIds: string[]) => void; cancel: () => void } {
  let current: AbortController | null = null;
  return {
    open(datasetIds) {
      current?.abort();
      const controller = new AbortController();
      current = controller;
      read(datasetIds, controller.signal).then(
        (usage) => {
          if (!controller.signal.aborted) deliver(usage);
        },
        () => {
          if (!controller.signal.aborted) deliver("failed");
        },
      );
    },
    cancel() {
      current?.abort();
      current = null;
    },
  };
}

export type DatasetTrashAction = "restore" | "retry_trash" | "retry_restore";

export function datasetTrashAction(
  state: DatasetTrashState,
  requestedByProfileId: string,
  currentProfileId?: string,
): DatasetTrashAction | null {
  if (!currentProfileId) return null;
  if (state === "trashed") return "restore";
  if (requestedByProfileId !== currentProfileId) return null;
  if (state === "moving") return "retry_trash";
  if (state === "restoring") return "retry_restore";
  return null;
}

export function datasetTrashErrorMessage(
  error: unknown,
  action: "trash" | "restore",
) {
  if (error instanceof WorkbenchApiError) {
    if (error.code === "dataset_in_use" && error.job) {
      // Name the job to wait for: its label and, when known, its owner.
      const owner = error.job.profile_name
        ? ` (${error.job.profile_name})`
        : "";
      return `'${jobLabel(error.job)}' 작업${owner}이 이 데이터셋을 쓰고 있어 지금은 이동하거나 복구할 수 없습니다. 그 작업이 끝나거나 취소된 뒤 다시 시도하세요.`;
    }
    const messages: Record<string, string> = {
      confirmation_mismatch:
        "데이터셋 이름이나 메타데이터 지문(meta/info.json)이 바뀌었습니다. 목록을 새로 확인한 뒤 다시 시도하세요.",
      dataset_in_use:
        "대기·실행 중인 관련 작업이 있어 지금은 데이터셋을 이동하거나 복구할 수 없습니다.",
      dataset_already_trashed:
        "이미 휴지통으로 이동한 데이터셋입니다. 목록을 새로 확인합니다.",
      trash_path_conflict:
        "휴지통 대상 경로가 이미 사용 중입니다. 관리자에게 확인하세요.",
      trash_operation_in_progress:
        "이동 또는 복구가 아직 진행 중입니다. 작업이 중단됐다면 1분 후 다시 시도하세요.",
      restore_path_occupied:
        "원래 위치에 다른 데이터셋이 있어 덮어쓰지 않고 복구를 중단했습니다.",
      trash_recovery_required:
        "휴지통 이동 상태를 자동으로 확정할 수 없습니다. 관리자 확인이 필요합니다.",
      trash_content_mismatch:
        "휴지통의 원래 데이터셋 폴더를 확인할 수 없어 복구를 중단했습니다.",
      recovery_required:
        "휴지통 상태를 자동으로 복구할 수 없습니다. 관리자 확인이 필요합니다.",
      dataset_not_found: REFUSAL_MESSAGES.dataset_not_found,
      profile_not_found: REFUSAL_MESSAGES.profile_not_found,
    };
    if (error.code && messages[error.code]) return messages[error.code];
    // Another refusal: the server's own sentence when it sent one.
    if (error.message && error.message !== statusMessage(error.status))
      return error.message;
    if (error.status === 409) {
      return "데이터셋 상태가 바뀌어 요청을 완료하지 않았습니다. 목록을 새로 확인하세요.";
    }
  }
  return action === "trash"
    ? "데이터셋을 휴지통으로 이동하지 못했습니다. 잠시 후 다시 시도하세요."
    : "데이터셋을 복구하지 못했습니다. 잠시 후 다시 시도하세요.";
}
