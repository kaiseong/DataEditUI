"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { JobProgress } from "./job-progress";
import {
  formatRemaining,
  jobDescription,
  jobLabel,
  runningEstimate,
} from "@/lib/job-presentation";
import { needsAttention } from "@/lib/job-groups";
import { jobErrorReport, jobRerun, mergeRerunHref } from "@/lib/job-rerun";
import {
  LuCheck,
  LuChevronDown,
  LuCircleAlert,
  LuCircleCheck,
  LuCircleX,
  LuClock3,
  LuCopy,
  LuLoaderCircle,
  LuRefreshCw,
  LuRotateCcw,
  LuX,
} from "react-icons/lu";
import {
  acknowledgeJob,
  isActiveJob,
  listJobEvents,
  publicJobError,
  type Job,
  type JobBatchSummary,
  type JobEvent,
  type JobStatus,
  type Profile,
} from "@/lib/workbench-api";

const STATUS: Record<
  JobStatus,
  { label: string; icon: typeof LuClock3; tone: string }
> = {
  queued: { label: "대기 중", icon: LuClock3, tone: "waiting" },
  running: { label: "실행 중", icon: LuLoaderCircle, tone: "running" },
  succeeded: { label: "완료", icon: LuCircleCheck, tone: "success" },
  failed: { label: "실패", icon: LuCircleX, tone: "error" },
  interrupted: { label: "중단됨", icon: LuCircleAlert, tone: "error" },
  cancelled: { label: "취소됨", icon: LuX, tone: "muted" },
};

/**
 * An ended batch by its previews: unseen failures first, then seen ones, then
 * previews stopped with "묶음 중지".
 */
function batchRowStatus({ attention, counts }: JobBatchSummary) {
  if (attention > 0) return STATUS.failed;
  if ((counts.failed ?? 0) + (counts.interrupted ?? 0) > 0)
    return { ...STATUS.failed, label: "실패 · 확인함" };
  if (counts.cancelled)
    return counts.succeeded
      ? { ...STATUS.succeeded, label: "완료 · 일부 중지" }
      : { ...STATUS.cancelled, label: "중지됨" };
  return STATUS.succeeded;
}

/** Row state: timeouts and acknowledged failures read differently. */
function rowStatus(job: Job) {
  const status = STATUS[job.status];
  // The server sends a folded batch's own state: running while any preview is.
  if (job.batch_summary)
    return isActiveJob(job.status) ? status : batchRowStatus(job.batch_summary);
  if (job.status !== "failed") return status;
  if (job.error_code === "job_timeout")
    return {
      ...status,
      label: needsAttention(job) ? "제한 시간 초과" : "제한 시간 초과 · 확인함",
    };
  return needsAttention(job) ? status : { ...status, label: "실패 · 확인함" };
}

