"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  LuCircleAlert,
  LuCircleCheck,
  LuCircleHelp,
  LuCircleX,
  LuClock3,
  LuLoaderCircle,
  LuRefreshCw,
  LuTriangleAlert,
  LuX,
} from "react-icons/lu";
import {
  datasetCheckState,
  exportGateSummary,
  hasDeferredStatistics,
  VALIDATION_MODE_LABELS,
} from "@/lib/dataset-validation";
import { validationRecordPath } from "@/lib/dataset-navigation";
import { fileCheckWarning } from "@/lib/library-presentation";
import {
  getDatasetInfo,
  listDatasetValidations,
  type DatasetSummary,
  type ValidationRun,
} from "@/lib/workbench-api";

const CHECK_LABELS = {
  unverified: "검증 미확인",
  stale: "메타데이터(meta/info.json) 변경 · 재검사 필요",
  queued: "검사 대기",
  running: "검사 중",
  passed: "검사 통과",
  warning: "경고 있음",
  failed: "검사 실패",
  cancelled: "검사 취소",
  interrupted: "검사 중단",
} as const;

/** The mark beside a check state's words and its tone (the badge's tones). */
export const CHECK_MARKS = {
  unverified: { icon: LuCircleHelp, tone: "warn" },
  stale: { icon: LuCircleAlert, tone: "danger" },
  queued: { icon: LuClock3, tone: "info" },
  running: { icon: LuLoaderCircle, tone: "info" },
  passed: { icon: LuCircleCheck, tone: "ok" },
  warning: { icon: LuTriangleAlert, tone: "warn" },
  failed: { icon: LuCircleX, tone: "danger" },
  cancelled: { icon: LuX, tone: "warn" },
  interrupted: { icon: LuCircleAlert, tone: "warn" },
} as const;

export function DatasetValidationSummary({
  dataset,
  compact = false,
}: {
  readonly dataset: DatasetSummary;
  readonly compact?: boolean;
}) {
  const [loaded, setLoaded] = useState<{
    key: string;
    runs: ValidationRun[];
    deferred: boolean;
    infoError: boolean;
    error: string | null;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = `${dataset.id}:${dataset.fingerprint}`;
  useEffect(() => {
    let active = true;
    setLoaded(null);
    void Promise.allSettled([
      listDatasetValidations(dataset.id, { detail: "summary" }),
      getDatasetInfo(dataset.id),
    ]).then(([history, info]) => {
      if (!active) return;
      setLoaded({
        key,
        runs: history.status === "fulfilled" ? history.value : [],
        error:
          history.status === "rejected"
            ? "검증 기록을 불러오지 못했습니다."
            : null,
        deferred:
          info.status === "fulfilled" && hasDeferredStatistics(info.value),
        infoError: info.status === "rejected",
      });
    });
    return () => {
      active = false;
    };
  }, [dataset.id, key, attempt]);
  const current = loaded?.key === key ? loaded : null;
  const run = current?.runs[0];
  const state = datasetCheckState(dataset, run);
  // The delivery condition, apart from whichever check ran last.
  const gate =
    current && !current.error ? exportGateSummary(dataset, current.runs) : null;
  const fileWarning = fileCheckWarning(dataset);
  const readable = dataset.available && dataset.readiness === "ready";
  const fileWords = !readable
    ? "파일 상태 확인 필요"
    : fileWarning
      ? `열람 가능 · ${fileWarning.badge}`
      : "열람 가능";
  const FileMark = readable && !fileWarning ? LuCircleCheck : LuTriangleAlert;
  const checked = current && !current.error ? current : null;
  const checkWords = `${CHECK_LABELS[state]}${run ? ` · ${VALIDATION_MODE_LABELS[run.mode]}` : ""}`;
  const CheckMark = CHECK_MARKS[state].icon;
  // The state row is always in view; the folded part opens by itself only on
  // the overview and only while it holds something to act on.
  const notesNeedReading =
    Boolean(fileWarning) ||
    (checked !== null && state === "stale") ||
    Boolean(current?.deferred || current?.infoError);
  return (
    <section
      className="dataset-validation-summary"
      aria-label="검증과 학습 준비 상태"
    >
      <header>
        <div>
          <h2>검증과 학습 준비</h2>
          <p
            className="dataset-validation-summary__state"
            data-check-state={
              current?.error ? "error" : current ? state : "loading"
            }
            role="status"
          >
            {!current ? (
              "기록 확인 중…"
            ) : current.error ? (
              "검증 상태 확인 실패"
            ) : (
              <>
                <CheckMark aria-hidden />
                {checkWords}
              </>
            )}
          </p>
          {gate && (
            <p
              className="dataset-validation-summary__gate"
              data-check-state={gate.state}
            >
              내보내기 검사(전달 조건) · {gate.text}
              {gate.run && gate.state !== "stale"
                ? ` · ${new Date(gate.run.created_at).toLocaleString("ko-KR")}`
                : ""}
            </p>
          )}
        </div>
        <button
          type="button"
          className="workbench-button"
          onClick={() => setAttempt((value) => value + 1)}
        >
          <LuRefreshCw aria-hidden />
          상태 다시 확인
        </button>
      </header>
      <div className="dataset-status-grid">
        <div>
          <strong>파일 열람</strong>
          <span data-tone={readable && !fileWarning ? "ok" : "warn"}>
            <FileMark aria-hidden />
            {fileWords}
          </span>
        </div>
        <div
          data-check-state={
            current?.error ? "error" : current ? state : "loading"
          }
        >
          <strong>최근 검증</strong>
          {!current ? (
            <p role="status">검증 기록 확인 중…</p>
          ) : current.error ? (
            <p role="alert">{current.error}</p>
          ) : (
            <span data-tone={CHECK_MARKS[state].tone}>
              <CheckMark aria-hidden />
              {checkWords}
            </span>
          )}
          <Link href={validationRecordPath(dataset.id, run?.job_id)}>
            검증 기록 확인
          </Link>
        </div>
      </div>
      <details open={!compact && notesNeedReading}>
        <summary>검사 범위와 학습 전 확인 사항</summary>
        <div className="dataset-status-notes">
          <div>
            <strong>파일 열람</strong>
            <span>{fileWords}</span>
            {fileWarning && (
              <p>
                {fileWarning.lines.join(" / ")}. {fileWarning.advice}
              </p>
            )}
          </div>
          {checked && (
            <div data-check-state={state}>
              <strong>최근 검증</strong>
              <span>{checkWords}</span>
              {run && <p>{new Date(run.created_at).toLocaleString("ko-KR")}</p>}
              {run?.result && (
                <p>
                  검사 에피소드 {run.result.checked_episodes} /{" "}
                  {run.result.total_episodes} · 실패 {run.result.failures} ·
                  경고 {run.result.warnings}
                </p>
              )}
              {state === "stale" && (
                <p>
                  이 기록은 현재 메타데이터 지문(meta/info.json)과 다릅니다.
                  다시 검사하세요.
                </p>
              )}
            </div>
          )}
          {(current?.deferred || current?.infoError) && (
            <div>
              <strong>학습 전 확인</strong>
              {current.deferred && (
                <>
                  <span>분포 통계 재계산 필요</span>
                  <p>
                    이 데이터는 통계 재계산이 보류됐습니다. 최종 학습 데이터로
                    정규화 통계를 계산하세요.
                  </p>
                </>
              )}
              {current.infoError && (
                <p role="status">학습 관련 메타정보를 읽지 못했습니다.</p>
              )}
            </div>
          )}
        </div>
      </details>
    </section>
  );
}
