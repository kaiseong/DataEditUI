"use client";

import Link from "next/link";
import { useState } from "react";
import { LuTriangleAlert } from "react-icons/lu";
import { ValidationProgress } from "./validation-progress";
import { groupValidationIssues } from "@/lib/validation-issues";
import {
  isOtherRevision,
  validationRunHeadline,
} from "@/lib/dataset-validation";
import {
  getJob,
  publicJobError,
  type ValidationResult,
  type ValidationRun,
} from "@/lib/workbench-api";
import { registeredDatasetViewerPath } from "@/utils/versionUtils";

/** Episode links shown per issue kind before "외 N개". */
const EPISODE_LINKS = 40;

export function ValidationRunCard({
  run,
  stale,
  currentFingerprint,
  onDelete,
}: {
  run: ValidationRun;
  stale: boolean;
  /** The dataset's revision now: a check of another one says so. */
  currentFingerprint?: string | null;
  onDelete: (run: ValidationRun) => Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Summary lists carry the first issues only; the rest load when opened.
  const [fullIssues, setFullIssues] = useState<
    ValidationResult["issues"] | null
  >(null);
  const [issuesState, setIssuesState] = useState<"idle" | "loading" | "error">(
    "idle",
  );
  const active = run.status === "queued" || run.status === "running";
  const issues = fullIssues ?? run.result?.issues ?? [];
  const issuesTotal = fullIssues
    ? fullIssues.length
    : (run.result?.issues_total ?? issues.length);
  const truncated = issuesTotal > issues.length;
  const groups = groupValidationIssues(issues);
  const viewer = registeredDatasetViewerPath(run.dataset_id);
  const olderRevision = isOtherRevision(run, currentFingerprint);

  async function loadAllIssues() {
    if (!truncated || issuesState === "loading") return;
    setIssuesState("loading");
    try {
      const job = await getJob(run.job_id);
      const result = job.result as Partial<ValidationResult> | null;
      setFullIssues(Array.isArray(result?.issues) ? result.issues : []);
      setIssuesState("idle");
    } catch {
      setIssuesState("error");
    }
  }
  const label = {
    quick: "빠른 검사",
    full: "전체 검사",
    export_gate: "내보내기 검사",
  }[run.mode];

  async function remove() {
    if (active || deleting) return;
    setDeleting(true);
    setError(null);
    try {
      await onDelete(run);
      setConfirming(false);
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "검사 기록을 삭제하지 못했습니다.",
      );
    } finally {
      setDeleting(false);
    }
  }

  return (
    <article className="validation-run-card" aria-label={`${label} 기록`}>
      <div className="validation-run-card__head">
        <strong>{label}</strong>
        <time>{new Date(run.created_at).toLocaleString("ko-KR")}</time>
        <button
          type="button"
          className="workbench-button workbench-button--quiet"
          disabled={active || deleting}
          onClick={() => setConfirming(true)}
          title={
            active
              ? "진행 중인 검사는 삭제할 수 없습니다."
              : "이 검사 기록 삭제"
          }
        >
          {deleting ? "삭제 중…" : "기록 삭제"}
        </button>
      </div>
      {active ? (
        <ValidationProgress run={run} stale={stale} />
      ) : (
        <details>
          <summary>{validationRunHeadline(run, currentFingerprint)}</summary>
          {olderRevision && (
            <p>
              데이터셋이 바뀌기 전 리비전(
              <span className="font-mono">
                {run.dataset_fingerprint.slice(0, 10)}
              </span>
              )에서 한 검사입니다. 지금 데이터의 결과가 아닙니다.
            </p>
          )}
          <ValidationProgress run={run} stale={stale} />
          {run.error_code && (
            <p role="alert">
              {publicJobError(run.error_code, run.error_message, run.status)}
            </p>
          )}
        </details>
      )}
      {issues.length > 0 && (
        <details
          onToggle={(event) => {
            if (event.currentTarget.open) void loadAllIssues();
          }}
        >
          <summary>문제 상세 · {issuesTotal}건</summary>
          {truncated && (
            <p role="status">
              {issuesState === "error"
                ? `처음 ${issues.length}건만 표시합니다. 전체 목록을 불러오지 못했습니다. 다시 열어 보세요.`
                : `처음 ${issues.length}건을 표시합니다. 전체 목록을 불러오는 중…`}
            </p>
          )}
          <ul className="validation-issue-groups" aria-label="검증 문제 상세">
            {groups.map((group) => (
              <li key={group.key}>
                <details>
                  <summary>
                    <strong data-severity={group.severity}>
                      {group.severityLabel}
                    </strong>{" "}
                    {group.label} · {group.count.toLocaleString("ko-KR")}건
                    {group.episodes.length > 0 &&
                      ` · 에피소드 ${group.episodes.length.toLocaleString("ko-KR")}개`}
                  </summary>
                  {group.action && <p>{group.action}</p>}
                  {group.episodes.length > 0 && (
                    <p className="validation-issue-groups__episodes">
                      <span>에피소드 (뷰어에서 열기):</span>
                      {group.episodes.slice(0, EPISODE_LINKS).map((episode) => (
                        <Link
                          key={episode}
                          href={`${viewer}/episode_${episode}`}
                          title={`에피소드 ${episode} 뷰어에서 열기`}
                        >
                          {episode}
                        </Link>
                      ))}
                      {group.episodes.length > EPISODE_LINKS &&
                        ` 외 ${(group.episodes.length - EPISODE_LINKS).toLocaleString("ko-KR")}개`}
                    </p>
                  )}
                  <div className="validation-issue-groups__detail">
                    <code>{group.code}</code>
                    {group.messages.map((message) => (
                      <p key={message}>{message}</p>
                    ))}
                    {group.moreMessages > 0 && (
                      <p>
                        다른 내용 {group.moreMessages.toLocaleString("ko-KR")}
                        가지
                      </p>
                    )}
                  </div>
                </details>
              </li>
            ))}
          </ul>
        </details>
      )}
      {confirming && (
        <div
          className="validation-run-card__confirm"
          role="group"
          aria-label="검사 기록 삭제 확인"
        >
          <LuTriangleAlert aria-hidden />
          <p>
            이 기록을 검사 목록에서 삭제할까요? 모든 사용자 목록에 적용됩니다.
            데이터셋 원본은 삭제하지 않습니다.
          </p>
          <p>
            내보내기 검사 기록 삭제 시 재검사가 필요할 수 있습니다. 작업 로그는
            안전 확인용으로 보존됩니다.
          </p>
          <div>
            <button
              type="button"
              className="workbench-button validation-run-card__confirm-button"
              disabled={deleting}
              onClick={() => void remove()}
            >
              삭제 확인
            </button>
            <button
              type="button"
              className="workbench-button"
              disabled={deleting}
              onClick={() => {
                setConfirming(false);
                setError(null);
              }}
            >
              취소
            </button>
          </div>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
    </article>
  );
}