export default function JobRow({
  job,
  profile,
  currentProfileId,
  onJobUpdate,
  stale = false,
  expanded,
  onExpandedChange,
}: {
  job: Job;
  profile?: Profile;
  currentProfileId?: string;
  onJobUpdate?: (job: Job) => void;
  stale?: boolean;
  /** Owned by the list, so a row stays open when its job moves between groups. */
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
}) {
  const [events, setEvents] = useState<JobEvent[] | null>(null);
  const [eventsError, setEventsError] = useState<string | null>(null);
  const [acknowledging, setAcknowledging] = useState(false);
  const [acknowledgeError, setAcknowledgeError] = useState<string | null>(null);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [rerunning, setRerunning] = useState(false);
  const [rerunNotice, setRerunNotice] = useState<string | null>(null);
  const [rerunJobId, setRerunJobId] = useState<string | null>(null);
  // One key until the server answers: a retry after a lost answer replays it.
  const rerunKey = useRef<string | null>(null);
  const rerun = jobRerun(job, currentProfileId);
  // A merge is asked again on its own screen, which first shows the Task
  // edits and Flags a new request applies.
  const mergeAgain = mergeRerunHref(job, currentProfileId);
  const hasError =
    Boolean(job.error_code || job.error_message) ||
    job.status === "failed" ||
    job.status === "interrupted";
  const status = rowStatus(job);
  const StatusIcon = status.icon;
  // The line under the name; cut at the column's edge, whole on hover.
  const identity = [jobDescription(job), profile?.name ?? "알 수 없는 사용자"]
    .filter(Boolean)
    .join(" · ");
  // The line's middle: a running job's whole-job bar, or why a job stopped.
  const estimate =
    job.status === "running" ? runningEstimate(job, Date.now()) : null;
  const reason =
    !estimate &&
    job.error_code &&
    (job.status === "failed" || job.status === "interrupted")
      ? publicJobError(job.error_code, job.error_message, job.status)
      : null;
  const canAcknowledge =
    needsAttention(job) &&
    Boolean(currentProfileId) &&
    job.profile_id === currentProfileId;

  async function acknowledge() {
    if (!currentProfileId || acknowledging) return;
    setAcknowledging(true);
    setAcknowledgeError(null);
    try {
      const updated = await acknowledgeJob(job.id, currentProfileId);
      // The answer is a plain job: keep what only the list knows (a batch's
      // own state and counts).
      onJobUpdate?.({
        ...updated,
        dataset_name: updated.dataset_name ?? job.dataset_name,
        ...(job.batch_summary && {
          status: job.status,
          batch_summary: { ...job.batch_summary, attention: 0 },
        }),
      });
    } catch (error) {
      setAcknowledgeError(
        error instanceof Error ? error.message : "확인 처리하지 못했습니다.",
      );
    } finally {
      setAcknowledging(false);
    }
  }

  async function copyReport() {
    try {
      await navigator.clipboard.writeText(jobErrorReport(job));
      setCopyNotice("작업 ID·오류 코드·원문을 복사했습니다.");
    } catch {
      setCopyNotice(
        "복사하지 못했습니다. 아래 오류 원문을 직접 선택해 복사하세요.",
      );
    }
  }

  async function runAgain() {
    if (!rerun || !currentProfileId || rerunning || rerunJobId) return;
    setRerunning(true);
    setRerunNotice(null);
    rerunKey.current ??= crypto.randomUUID();
    try {
      const created = await rerun(currentProfileId, rerunKey.current);
      rerunKey.current = null;
      setRerunJobId(created.id);
      setRerunNotice(
        `같은 설정으로 새 작업을 접수했습니다 (작업 ${created.id.slice(0, 8)}). 진행 상황은 작업 도크와 이 목록에 보입니다.`,
      );
    } catch (error) {
      setRerunNotice(
        error instanceof Error ? error.message : "다시 실행하지 못했습니다.",
      );
    } finally {
      setRerunning(false);
    }
  }

  useEffect(() => {
    if (!expanded) return;
    let active = true;
    setEvents(null);
    setEventsError(null);
    void listJobEvents(job.id)
      .then((loaded) => active && setEvents(loaded))
      .catch((error: unknown) => {
        if (active) {
          setEventsError(
            error instanceof Error
              ? error.message
              : "상세 기록을 불러오지 못했습니다.",
          );
        }
      });
    return () => {
      active = false;
    };
  }, [expanded, job.id, job.status]);

  return (
    <article className="job-row">
      <button
        type="button"
        className="job-row__summary"
        onClick={() => onExpandedChange(!expanded)}
        aria-expanded={expanded}
      >
        <span className="job-row__identity">
          <strong>{jobLabel(job)}</strong>
          <small title={identity}>{identity}</small>
        </span>
        {/* Drawn first (CSS grid), read after the name: the button's name
            keeps its order. */}
        <span className={`job-row__state job-row__state--${status.tone}`}>
          <StatusIcon
            className={
              job.status === "running" ? "motion-safe:animate-spin" : ""
            }
            aria-hidden
          />
          {status.label}
        </span>
        {estimate ? (
          <span className="job-row__note">
            <span className="job-row__bar" aria-hidden>
              <i style={{ width: `${estimate.percent}%` }} />
            </span>
            <strong>{estimate.percent}%</strong>
          </span>
        ) : (
          reason && (
            <span className="job-row__note">
              {/* Open, the row says why once, in full, below. */}
              {!expanded && <span className="job-row__reason">{reason}</span>}
            </span>
          )
        )}
        {estimate?.remainingSeconds != null ? (
          <span className="job-row__time">
            약 {formatRemaining(estimate.remainingSeconds)} 남음
          </span>
        ) : (
          <time className="job-row__time" dateTime={job.created_at}>
            {formatRelativeDate(job.created_at)}
          </time>
        )}
        <LuChevronDown
          className={`job-row__chevron ${expanded ? "is-expanded" : ""}`}
          aria-hidden
        />
      </button>

      {/* Every job is one line; its progress card (with the cancel button)
          and its record open on demand. */}
      {expanded && (
        <JobProgress
          job={job}
          stale={stale}
          compact
          currentProfileId={currentProfileId}
          onJobUpdate={onJobUpdate}
        />
      )}
      {expanded && (
        <div className="job-row__detail">
          {job.error_code && (
            <p className="job-row__error" role="alert">
              {publicJobError(job.error_code, job.error_message, job.status)}
            </p>
          )}
          {hasError && (
            <details className="job-row__raw">
              <summary>오류 원문 · 작업 ID</summary>
              <pre>{jobErrorReport(job)}</pre>
            </details>
          )}
          {(canAcknowledge || hasError || rerun || mergeAgain) && (
            <div className="job-row__actions">
              {canAcknowledge && (
                <button
                  type="button"
                  className="workbench-button"
                  disabled={acknowledging}
                  onClick={() => void acknowledge()}
                  title="원인을 확인했으면 '확인 필요' 목록에서 날짜별 기록으로 옮깁니다."
                >
                  <LuCheck aria-hidden />
                  {acknowledging
                    ? "처리 중…"
                    : job.batch_summary
                      ? "확인함 (묶음의 실패 전체)"
                      : "확인함"}
                </button>
              )}
              {hasError && (
                <button
                  type="button"
                  className="workbench-button"
                  onClick={() => void copyReport()}
                >
                  <LuCopy aria-hidden /> 오류 내용 복사
                </button>
              )}
              {rerun && (
                <button
                  type="button"
                  className="workbench-button"
                  disabled={rerunning || Boolean(rerunJobId)}
                  onClick={() => void runAgain()}
                  title="이 작업과 같은 대상·이름·설정으로 새 작업을 요청합니다. 요청할 때의 검사를 다시 거칩니다."
                >
                  <LuRotateCcw aria-hidden />
                  {rerunning ? "요청 중…" : "같은 설정으로 다시 실행"}
                </button>
              )}
              {mergeAgain && (
                <Link
                  className="workbench-button"
                  href={mergeAgain}
                  title="원본·순서·새 데이터셋 이름·로봇 종류·Flag 선택을 채운 합치기 화면을 엽니다. 지금 적용될 Task 수정과 Flag를 확인한 뒤 시작하세요."
                >
                  <LuRotateCcw aria-hidden /> 합치기 화면에서 다시 열기
                </Link>
              )}
            </div>
          )}
          {copyNotice && <p role="status">{copyNotice}</p>}
          {rerunNotice &&
            (rerunJobId ? (
              <p role="status">{rerunNotice}</p>
            ) : (
              <p className="job-row__error" role="alert">
                {rerunNotice}
              </p>
            ))}
          {acknowledgeError && (
            <p className="job-row__error" role="alert">
              {acknowledgeError}
            </p>
          )}
          {eventsError ? (
            <p className="job-row__events-error">{eventsError}</p>
          ) : !events ? (
            <p className="job-row__events-loading">
              <LuRefreshCw className="motion-safe:animate-spin" aria-hidden />{" "}
              기록 불러오는 중…
            </p>
          ) : (
            <ol className="job-events">
              {events.map((event) => (
                <li key={event.sequence}>
                  <span />
                  <div>
                    <strong>{eventLabel(event.event_type)}</strong>
                    <time dateTime={event.created_at}>
                      {formatDate(event.created_at)}
                    </time>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </article>
  );
}

function eventLabel(eventType: string) {
  return (
    {
      queued: "작업 접수",
      dispatched: "작업자에게 전달",
      running: "작업 시작",
      succeeded: "작업 완료",
      failed: "작업 실패",
      interrupted: "작업 중단",
      cancelled: "사용자 취소",
      acknowledged: "확인함 표시",
      cancellation_requested: "사용자 취소 요청",
      requeued: "자동 재시도 대기",
      dispatch_uncertain: "전달 상태 확인 중",
      dispatch_recovered: "작업 전달 복구",
    }[eventType] ?? "기타 작업 기록"
  );
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat("ko-KR", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value));
}

function formatRelativeDate(value: string) {
  const elapsed = Date.now() - new Date(value).getTime();
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return "방금 전";
  if (minutes < 60) return `${minutes}분 전`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}시간 전`;
  return formatDate(value);
}
