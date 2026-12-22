"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useState } from "react";
import { LuFlag, LuList, LuMessageSquare } from "react-icons/lu";
import { datasetOverviewPath } from "@/lib/dataset-navigation";
import { createUsageReader } from "@/lib/dataset-trash";
import {
  segmentationUsageLines,
  workCountsText,
} from "@/lib/library-presentation";
import {
  getDatasetUsage,
  type DatasetSummary,
  type DatasetUsage,
} from "@/lib/workbench-api";

/**
 * The segmentation usage of the datasets a trash or purge dialog was last
 * opened for (null while it is read): each `read` replaces the one before,
 * so an answer for an earlier opening never reaches the dialog.
 */
export function useDatasetUsageReader(): {
  usage: DatasetUsage[] | "failed" | null;
  read: (datasetIds: string[]) => void;
} {
  const [usage, setUsage] = useState<DatasetUsage[] | "failed" | null>(null);
  const [reader] = useState(() => createUsageReader(getDatasetUsage, setUsage));
  useEffect(() => reader.cancel, [reader]);
  const read = useCallback(
    (datasetIds: string[]) => {
      setUsage(null);
      reader.open(datasetIds);
    },
    [reader],
  );
  return { usage, read };
}

/** Work kept with one dataset, read when the summary is shown. */
export function DatasetUsageSummary({
  datasetId,
  missing,
}: {
  datasetId: string;
  missing: boolean;
}) {
  const [usage, setUsage] = useState<DatasetUsage | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    setUsage(null);
    setFailed(false);
    getDatasetUsage([datasetId], controller.signal)
      .then(([item]) => setUsage(item ?? null))
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [datasetId]);

  if (failed)
    return (
      <p className="dataset-usage">연결된 작업 수를 불러오지 못했습니다.</p>
    );
  if (!usage)
    return (
      <p className="dataset-usage" role="status">
        연결된 작업을 확인하는 중…
      </p>
    );
  return <DatasetUsageDetails usage={usage} missing={missing} />;
}

/**
 * Read-only: what stays linked to the dataset's id. Flags, annotations and
 * recipes are kept per metadata fingerprint (meta/info.json), so the ones
 * from before an info.json change are counted apart; a missing dataset lists
 * registered ones with the same metadata, without linking anything.
 */
export function DatasetUsageDetails({
  usage,
  missing,
}: {
  usage: DatasetUsage;
  missing: boolean;
}) {
  const current = (
    [
      ["Flag", usage.current_version.flags, LuFlag],
      ["주석", usage.current_version.annotations, LuMessageSquare],
      ["Recipe", usage.current_version.recipes, LuList],
    ] as const
  ).filter(([, count]) => count > 0);
  const previous = workCountsText(usage.previous_versions);
  const segmentation = segmentationUsageLines(usage);
  return (
    <section className="dataset-usage" aria-label="연결된 작업">
      <div className="dataset-usage__current">
        <p className="dataset-usage__label">연결된 작업</p>
        {current.length ? (
          <ul className="dataset-usage__counts">
            {current.map(([label, count, Icon]) => (
              <li key={label}>
                <Icon aria-hidden />
                {label} <strong>{count.toLocaleString("ko-KR")}</strong>
              </li>
            ))}
          </ul>
        ) : (
          <p>현재 메타데이터 지문에 연결된 Flag·주석·Recipe 없음</p>
        )}
      </div>
      {previous && (
        <p>
          이전 메타데이터 지문(meta/info.json 변경 전)에 남은 작업: {previous}.
          지금 화면에는 보이지 않지만 지우지 않았습니다.
        </p>
      )}
      {segmentation.map((line) => (
        <p key={line}>{line}</p>
      ))}
      {missing && (
        <>
          <p>
            마지막 새로 확인에서 이 폴더를 찾지 못했습니다. 기록은 이 데이터셋에
            남아 있고, 폴더를 원래 경로로 되돌린 뒤 새로 확인하면 다시
            연결됩니다.
          </p>
          {usage.same_content.length > 0 && (
            <>
              <p>
                메타데이터 지문과 에피소드 수가 같은 데이터셋입니다. 옮긴
                폴더인지 확인하세요. 자동으로 연결하지 않습니다.
              </p>
              <ul>
                {usage.same_content.map((item) => (
                  <li key={item.id}>
                    <Link href={datasetOverviewPath(item.id)}>{item.name}</Link>{" "}
                    <small>
                      {item.storage_area === "raw" ? "원본" : "작업본"} ·{" "}
                      {item.relative_path}
                    </small>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </section>
  );
}

/**
 * Warns (never blocks) when segmentation workspaces or batches use the
 * datasets about to be moved to the trash or deleted for good.
 */
export function DatasetUsageWarnings({
  datasets,
  usage,
  permanent = false,
}: {
  datasets: Pick<DatasetSummary, "id" | "name">[];
  /** null while the counts are read. */
  usage: DatasetUsage[] | "failed" | null;
  permanent?: boolean;
}) {
  if (usage === null)
    return (
      <p className="dataset-usage-warning" role="status">
        이 데이터셋을 쓰는 분할 작업이 있는지 확인하는 중…
      </p>
    );
  if (usage === "failed")
    return (
      <p className="dataset-usage-warning">
        분할 작업 사용 여부를 확인하지 못했습니다. 이 데이터셋의 저장된 객체나
        작업 묶음이 있는지 영역 분할 화면에서 확인한 뒤 진행하세요.
      </p>
    );
  const names = new Map(datasets.map((item) => [item.id, item.name]));
  const lines = usage.flatMap((item) =>
    segmentationUsageLines(item).map(
      (line) => `${names.get(item.dataset_id) ?? "데이터셋"}: ${line}`,
    ),
  );
  if (!lines.length) return null;
  return (
    <div className="dataset-usage-warning">
      <strong>
        {permanent
          ? "영구 삭제하면 이 분할 작업을 다시 열 수 없습니다."
          : "휴지통에 있는 동안 이 분할 작업을 열 수 없습니다. 복구하면 다시 열 수 있습니다."}
      </strong>
      <ul>
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The second confirmation a trash move or purge asks when other users'
 * segmentation work uses the datasets: their work stays saved, but cannot be
 * opened while the dataset is in the trash (or ever again after a purge).
 */
export function OtherOwnersConfirm({
  owners,
  checked,
  onChange,
  permanent = false,
  disabled = false,
}: {
  owners: string[];
  checked: boolean;
  onChange: (checked: boolean) => void;
  permanent?: boolean;
  disabled?: boolean;
}) {
  const id = useId();
  if (!owners.length) return null;
  return (
    <div className="dataset-usage-confirm">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <label htmlFor={id}>
        다른 사용자({owners.join(", ")})의 분할 작업이 이 데이터셋을 쓰는 것을
        확인했습니다.
        {permanent
          ? " 영구 삭제하면 그 작업을 다시 열 수 없습니다."
          : " 휴지통에 있는 동안 그 사용자는 작업을 열 수 없습니다."}
      </label>
    </div>
  );
}
