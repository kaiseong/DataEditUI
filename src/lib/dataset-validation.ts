import type { DatasetSummary, ValidationRun } from "./workbench-api";

export type DatasetCheckState =
  | "unverified"
  | "stale"
  | "queued"
  | "running"
  | "passed"
  | "warning"
  | "failed"
  | "cancelled"
  | "interrupted";

export const VALIDATION_MODE_LABELS = {
  quick: "빠른 검사",
  full: "전체 검사",
  export_gate: "내보내기 검사",
} as const;

export function datasetCheckState(
  dataset: Pick<DatasetSummary, "id" | "fingerprint">,
  run: ValidationRun | undefined,
): DatasetCheckState {
  if (!run || run.dataset_id !== dataset.id) return "unverified";
  if (run.dataset_fingerprint !== dataset.fingerprint) return "stale";
  switch (run.status) {
    case "queued":
    case "running":
    case "failed":
    case "cancelled":
    case "interrupted":
      return run.status;
    case "succeeded":
      if (!run.result) return "unverified";
      if (!run.result.passed || run.result.failures > 0) return "failed";
      return run.result.warnings > 0 ? "warning" : "passed";
  }
}

/**
 * The export gate (the delivery condition) that speaks for the current
 * revision, chosen as a delivery chooses it: the newest one on this
 * revision, even when it is still running or did not pass (a delivery then
 * runs the gate again), else the newest of an older revision. `runs` are
 * newest first.
 */
export function latestExportGate(
  dataset: Pick<DatasetSummary, "id" | "fingerprint">,
  runs: readonly ValidationRun[],
): ValidationRun | undefined {
  const gates = runs.filter(
    (run) => run.mode === "export_gate" && run.dataset_id === dataset.id,
  );
  return (
    gates.find((run) => run.dataset_fingerprint === dataset.fingerprint) ??
    gates[0]
  );
}

const EXPORT_GATE_TEXT: Record<DatasetCheckState, string> = {
  unverified: "기록 없음 · 전달할 때 자동으로 실행합니다",
  stale: "이전 리비전에서만 실행됨 · 전달할 때 다시 실행합니다",
  queued: "대기 중",
  running: "검사 중",
  passed: "현재 리비전에서 통과",
  warning: "현재 리비전에서 통과 · 경고 있음",
  failed: "현재 리비전에서 실패 · 문제를 고치기 전에는 전달되지 않습니다",
  cancelled: "취소됨 · 전달할 때 다시 실행합니다",
  interrupted: "중단됨 · 전달할 때 다시 실행합니다",
};

/** The summary's export gate line: state for the colour, text, its run. */
export function exportGateSummary(
  dataset: Pick<DatasetSummary, "id" | "fingerprint">,
  runs: readonly ValidationRun[],
): { state: DatasetCheckState; text: string; run: ValidationRun | undefined } {
  const run = latestExportGate(dataset, runs);
  const state = datasetCheckState(dataset, run);
  // A pass under an older validator policy is not reused by a delivery.
  if (
    (state === "passed" || state === "warning") &&
    run?.current_policy === false
  )
    return {
      state: "stale",
      text: "이전 검사 규칙 기준으로 통과 · 전달할 때 다시 실행합니다",
      run,
    };
  return {
    state,
    // A check job that broke says nothing about the data: it runs again.
    text:
      state === "failed" && run?.status === "failed"
        ? "검사 작업 실패 · 결과 없음 · 전달할 때 다시 실행합니다"
        : EXPORT_GATE_TEXT[state],
    run,
  };
}

/**
 * The folded line of a finished check on the 검증 screen. A check made on
 * another revision of the dataset says so first, and a check job that
 * broke says it failed instead of offering a result.
 */
export function validationRunHeadline(
  run: Pick<ValidationRun, "dataset_fingerprint" | "status" | "result">,
  currentFingerprint: string | null | undefined,
): string {
  const outcome = run.result
    ? `실패 ${run.result.failures} · 경고 ${run.result.warnings}`
    : run.status === "failed"
      ? "검사 작업 실패 · 결과 없음"
      : run.status === "cancelled"
        ? "취소됨 · 결과 없음"
        : run.status === "interrupted"
          ? "중단됨 · 결과 없음"
          : "결과 확인";
  const older = isOtherRevision(run, currentFingerprint);
  return `${older ? "이전 리비전 기준 · " : ""}검사 결과 · ${outcome}`;
}

/** A check made on another revision than the one known now. */
export function isOtherRevision(
  run: Pick<ValidationRun, "dataset_fingerprint">,
  currentFingerprint: string | null | undefined,
): boolean {
  return (
    Boolean(currentFingerprint) &&
    Boolean(run.dataset_fingerprint) &&
    run.dataset_fingerprint !== currentFingerprint
  );
}

export function hasDeferredStatistics(info: unknown): boolean {
  if (
    !info ||
    typeof info !== "object" ||
    !("datasetui_statistics_status" in info)
  )
    return false;
  const value = info.datasetui_statistics_status;
  return (
    value === "deferred" ||
    (typeof value === "object" &&
      value !== null &&
      "status" in value &&
      value.status === "deferred")
  );
}
