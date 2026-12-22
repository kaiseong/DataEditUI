"use client";

import { useEffect, useRef, useState } from "react";
import { LuLoaderCircle, LuTrash2, LuTriangleAlert, LuX } from "react-icons/lu";
import {
  trashDataset,
  WorkbenchApiError,
  type DatasetSummary,
  type DatasetTrashEntry,
  type DatasetUsage,
} from "@/lib/workbench-api";
import {
  datasetStorageLabel,
  datasetTrashErrorMessage,
} from "@/lib/dataset-trash";
import {
  datasetSizeText,
  otherSegmentationOwners,
} from "@/lib/library-presentation";
import {
  DatasetUsageWarnings,
  OtherOwnersConfirm,
  useDatasetUsageReader,
} from "./dataset-usage-summary";

export function DatasetDeleteControl({
  dataset,
  currentProfileId,
  onRequireProfile,
  onDeleted,
  onRefresh,
}: {
  dataset: DatasetSummary;
  currentProfileId?: string;
  onRequireProfile: () => void;
  onDeleted: (entry: DatasetTrashEntry) => void;
  onRefresh: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Read per opening: an answer for an earlier opening is dropped.
  const { usage, read: readUsage } = useDatasetUsageReader();
  const [othersConfirmed, setOthersConfirmed] = useState(false);
  // Closing with 유지, × or Escape puts focus back on the row's button,
  // which is drawn anew.
  const trigger = useRef<HTMLButtonElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (open || !refocus.current) return;
    refocus.current = false;
    trigger.current?.focus();
  }, [open]);

  useEffect(() => {
    setOpen(false);
    setConfirmation("");
    setPending(false);
    setError(null);
    setOthersConfirmed(false);
  }, [dataset.id, dataset.name, dataset.fingerprint]);

  function begin() {
    if (!currentProfileId) {
      onRequireProfile();
      return;
    }
    setOpen(true);
    setError(null);
    setOthersConfirmed(false);
    readUsage([dataset.id]);
  }

  async function submit() {
    if (
      !currentProfileId ||
      pending ||
      !trashConfirmed({
        dataset,
        confirmation,
        usage,
        currentProfileId,
        othersConfirmed,
      })
    )
      return;
    setPending(true);
    setError(null);
    try {
      const entry = await trashDataset(
        dataset.id,
        currentProfileId,
        dataset.name,
        dataset.fingerprint,
      );
      onDeleted(entry);
    } catch (requestError) {
      setError(datasetTrashErrorMessage(requestError, "trash"));
      if (
        requestError instanceof WorkbenchApiError &&
        requestError.status === 409
      ) {
        await onRefresh();
      }
    } finally {
      setPending(false);
    }
  }

  if (!open) {
    return (
      <button
        ref={trigger}
        type="button"
        className="dataset-delete-trigger"
        onClick={begin}
        title="복구할 수 있는 휴지통으로 옮깁니다(영구 삭제 아님)."
      >
        <LuTrash2 aria-hidden /> 휴지통으로
      </button>
    );
  }

  return (
    <DatasetDeleteDisclosure
      dataset={dataset}
      confirmation={confirmation}
      pending={pending}
      error={error}
      usage={usage}
      currentProfileId={currentProfileId}
      othersConfirmed={othersConfirmed}
      onOthersConfirmedChange={setOthersConfirmed}
      onConfirmationChange={setConfirmation}
      onCancel={() => {
        refocus.current = true;
        setOpen(false);
        setConfirmation("");
        setError(null);
      }}
      onConfirm={() => void submit()}
    />
  );
}

/**
 * The move is confirmed by the typed name, once the segmentation counts are
 * read (null), and, when other users' segmentation work uses the dataset,
 * by the extra check box.
 */
export function trashConfirmed({
  dataset,
  confirmation,
  usage,
  currentProfileId,
  othersConfirmed,
}: {
  dataset: Pick<DatasetSummary, "name">;
  confirmation: string;
  usage?: DatasetUsage[] | "failed" | null;
  currentProfileId?: string;
  othersConfirmed: boolean;
}): boolean {
  return (
    confirmation === dataset.name &&
    usage !== null &&
    (othersConfirmed ||
      otherSegmentationOwners(usage, currentProfileId).length === 0)
  );
}

