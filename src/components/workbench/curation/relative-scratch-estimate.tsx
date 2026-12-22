"use client";

import { useEffect, useState } from "react";
import { getRelativeScratch, type RelativeScratch } from "@/lib/workbench-api";
import { relativeScratchBytes } from "@/lib/curation-presentation";
import { formatBytes } from "@/lib/library-presentation";

type Props = {
  datasetId: string;
  actionWidth: number;
  chunkSize: number;
  /** The selected episodes, or null while flags are loading. */
  episodes: number[] | null;
  trimmed: boolean;
  split: boolean;
};

/**
 * Scratch space exact Relative statistics will need for the current
 * selection and chunk length, next to the server's limit (a run over it is
 * refused before its job copies anything).
 */
export function RelativeScratchEstimate({
  datasetId,
  actionWidth,
  chunkSize,
  episodes,
  trimmed,
  split,
}: Props) {
  const [loaded, setLoaded] = useState<{
    datasetId: string;
    scratch: RelativeScratch | null;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    getRelativeScratch(datasetId)
      .then((scratch) => {
        if (!cancelled) setLoaded({ datasetId, scratch });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ datasetId, scratch: null });
      });
    return () => {
      cancelled = true;
    };
  }, [datasetId]);

  if (loaded?.datasetId !== datasetId || episodes === null) {
    return <p className="curation-relative-status">예상 임시 공간 계산 중…</p>;
  }
  const scratch = loaded.scratch;
  const lengths = episodes.map((index) =>
    scratch ? scratch.episode_lengths[String(index)] : undefined,
  );
  if (
    !scratch ||
    !Number.isInteger(chunkSize) ||
    chunkSize < 1 ||
    lengths.some((length) => length === undefined)
  ) {
    return (
      <p className="curation-relative-status">
        예상 임시 공간을 미리 계산하지 못했습니다. 실행할 때 다시 확인합니다.
      </p>
    );
  }
  const required = relativeScratchBytes(
    actionWidth,
    lengths as number[],
    chunkSize,
  );
  const over = required > scratch.limit_bytes;
  // Trimmed episodes and each half of a split need less than this bound.
  const upperBound = trimmed || split;
  const basis = [
    trimmed ? "Trim 전 길이 기준" : null,
    split ? "Train·Eval 합계 기준" : null,
  ].filter(Boolean);
  return (
    <p
      className={`curation-relative-status${over ? " is-error" : ""}`}
      role={over ? "alert" : undefined}
    >
      예상 임시 공간 {formatBytes(required)} / 한도{" "}
      {formatBytes(scratch.limit_bytes)} · Action {actionWidth}차원 전체 × chunk
      수 × chunk 길이 × 8바이트
      {basis.length ? ` · ${basis.join(", ")}이라 실제로는 더 작습니다` : ""}
      {over
        ? upperBound
          ? " · 한도를 넘을 수 있어 실행할 때 정확히 확인합니다."
          : " · 한도를 넘어 실행 요청이 거절됩니다. chunk 길이를 줄이거나 에피소드를 나누세요."
        : ""}
    </p>
  );
}
