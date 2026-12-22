"use client";

import { useRef, useState } from "react";
import { LuLoaderCircle, LuTrash2, LuTriangleAlert } from "react-icons/lu";
import {
  BULK_TRASH_LIMIT,
  bulkTrashConfirmed,
  bulkTrashSummary,
  trashDatasetsInOrder,
  type BulkTrashOutcome,
  type BulkTrashProgress,
} from "@/lib/dataset-bulk-trash";
import { datasetStorageLabel } from "@/lib/dataset-trash";
import {
  formatBytes,
  otherSegmentationOwners,
  totalSizeText,
} from "@/lib/library-presentation";
import type { DatasetSummary, DatasetTrashEntry } from "@/lib/workbench-api";
import {
  DatasetUsageWarnings,
  OtherOwnersConfirm,
  useDatasetUsageReader,
} from "./dataset-usage-summary";

export function DatasetBulkTrashBar({
  selected,
  currentProfileId,
  onRequireProfile,
  onClear,
  onTrashed,
  onRefresh,
}: {
  selected: DatasetSummary[];
  currentProfileId?: string;
  onRequireProfile: () => void;
  onClear: () => void;
  onTrashed: (entries: DatasetTrashEntry[]) => void;
  onRefresh: () => Promise<void>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inFlight = useRef(false);
  const [targets, setTargets] = useState<DatasetSummary[]>([]);
  const [confirmation, setConfirmation] = useState("");
  const [progress, setProgress] = useState<BulkTrashProgress | null>(null);
  const [outcomes, setOutcomes] = useState<BulkTrashOutcome[] | null>(null);
  // Read per opening: an answer for an earlier selection is dropped.
  const { usage, read: readUsage } = useDatasetUsageReader();
  const [othersConfirmed, setOthersConfirmed] = useState(false);
  const overLimit = selected.length > BULK_TRASH_LIMIT;
  const running = progress !== null;
  const failures = outcomes?.filter((outcome) => outcome.status === "failed");
  const owners = otherSegmentationOwners(usage, currentProfileId);
  // The counts are read first, and other users' work needs the extra check.
  const ready =
    bulkTrashConfirmed(confirmation, targets.length) &&
    usage !== null &&
    (othersConfirmed || owners.length === 0);

  function begin() {
    if (!currentProfileId) {
      onRequireProfile();
      return;
    }
    setTargets(selected.slice());
    setConfirmation("");
    setOutcomes(null);
    setOthersConfirmed(false);
    dialogRef.current?.showModal();
    readUsage(selected.map((dataset) => dataset.id));
  }

  function close() {
    if (running) return;
    dialogRef.current?.close();
    setTargets([]);
    setConfirmation("");
    setOutcomes(null);
  }

  async function submit() {
    if (!currentProfileId || inFlight.current || !ready) return;
    inFlight.current = true;
    try {
      const result = await trashDatasetsInOrder(targets, currentProfileId, {
        onProgress: setProgress,
      });
      setProgress(null);
      setOutcomes(result);
      const entries = result.flatMap((outcome) =>
        outcome.status === "trashed" ? [outcome.entry] : [],
      );
      if (entries.length) onTrashed(entries);
      if (result.every((outcome) => outcome.status === "trashed")) {
        dialogRef.current?.close();
        setTargets([]);
        setOutcomes(null);
        onClear();
      } else {
        await onRefresh();
      }
    } finally {
      inFlight.current = false;
      setProgress(null);
    }
  }

  if (!selected.length) return null;

  return (
    <div
      className="dataset-bulk-bar"
      role="region"
      aria-label="선택한 데이터셋"
    >
      <span>
        <strong>{selected.length}개</strong> 선택
        {overLimit && (
          <em> · 한 번에 최대 {BULK_TRASH_LIMIT}개까지 이동할 수 있습니다</em>
        )}
      </span>
      <div>
        <button
          type="button"
          className="workbench-button workbench-button--danger"
          onClick={begin}
          disabled={overLimit}
        >
          <LuTrash2 aria-hidden /> 휴지통으로 이동 ({selected.length})
        </button>
        <button
          type="button"
          className="workbench-button workbench-button--quiet"
          onClick={onClear}
        >
          선택 해제
        </button>
      </div>
      <dialog
        ref={dialogRef}
        className="profile-dialog dataset-bulk-dialog"
        aria-labelledby="dataset-bulk-trash-title"
        onCancel={(event) => {
          if (running) event.preventDefault();
        }}
        onClose={() => {
          if (!running && !outcomes) setTargets([]);
        }}
      >
        <h2 id="dataset-bulk-trash-title" className="text-xl font-semibold">
          <LuTriangleAlert aria-hidden /> {targets.length}개 데이터셋을
          휴지통으로 이동할까요?
        </h2>
        <p className="mt-2">
          {totalSizeText(targets)}. 휴지통에 있는 동안에도 NAS 공간은 영구 삭제
          전까지 그대로 차지합니다.
        </p>
        <ul className="dataset-bulk-dialog__notes mt-4">
          <li>
            모든 팀원의 라이브러리와 에피소드 보기에서 보이지 않게 됩니다.
          </li>
          <li>NAS 파일은 복구 가능한 휴지통으로 이동합니다.</li>
          <li>이 경로를 사용하는 외부 학습 작업이 없는지도 확인하세요.</li>
          <li>Flag·Recipe·검증·작업 기록은 삭제하지 않습니다.</li>
          <li>Hugging Face에 이미 올린 원격 데이터셋은 삭제하지 않습니다.</li>
        </ul>
        {!outcomes && <DatasetUsageWarnings datasets={targets} usage={usage} />}
        {!outcomes && (
          <OtherOwnersConfirm
            owners={owners}
            checked={othersConfirmed}
            onChange={setOthersConfirmed}
            disabled={running}
          />
        )}
        <ul className="trash-confirm-targets mt-4" aria-label="이동 대상">
          {targets.map((dataset) => {
            const outcome = outcomes?.find(
              (item) => item.dataset.id === dataset.id,
            );
            const active = progress?.dataset.id === dataset.id;
            return (
              <li key={dataset.id}>
                {dataset.name} · {datasetStorageLabel(dataset.storage_area)} ·{" "}
                {formatBytes(dataset.total_bytes)}
                {active && (
                  <span className="dataset-bulk-dialog__state">
                    <LuLoaderCircle className="animate-spin" aria-hidden /> 이동
                    중…
                  </span>
                )}
                {outcome?.status === "trashed" && (
                  <span className="dataset-bulk-dialog__state">이동 완료</span>
                )}
                {outcome?.status === "failed" && (
                  <span
                    className="dataset-bulk-dialog__state dataset-bulk-dialog__state--failed"
                    role="alert"
                  >
                    {outcome.message}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
        {!outcomes && (
          <label className="dataset-bulk-dialog__confirm mt-4">
            <span>
              확인하려면 이동할 데이터셋 개수 <b>{targets.length}</b>을
              입력하세요.
            </span>
            <input
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
              disabled={running}
              inputMode="numeric"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
        )}
        {progress && (
          <p className="mt-4" aria-live="polite">
            {progress.index + 1}/{progress.total} 이동 중:{" "}
            {progress.dataset.name}
          </p>
        )}
        {outcomes && (
          <p className="mt-4" role="status">
            {bulkTrashSummary(outcomes)}
          </p>
        )}
        <div className="hf-import-dialog__footer">
          <button
            autoFocus
            type="button"
            className="workbench-button"
            disabled={running}
            onClick={close}
          >
            {outcomes ? "닫기" : "유지"}
          </button>
          {!outcomes && (
            <button
              type="button"
              className="workbench-button workbench-button--danger dataset-bulk-dialog__submit"
              disabled={running || !ready}
              onClick={() => void submit()}
            >
              {running ? (
                <>
                  <LuLoaderCircle className="animate-spin" aria-hidden /> 이동
                  중…
                </>
              ) : (
                <>
                  <LuTrash2 aria-hidden /> {targets.length}개 휴지통으로 이동
                </>
              )}
            </button>
          )}
        </div>
        {failures && failures.length > 0 && (
          <p className="dataset-bulk-dialog__hint">
            실패한 데이터셋은 목록을 새로 확인한 뒤 개별 삭제로 다시 시도하세요.
          </p>
        )}
      </dialog>
    </div>
  );
}
