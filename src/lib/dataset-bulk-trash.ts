import { datasetTrashErrorMessage } from "./dataset-trash";
import {
  trashDataset,
  type DatasetSummary,
  type DatasetTrashEntry,
} from "./workbench-api";

/** Upper bound for one bulk move; keeps the confirmation list readable. */
export const BULK_TRASH_LIMIT = 50;

export function bulkTrashSelectable(dataset: DatasetSummary) {
  return dataset.available;
}

/** The user confirms a bulk move by typing the number of selected datasets. */
export function bulkTrashConfirmed(input: string, count: number) {
  return count > 0 && input.trim() === String(count);
}

export type BulkTrashOutcome =
  | { dataset: DatasetSummary; status: "trashed"; entry: DatasetTrashEntry }
  | { dataset: DatasetSummary; status: "failed"; message: string };

export type BulkTrashProgress = {
  index: number;
  total: number;
  dataset: DatasetSummary;
};

/**
 * Moves datasets to the team trash one at a time (the server moves each NAS
 * folder synchronously) and keeps going after a failure so every outcome is
 * reported once.
 */
export async function trashDatasetsInOrder(
  datasets: DatasetSummary[],
  profileId: string,
  options: {
    onProgress?: (progress: BulkTrashProgress) => void;
    trash?: typeof trashDataset;
  } = {},
): Promise<BulkTrashOutcome[]> {
  const trash = options.trash ?? trashDataset;
  const outcomes: BulkTrashOutcome[] = [];
  for (const [index, dataset] of datasets.entries()) {
    options.onProgress?.({ index, total: datasets.length, dataset });
    try {
      const entry = await trash(
        dataset.id,
        profileId,
        dataset.name,
        dataset.fingerprint,
      );
      outcomes.push({ dataset, status: "trashed", entry });
    } catch (error) {
      outcomes.push({
        dataset,
        status: "failed",
        message: datasetTrashErrorMessage(error, "trash"),
      });
    }
  }
  return outcomes;
}

export function bulkTrashSummary(outcomes: BulkTrashOutcome[]) {
  const trashed = outcomes.filter((outcome) => outcome.status === "trashed");
  const failed = outcomes.filter((outcome) => outcome.status === "failed");
  if (!failed.length) {
    return `${trashed.length}개 데이터셋을 휴지통으로 이동했습니다.`;
  }
  return `${trashed.length}개 이동, ${failed.length}개 실패. 실패한 데이터셋은 목록에 남아 있습니다.`;
}
