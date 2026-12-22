"use client";

import { useRef, useState } from "react";
import { LuSearch } from "react-icons/lu";
import {
  LuArchiveRestore,
  LuChevronRight,
  LuLoaderCircle,
  LuOctagonX,
  LuTrash2,
} from "react-icons/lu";
import {
  restoreDatasetFromTrash,
  emptyDatasetTrash,
  trashDataset,
  WorkbenchApiError,
  type DatasetSummary,
  type DatasetTrashEntry,
} from "@/lib/workbench-api";
import {
  datasetStorageLabel,
  datasetTrashAction,
  datasetTrashErrorMessage,
  datasetTrashStateLabel,
  TRASH_SEARCH_FROM,
  visibleTrashEntries,
} from "@/lib/dataset-trash";
import {
  formatBytes,
  otherSegmentationOwners,
  totalSizeText,
} from "@/lib/library-presentation";
import { usePolling } from "@/lib/use-polling";
import {
  DatasetUsageWarnings,
  OtherOwnersConfirm,
  useDatasetUsageReader,
} from "./dataset-usage-summary";

/** The server purges at most this many datasets per request. */
const PURGE_LIMIT = 500;
/** The trash is read again this often while a purge runs. */
const PURGE_POLL_MS = 2500;

export function DatasetTrashPanel({
  entries,
  currentProfileId,
  error,
  loading = false,
  onRestored,
  onRefresh,
  onPoll = onRefresh,
}: {
  entries: DatasetTrashEntry[];
  currentProfileId?: string;
  error: string | null;
  /** Not read yet: no count, and no "empty". */
  loading?: boolean;
  onRestored: (dataset: DatasetSummary, trashId: string) => void;
  onRefresh: () => Promise<void>;
  /** Re-reads the trash alone while a purge runs. */
  onPoll?: () => Promise<void>;
}) {
  const [pendingId, setPendingId] = useState<string | null>(null);
  // A refused permanent delete, shown in its dialog.
  const [actionError, setActionError] = useState<string | null>(null);
  // A refused restore or move again, shown at the row that was pressed;
  // above the list when that row has left the trash meanwhile.
  const [rowError, setRowError] = useState<{
    datasetId: string;
    name: string;
    text: string;
  } | null>(null);
  const [query, setQuery] = useState("");
  const [purgeTargets, setPurgeTargets] = useState<DatasetTrashEntry[]>([]);
  // Segmentation work that uses the targets (null while it is read); an
  // answer for an earlier opening of the dialog is dropped.
  const { usage: purgeUsage, read: readPurgeUsage } = useDatasetUsageReader();
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [submittingPurge, setSubmittingPurge] = useState(false);
  const [othersConfirmed, setOthersConfirmed] = useState(false);
  const purgeDialogRef = useRef<HTMLDialogElement>(null);
  const purgeIntent = useRef<string | null>(null);
  const purgeInFlight = useRef(false);
  const purgeActive = entries.some((entry) =>
    ["purge_queued", "purging"].includes(entry.state),
  );
  const eligible = entries.filter((entry) => entry.state === "trashed");
  // Only what is still recoverable can be chosen for permanent deletion.
  const selected = eligible.filter((entry) =>
    selectedIds.has(entry.dataset.id),
  );
  // The search applies only while its field is on screen.
  const shown = visibleTrashEntries(entries, query);
  const searching = shown.length < entries.length;
  // 모두 선택 picks what the search shows; chosen rows the search hides are
  // counted next to the delete button.
  const pickable = shown.filter((entry) => entry.state === "trashed");
  const allSelected =
    pickable.length > 0 &&
    pickable.every((entry) => selectedIds.has(entry.dataset.id));
  const hiddenSelected = selected.filter(
    (entry) => !shown.includes(entry),
  ).length;

  const purgeOwners = otherSegmentationOwners(purgeUsage, currentProfileId);

  // Not while the tab is hidden; showing it again reads at once.
  usePolling(
    async () => {
      await onPoll();
      return PURGE_POLL_MS;
    },
    "purge",
    purgeActive,
    { firstDelayMs: PURGE_POLL_MS },
  );

  function toggleSelected(datasetId: string, checked: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(datasetId);
      else next.delete(datasetId);
      return next;
    });
  }

  function confirmPurge() {
    const targets = selected.slice(0, PURGE_LIMIT);
    setPurgeTargets(targets);
    setOthersConfirmed(false);
    setActionError(null);
    purgeIntent.current = null;
    purgeDialogRef.current?.showModal();
    readPurgeUsage(targets.map((entry) => entry.dataset.id));
  }

  async function handleEmpty() {
    if (
      !currentProfileId ||
      !purgeTargets.length ||
      purgeInFlight.current ||
      purgeUsage === null ||
      (purgeOwners.length > 0 && !othersConfirmed)
    )
      return;
    purgeInFlight.current = true;
    setSubmittingPurge(true);
    setActionError(null);
    try {
      purgeIntent.current ??= `trash-empty-${crypto.randomUUID()}`;
      await emptyDatasetTrash(
        currentProfileId,
        purgeTargets,
        purgeIntent.current,
      );
      purgeIntent.current = null;
      purgeDialogRef.current?.close();
      setSelectedIds(new Set());
      await onRefresh();
    } catch (requestError) {
      setActionError(
        requestError instanceof Error
          ? requestError.message
          : "휴지통 비우기를 접수하지 못했습니다.",
      );
    } finally {
      purgeInFlight.current = false;
      setSubmittingPurge(false);
    }
  }

  async function runAction(entry: DatasetTrashEntry) {
    const action = datasetTrashAction(
      entry.state,
      entry.requested_by_profile_id,
      currentProfileId,
    );
    if (!currentProfileId || pendingId || !action) return;
    setPendingId(entry.dataset.id);
    setRowError(null);
    try {
      if (action === "retry_trash") {
        await trashDataset(
          entry.dataset.id,
          currentProfileId,
          entry.dataset.name,
          entry.dataset.fingerprint,
        );
        await onRefresh();
        return;
      }
      const dataset = await restoreDatasetFromTrash(
        entry.dataset.id,
        currentProfileId,
        entry.dataset.fingerprint,
      );
      onRestored(dataset, entry.dataset.id);
    } catch (requestError) {
      setRowError({
        datasetId: entry.dataset.id,
        name: entry.dataset.name,
        text: datasetTrashErrorMessage(
          requestError,
          action === "retry_trash" ? "trash" : "restore",
        ),
      });
      if (
        requestError instanceof WorkbenchApiError &&
        requestError.status === 409
      ) {
        await onRefresh();
      }
    } finally {
      setPendingId(null);
    }
  }

  return (
    <details className="dataset-trash-panel">
      <summary>
        <span>
          <LuChevronRight
            className="dataset-trash-panel__chevron"
            aria-hidden
          />
          <LuTrash2 aria-hidden /> 휴지통
        </span>
        {/* A trash that could not be read has no count. */}
        <strong title={error ?? undefined}>
          {error ? "확인 안 됨" : loading ? "…" : entries.length}
        </strong>
      </summary>
      <div className="dataset-trash-panel__body">
        <p>
          팀 전체의 공유 휴지통입니다. 영구 삭제할 데이터셋을 골라 한 번에 최대{" "}
          {PURGE_LIMIT}개까지 비웁니다. 영구 삭제한 데이터셋은 복구할 수
          없습니다.
        </p>
        <p>이동이나 복구 작업이 중단됐다면 1분 후 재시도하세요.</p>
        <div className="dataset-trash-panel__purge">
          <label>
            <input
              type="checkbox"
              checked={allSelected}
              disabled={!currentProfileId || !pickable.length}
              onChange={(event) =>
                setSelectedIds(
                  event.target.checked
                    ? new Set(pickable.map((entry) => entry.dataset.id))
                    : new Set(),
                )
              }
            />
            {searching
              ? `검색에 보이는 복구 가능한 ${pickable.length}개 모두 선택`
              : `복구 가능한 ${eligible.length}개 모두 선택`}
          </label>
          <button
            type="button"
            className="workbench-button workbench-button--danger"
            disabled={
              !currentProfileId ||
              !selected.length ||
              selected.length > PURGE_LIMIT ||
              submittingPurge ||
              Boolean(pendingId)
            }
            onClick={confirmPurge}
          >
            <LuOctagonX aria-hidden /> 선택한 {selected.length}개 영구 삭제
          </button>
          {hiddenSelected > 0 && (
            <small role="status">
              검색에 가려진 선택 {hiddenSelected}개도 함께 영구 삭제됩니다.
            </small>
          )}
        </div>
        {!currentProfileId ? (
          <p>사용자를 선택하면 휴지통과 복구 기능을 확인할 수 있습니다.</p>
        ) : error ? (
          <p role="alert">{error}</p>
        ) : loading ? (
          <p role="status">휴지통을 불러오는 중…</p>
        ) : entries.length === 0 ? (
          <p>휴지통이 비어 있습니다.</p>
        ) : (
          <>
            {entries.length > TRASH_SEARCH_FROM && (
              <label className="library-search dataset-trash-panel__search">
                <LuSearch aria-hidden />
                <span className="sr-only">휴지통 검색</span>
                <input
                  value={query}
                  maxLength={160}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="휴지통에서 이름, 경로, 옮긴 사람으로 검색"
                />
              </label>
            )}
            {rowError &&
              !entries.some(
                (entry) => entry.dataset.id === rowError.datasetId,
              ) && (
                <p role="alert">
                  {rowError.name}: {rowError.text}
                </p>
              )}
            {shown.length === 0 ? (
              <p>검색어와 맞는 항목이 없습니다.</p>
            ) : (
              <ul className="dataset-trash-panel__list">
                {shown.map((entry) => {
                  const restoring = pendingId === entry.dataset.id;
                  const action = datasetTrashAction(
                    entry.state,
                    entry.requested_by_profile_id,
                    currentProfileId,
                  );
                  const label =
                    action === "retry_trash"
                      ? "이동 재시도"
                      : action === "retry_restore"
                        ? "복구 재시도"
                        : "복구";
                  return (
                    <li key={entry.dataset.id}>
                      {entry.state === "trashed" && currentProfileId && (
                        <label className="dataset-row__pick">
                          <input
                            type="checkbox"
                            checked={selectedIds.has(entry.dataset.id)}
                            onChange={(event) =>
                              toggleSelected(
                                entry.dataset.id,
                                event.target.checked,
                              )
                            }
                            aria-label={`${entry.dataset.name} 영구 삭제 대상으로 선택`}
                          />
                        </label>
                      )}
                      <div>
                        <strong>{entry.dataset.name}</strong>
                        <span>
                          {datasetStorageLabel(entry.dataset.storage_area)} ·{" "}
                          {datasetTrashStateLabel(entry.state)}
                        </span>
                        <span>{trashEntryDetails(entry)}</span>
                        <small>{entry.original_relative_path}</small>
                        {rowError?.datasetId === entry.dataset.id && (
                          <p
                            role="alert"
                            className="dataset-trash-panel__row-error"
                          >
                            {rowError.text}
                          </p>
                        )}
                      </div>
                      {action ? (
                        <button
                          type="button"
                          onClick={() => void runAction(entry)}
                          disabled={Boolean(pendingId)}
                        >
                          {restoring ? (
                            <>
                              <LuLoaderCircle
                                className="animate-spin"
                                aria-hidden
                              />
                              처리 중…
                            </>
                          ) : (
                            <>
                              <LuArchiveRestore aria-hidden /> {label}
                            </>
                          )}
                        </button>
                      ) : entry.state === "recovery_required" ? (
                        <button
                          type="button"
                          disabled
                          title="관리자 확인 후 복구할 수 있습니다."
                        >
                          관리자 확인
                        </button>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
        <dialog
          ref={purgeDialogRef}
          className="profile-dialog"
          aria-labelledby="trash-empty-title"
          onCancel={(event) => {
            if (submittingPurge) event.preventDefault();
          }}
        >
          <h2 id="trash-empty-title" className="text-xl font-semibold">
            선택한 데이터셋을 영구 삭제할까요?
          </h2>
          <p className="mt-4">
            확인한 <strong>{purgeTargets.length}개</strong> 데이터셋의 파일을
            영구 삭제합니다.{" "}
            {totalSizeText(purgeTargets.map((entry) => entry.dataset))}. 이
            작업은 되돌릴 수 없습니다. 선택하지 않은 항목과 이후 휴지통에 추가된
            데이터셋은 삭제하지 않습니다.
          </p>
          <ul className="trash-confirm-targets mt-4">
            {purgeTargets.map((entry) => (
              <li key={entry.dataset.id}>
                {entry.dataset.name} ·{" "}
                {datasetStorageLabel(entry.dataset.storage_area)} ·{" "}
                {trashEntryDetails(entry)}
              </li>
            ))}
          </ul>
          <DatasetUsageWarnings
            datasets={purgeTargets.map((entry) => entry.dataset)}
            usage={purgeUsage}
            permanent
          />
          <OtherOwnersConfirm
            owners={purgeOwners}
            checked={othersConfirmed}
            onChange={setOthersConfirmed}
            disabled={submittingPurge}
            permanent
          />
          {actionError && <p role="alert">{actionError}</p>}
          <div className="hf-import-dialog__footer">
            <button
              autoFocus
              type="button"
              className="workbench-button"
              disabled={submittingPurge}
              onClick={() => purgeDialogRef.current?.close()}
            >
              취소
            </button>
            <button
              type="button"
              className="workbench-button workbench-button--danger"
              // The warnings are read first, so they are seen before deleting.
              disabled={
                submittingPurge ||
                !purgeTargets.length ||
                purgeUsage === null ||
                (purgeOwners.length > 0 && !othersConfirmed)
              }
              onClick={() => void handleEmpty()}
            >
              <LuOctagonX aria-hidden />{" "}
              {submittingPurge ? "접수 중…" : "확인한 데이터셋 영구 삭제"}
            </button>
          </div>
        </dialog>
      </div>
    </details>
  );
}

/**
 * "옮긴 사람 김하늘 · 11. 14. 13:05 · 1.4 GiB" for one trash entry; while a
 * restore runs, who asked for it too ("· 복구 요청 이바다").
 */
export function trashEntryDetails(entry: DatasetTrashEntry): string {
  const when = entry.trashed_at
    ? new Intl.DateTimeFormat("ko-KR", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(entry.trashed_at))
    : "이동 시각 미확정";
  return [
    `옮긴 사람 ${entry.trashed_by_profile_name ?? "알 수 없음"}`,
    entry.state === "restoring"
      ? `복구 요청 ${entry.requested_by_profile_name ?? "알 수 없음"}`
      : "",
    when,
    formatBytes(entry.dataset.total_bytes),
  ]
    .filter(Boolean)
    .join(" · ");
}
