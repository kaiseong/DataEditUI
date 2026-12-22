"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Hint } from "@/components/workbench/hint";
import { derivedDatasetLine } from "@/lib/dataset-overview";
import { getDerivedDatasets, type DerivedDataset } from "@/lib/workbench-api";

/**
 * Datasets made from this one: the outputs of merges, curations,
 * v2.1 conversions and segmentation exports that read it, as their registry
 * rows are now. Read-only, read once when the overview opens.
 */
export function DatasetDerivedList({
  datasetId,
}: {
  readonly datasetId: string;
}) {
  const [loaded, setLoaded] = useState<{
    datasetId: string;
    items: DerivedDataset[];
    error: string | null;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    getDerivedDatasets(datasetId, controller.signal).then(
      (items) => setLoaded({ datasetId, items, error: null }),
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setLoaded({
          datasetId,
          items: [],
          error:
            error instanceof Error
              ? error.message
              : "이 데이터셋으로 만든 데이터셋을 불러오지 못했습니다.",
        });
      },
    );
    return () => controller.abort();
  }, [datasetId]);

  const current = loaded?.datasetId === datasetId ? loaded : null;
  return (
    <section
      className="dataset-derived"
      aria-label="이 데이터셋으로 만든 데이터셋"
    >
      <h2>
        이 데이터셋으로 만든 데이터셋{" "}
        <Hint label="목록에 나오는 범위">
          작업이 끝날 때 등록된 결과만 보여 줍니다. 등록되지 않은 결과는 위
          &quot;이 데이터셋의 작업 모두 보기&quot;에서 작업을 펼쳐 &quot;경로
          찾기&quot;로 찾으세요.
        </Hint>
      </h2>
      {!current ? (
        <p role="status">만든 데이터셋을 확인하는 중…</p>
      ) : current.error ? (
        <p role="alert">{current.error}</p>
      ) : current.items.length === 0 ? (
        <p>아직 없습니다.</p>
      ) : (
        <ul>
          {current.items.map((item) => {
            const line = derivedDatasetLine(item);
            return (
              <li key={item.dataset.id}>
                {line.href ? (
                  <Link href={line.href}>{line.name}</Link>
                ) : (
                  <span>{line.name}</span>
                )}
                <small>{line.detail}</small>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