export function DatasetDeleteDisclosure({
  dataset,
  confirmation,
  pending,
  error,
  usage,
  currentProfileId,
  othersConfirmed = false,
  onOthersConfirmedChange = () => undefined,
  onConfirmationChange,
  onCancel,
  onConfirm,
}: {
  dataset: DatasetSummary;
  confirmation: string;
  pending: boolean;
  error: string | null;
  /** Segmentation work that uses the dataset (null while it is read). */
  usage?: DatasetUsage[] | "failed" | null;
  currentProfileId?: string;
  /** The extra check box when other users' segmentation work uses it. */
  othersConfirmed?: boolean;
  onOthersConfirmedChange?: (checked: boolean) => void;
  onConfirmationChange: (value: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const confirmed = trashConfirmed({
    dataset,
    confirmation,
    usage,
    currentProfileId,
    othersConfirmed,
  });
  const episodes =
    typeof dataset.total_episodes === "number"
      ? ` · 에피소드 ${dataset.total_episodes.toLocaleString("ko-KR")}개`
      : "";
  return (
    <section
      className="dataset-delete-disclosure"
      aria-label={`${dataset.name} 휴지통 이동 확인`}
      onKeyDown={(event) => {
        // Escape closes it like the × button, except while the move runs.
        if (event.key !== "Escape" || pending) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
    >
      <header>
        <span>
          <LuTriangleAlert aria-hidden />{" "}
          {datasetStorageLabel(dataset.storage_area)}
        </span>
        <button
          type="button"
          className="icon-button"
          onClick={onCancel}
          disabled={pending}
          aria-label="휴지통 이동 확인 닫기"
        >
          <LuX aria-hidden />
        </button>
      </header>
      <strong>이 공유 데이터셋을 휴지통으로 이동할까요?</strong>
      <p className="dataset-delete-disclosure__size">
        {datasetSizeText(dataset.total_bytes)}
        {episodes}. 휴지통에 있는 동안에도 NAS 공간은 영구 삭제 전까지 그대로
        차지합니다.
      </p>
      <ul>
        <li>모든 팀원의 라이브러리와 에피소드 보기에서 보이지 않게 됩니다.</li>
        <li>NAS 파일은 복구 가능한 휴지통으로 이동합니다.</li>
        <li>이 경로를 사용하는 외부 학습 작업이 없는지도 확인하세요.</li>
        <li>Flag·Recipe·검증·작업 기록은 삭제하지 않습니다.</li>
        <li>Hugging Face에 이미 올린 원격 데이터셋은 삭제하지 않습니다.</li>
      </ul>
      {usage !== undefined && (
        <DatasetUsageWarnings datasets={[dataset]} usage={usage} />
      )}
      <OtherOwnersConfirm
        owners={otherSegmentationOwners(usage, currentProfileId)}
        checked={othersConfirmed}
        onChange={onOthersConfirmedChange}
        disabled={pending}
      />
      <label>
        <span>
          확인하려면 데이터셋 이름 <b>{dataset.name}</b>을 입력하세요.
        </span>
        <input
          value={confirmation}
          onChange={(event) => onConfirmationChange(event.target.value)}
          disabled={pending}
          autoComplete="off"
          spellCheck={false}
          // Opened from the row's button: typing starts here.
          autoFocus
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <div>
        <button type="button" onClick={onCancel} disabled={pending}>
          유지
        </button>
        <button
          type="button"
          className="dataset-delete-disclosure__confirm"
          onClick={onConfirm}
          disabled={!confirmed || pending}
        >
          {pending ? (
            <>
              <LuLoaderCircle className="animate-spin" aria-hidden /> 이동 중…
            </>
          ) : (
            <>
              <LuTrash2 aria-hidden /> 휴지통으로 이동
            </>
          )}
        </button>
      </div>
    </section>
  );
}
