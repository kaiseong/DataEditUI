"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  LuActivity,
  LuChevronRight,
  LuCircleAlert,
  LuCircleCheck,
  LuCircleX,
  LuLoaderCircle,
  LuTriangleAlert,
} from "react-icons/lu";
import { publishActiveJobs } from "@/lib/job-activity-store";
import { waitEntry } from "./workbench-band";
import { useProfile } from "./profile-context";
import { JobProgress } from "./job-progress";
import {
  getJob,
  isActiveJob,
  JOB_ACCEPTED_EVENT,
  listActiveTeamJobs,
  listJobs,
  notifyDatasetsChanged,
  type Job,
} from "@/lib/workbench-api";
import {
  jobDescription,
  jobLabel,
  jobResultLinks,
  jobResultNote,
} from "@/lib/job-presentation";
import {
  ATTENTION_DAYS,
  attentionCount,
  attentionSince,
  endedJobIds,
  jobNotice,
  KEPT_NOTICES,
  myJobsFirst,
  NOTICE_CLOSE_MS,
  noticesOnScreen,
  QUIET_JOB_KINDS,
  RECENT_EXCLUDED_KINDS,
  recentJobs,
  selfClosingNoticeIds,
  titleWithBadge,
  watchedJobIds,
  type JobNotice,
} from "@/lib/job-notifications";
import { ResourceSchedulerStatus } from "./resource-scheduler-status";
import { startPolling, throttle } from "@/lib/use-polling";

const POLL_INTERVAL_MS = 5000;
/**
 * A hidden tab still looks now and then: its title tells that a job of mine
 * ended. Showing the tab again looks at once.
 */
const HIDDEN_POLL_MS = 60_000;
/**
 * Accepted work makes the dock look again at once, but at most once a second:
 * sharing an object to every episode queues one preview each.
 */
const ACCEPTED_LOOK_MS = 1000;
/** A poll that takes longer is given up and shown as late. */
const POLL_TIMEOUT_MS = 15_000;
const RECENT_JOBS = 5;
/** Newest rows read each poll (mine and the team's): recent finishes and the notices' results. */
const RECENT_WINDOW = 20;
const ATTENTION_PAGE = 100;
const MAX_NOTICES = 3;
const ATTENTION_LINK = "/jobs?filter=attention";

export function WorkbenchJobProgress() {
  const { currentProfile } = useProfile();
  const profileId = currentProfile?.id;
  const [activeJobs, setActiveJobs] = useState<Job[]>([]);
  const [recent, setRecent] = useState<Job[]>([]);
  // Unseen failures of mine in the last ATTENTION_DAYS; "+" past one page.
  const [attention, setAttention] = useState({ count: 0, more: false });
  const [notices, setNotices] = useState<JobNotice[]>([]);
  // A finished job's notice closes by itself, not while the pointer
  // or the keyboard is on the notices, nor while the tab is hidden (its
  // title badge tells a background tab).
  const [noticeHover, setNoticeHover] = useState(false);
  const noticesBox = useRef<HTMLDivElement>(null);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const [noticeFocus, setNoticeFocus] = useState(false);
  const [tabHidden, setTabHidden] = useState(false);
  const [stale, setStale] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [refresh, setRefresh] = useState(0);
  // Kept across poll restarts: the restarts it makes count against its spacing.
  const [acceptedLook] = useState(() =>
    throttle(() => setRefresh((value) => value + 1), ACCEPTED_LOOK_MS),
  );
  const [expanded, setExpanded] = useState(false);
  const pathname = usePathname();
  const dock = useRef<HTMLElement>(null);
  const summaryButton = useRef<HTMLButtonElement>(null);
  const details = useRef<HTMLDivElement>(null);
  const activeIds = useRef<ReadonlySet<string>>(new Set());
  // Ended jobs among the newest rows at the last poll; null before the first.
  const endedIds = useRef<ReadonlySet<string> | null>(null);
  // This profile's running jobs at the last poll; kept across poll restarts
  // so a job that ends while another is being submitted still gets its notice.
  const watched = useRef<{ profileId?: string; ids: ReadonlySet<string> }>({
    ids: new Set(),
  });

  // Shares this poll's jobs with the wait entry in the page band
  // (job-activity-store.ts).
  useEffect(() => publishActiveJobs(activeJobs), [activeJobs]);

  // Close the dialog when the page changes.
  useEffect(() => setExpanded(false), [pathname]);

  // The tab title tells a background tab that a job of mine ended.
  useEffect(() => {
    document.title = titleWithBadge(document.title, notices);
  }, [notices, pathname]);

  useEffect(() => {
    const sync = () => setTabHidden(document.hidden);
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);

  // A notice removed under the pointer sends no pointerleave: the next
  // element the pointer goes over tells whether it is still on the notices.
  useEffect(() => {
    if (!noticeHover) return;
    const over = (event: PointerEvent) => {
      const box = noticesBox.current;
      if (!box || !box.contains(event.target as Node)) setNoticeHover(false);
    };
    document.addEventListener("pointerover", over);
    return () => document.removeEventListener("pointerover", over);
  }, [noticeHover]);

  // Where the pointer is, also after it left the notices: a notice closed
  // with the mouse asks whether the pointer is still on one (dismiss).
  const anyNotice = notices.length > 0;
  useEffect(() => {
    if (!anyNotice) return;
    const move = (event: PointerEvent) => {
      lastPointer.current = { x: event.clientX, y: event.clientY };
    };
    document.addEventListener("pointermove", move, { passive: true });
    return () => document.removeEventListener("pointermove", move);
  }, [anyNotice]);

  // No leave or blur event follows when the last notice closes, so both flags
  // are reset here.
  useEffect(() => {
    if (notices.length) return;
    setNoticeHover(false);
    setNoticeFocus(false);
  }, [notices.length]);

  // At most MAX_NOTICES on screen: failures and notices with a next step
  // first; the rest wait for a place and are counted under them. Only a
  // notice on screen closes by itself: one still waiting is not yet seen.
  const onScreen = noticesOnScreen(notices, MAX_NOTICES);
  const selfClosing = selfClosingNoticeIds(onScreen.shown).join(" ");
  useEffect(() => {
    if (!selfClosing || noticeHover || noticeFocus || tabHidden) return;
    const closing = new Set(selfClosing.split(" "));
    const timer = setTimeout(
      () =>
        setNotices((current) =>
          current.filter((notice) => !closing.has(notice.job.id)),
        ),
      NOTICE_CLOSE_MS,
    );
    return () => clearTimeout(timer);
  }, [selfClosing, noticeHover, noticeFocus, tabHidden]);

  // Opening moves focus to the panel's first control; Escape and
  // 닫기 bring it back to the summary button.
  useEffect(() => {
    if (expanded)
      details.current
        ?.querySelector<HTMLElement>("button, a[href], input, select")
        ?.focus();
  }, [expanded]);

  useEffect(() => {
    if (!expanded) return;
    // A dialog over the page (the question about leaving an unsaved object
    // edit) is not the page: Escape and a press in it answer the dialog, and
    // a link in this panel waits for that answer.
    const inDialog = (event: Event) =>
      event.target instanceof Element && !!event.target.closest("dialog");
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || inDialog(event)) return;
      setExpanded(false);
      summaryButton.current?.focus();
    };
    const onPointer = (event: PointerEvent) => {
      if (dock.current?.contains(event.target as Node) || inDialog(event))
        return;
      setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointer);
    };
  }, [expanded]);

  useEffect(() => {
    async function poll(stopped: AbortSignal) {
      // Aborted when the poll stops, or when it takes too long.
      const controller = new AbortController();
      const abort = () => controller.abort();
      stopped.addEventListener("abort", abort);
      const timeout = setTimeout(abort, POLL_TIMEOUT_MS);
      try {
        // Compact results, folded batches and small recent pages: a full list
        // (200 jobs with per-episode results) would be ~6 MB every poll.
        const recentPage = {
          limit: RECENT_WINDOW,
          detail: "summary" as const,
          foldBatches: true,
          excludeKinds: [...RECENT_EXCLUDED_KINDS],
        };
        const [running, newest, mine, failures] = await Promise.all([
          listActiveTeamJobs(controller.signal, { foldBatches: true }),
          listJobs(undefined, controller.signal, recentPage),
          // My own page: the team's newest rows can push out a long job of
          // mine that ends now.
          profileId
            ? listJobs(profileId, controller.signal, recentPage)
            : Promise.resolve([]),
          // Failures the editor or review list already showed (samples,
          // previews, calibrations) and old ones stay in 작업 기록 only.
          profileId
            ? listJobs(profileId, controller.signal, {
                limit: ATTENTION_PAGE,
                detail: "summary",
                foldBatches: true,
                needsAttention: true,
                excludeKinds: [...QUIET_JOB_KINDS],
                finishedAfter: attentionSince(),
              })
            : Promise.resolve([]),
        ]);
        if (stopped.aborted) return null;
        setActiveJobs(running);
        setRecent(recentJobs(mine, newest, profileId, RECENT_JOBS));
        setAttention({
          count: attentionCount(failures),
          more: failures.length === ATTENTION_PAGE,
        });
        // A job that stopped being active may have made, renamed or removed a
        // dataset: let the dataset lists reload. Previews and samples do not.
        // So does one that started and ended between two polls.
        const nowActive = new Set(
          running
            .filter((job) => !QUIET_JOB_KINDS.has(job.kind))
            .map((job) => job.id),
        );
        const nowEnded = endedJobIds(newest);
        const seenEnded = endedIds.current;
        if (
          [...activeIds.current].some((id) => !nowActive.has(id)) ||
          (seenEnded !== null && [...nowEnded].some((id) => !seenEnded.has(id)))
        )
          notifyDatasetsChanged();
        activeIds.current = nowActive;
        endedIds.current = nowEnded;
        setStale(false);
        setLoaded(true);

        const nowWatched = watchedJobIds(running, profileId);
        const ended =
          watched.current.profileId === profileId
            ? [...watched.current.ids].filter((id) => !nowWatched.has(id))
            : [];
        watched.current = { profileId, ids: nowWatched };
        if (ended.length) {
          const known = new Map(
            [...newest, ...mine].map((job) => [job.id, job]),
          );
          // The four lists are read at slightly different moments: a row
          // that still says running was read before the job ended, so the
          // job itself is asked for (otherwise its notice would be lost).
          const finished = await Promise.all(
            ended.map((id) => {
              const row = known.get(id);
              return row && !isActiveJob(row.status)
                ? row
                : getJob(id).catch(() => null);
            }),
          );
          // A job the server still calls active is looked at again next poll.
          const unsettled = ended.filter((id, index) => {
            const job = finished[index];
            return job !== null && isActiveJob(job.status);
          });
          if (!stopped.aborted && unsettled.length)
            watched.current = {
              profileId,
              ids: new Set([...nowWatched, ...unsettled]),
            };
          const fresh = finished
            .map((job) => (job ? jobNotice(job) : null))
            .filter((notice): notice is JobNotice => notice !== null);
          if (!stopped.aborted && fresh.length)
            setNotices(
              (current) =>
                noticesOnScreen([...fresh, ...current], KEPT_NOTICES).shown,
            );
        }
      } catch {
        if (!stopped.aborted) setStale(true);
      } finally {
        clearTimeout(timeout);
        stopped.removeEventListener("abort", abort);
      }
      return POLL_INTERVAL_MS;
    }
    const stop = startPolling(poll, { hiddenMs: HIDDEN_POLL_MS });
    // Queued work shows at once; the job itself when the answer was one (a
    // segmentation batch answers with the batch). The poll in flight may
    // answer without it: it stops, and a new one starts once the spacing
    // allows.
    const accepted = (event: Event) => {
      const job = (event as CustomEvent<Job | null>).detail;
      stop();
      if (job?.id)
        setActiveJobs((current) => [
          job,
          ...current.filter((item) => item.id !== job.id),
        ]);
      acceptedLook.call();
    };
    window.addEventListener(JOB_ACCEPTED_EVENT, accepted);
    return () => {
      stop();
      window.removeEventListener(JOB_ACCEPTED_EVENT, accepted);
    };
  }, [refresh, profileId, acceptedLook]);
  useEffect(() => acceptedLook.cancel, [acceptedLook]);
  // A folded batch row carries the batch's state: running while any preview is.
  const listed = activeJobs.filter((job) => isActiveJob(job.status));
  // In the panel my own jobs come first; the chip counts all.
  const panelJobs = myJobsFirst(listed, profileId);
  const running = listed.filter((job) => job.status === "running");
  const queued = listed.filter((job) => job.status === "queued");
  const failureText = attention.count
    ? `${attention.count}${attention.more ? "+" : ""}`
    : "";
  const summary = stale
    ? "상태 확인 지연"
    : loaded
      ? `작업 실행 ${running.length} · 대기 ${queued.length}${failureText ? ` · 실패 ${failureText}` : ""}`
      : "작업 확인 중…";
  const state = stale
    ? "stale"
    : listed.length > 0
      ? "active"
      : attention.count > 0
        ? "attention"
        : "idle";
  const lead = !stale && running[0] ? waitEntry(running[0], Date.now()) : null;
  // The lead line as two parts: the job's name gives way when the line does
  // not fit, the percent and the time left stay whole.
  const leadName = running[0] ? jobLabel(running[0]) : "";
  const dismiss = (id: string) => {
    setNotices((current) => current.filter((notice) => notice.job.id !== id));
    // The pressed control leaves with its notice, and the focus with it.
    setNoticeFocus(false);
    // The pointer stays on the notices only if one is now under it.
    requestAnimationFrame(() => {
      const box = noticesBox.current;
      const point = lastPointer.current;
      const under = point ? document.elementFromPoint(point.x, point.y) : null;
      setNoticeHover(Boolean(box && under && box.contains(under)));
    });
  };
  // Looking at the jobs does not touch an unsaved object edit: only the
  // links here, which leave the page, ask about it (`buttons`).
  return (
    <section
      ref={dock}
      className="workbench-job-dock"
      aria-label="전체 작업 진행 상황"
      data-keeps-object-edit="buttons"
    >
      <button
        ref={summaryButton}
        type="button"
        className="workbench-job-dock__summary"
        aria-expanded={expanded}
        aria-controls="team-job-details"
        onClick={() => setExpanded((value) => !value)}
        data-state={state}
        title={
          failureText
            ? `최근 ${ATTENTION_DAYS}일 안에 실패하고 아직 확인하지 않은 내 작업 ${failureText}건이 있습니다. 편집기와 검토 목록에서 결과를 보는 분할 샘플·미리보기는 세지 않습니다.`
            : undefined
        }
      >
        <span className="workbench-job-dock__top">
          <span aria-hidden>
            {state === "stale" ? (
              <LuTriangleAlert />
            ) : state === "attention" ? (
              <LuCircleAlert />
            ) : running.length ? (
              <LuLoaderCircle className="motion-safe:animate-spin" />
            ) : (
              <LuActivity />
            )}
          </span>
          <span aria-live="polite">{summary}</span>
          <LuChevronRight aria-hidden />
        </span>
        {lead && (
          <span className="workbench-job-dock__lead" aria-hidden>
            <span>{leadName}</span>
            <span>
              {lead.label.slice(leadName.length)} · {lead.detail}
            </span>
          </span>
        )}
        {lead?.percent != null && (
          <span className="workbench-job-dock__bar" aria-hidden>
            <i style={{ width: `${lead.percent}%` }} />
          </span>
        )}
      </button>
      {/* In a portal: the rail is a transformed drawer on narrow screens,
          which would carry fixed-position notices off screen with it. */}
      {notices.length > 0 &&
        createPortal(
          <div
            className="job-notices"
            lang="ko"
            role="status"
            aria-live="polite"
            aria-label="내 작업 알림"
            data-keeps-object-edit="buttons"
            ref={noticesBox}
            onPointerEnter={(event) => {
              lastPointer.current = { x: event.clientX, y: event.clientY };
              setNoticeHover(true);
            }}
            onPointerLeave={() => setNoticeHover(false)}
            onFocus={() => setNoticeFocus(true)}
            onBlur={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node))
                setNoticeFocus(false);
            }}
          >
            {onScreen.shown.map(({ job, tone }) => {
              const links =
                tone === "succeeded"
                  ? jobResultLinks(job)
                  : [
                      {
                        label: "작업 기록에서 원인 확인",
                        href: ATTENTION_LINK,
                      },
                    ];
              const note = jobResultNote(job);
              return (
                <article key={job.id} className="job-notice" data-tone={tone}>
                  <header>
                    <strong>
                      {tone === "succeeded" ? (
                        <LuCircleCheck aria-hidden />
                      ) : (
                        <LuCircleX aria-hidden />
                      )}
                      {jobLabel(job)} {tone === "succeeded" ? "완료" : "실패"}
                    </strong>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label="알림 닫기"
                      onClick={() => dismiss(job.id)}
                    >
                      ×
                    </button>
                  </header>
                  {jobDescription(job) && (
                    <p className="break-all">{jobDescription(job)}</p>
                  )}
                  {note && <p>{note}</p>}
                  <nav aria-label="작업 결과">
                    {(links.length
                      ? links
                      : [{ label: "작업 기록 보기", href: "/jobs" }]
                    ).map((link) => (
                      <Link
                        key={link.href}
                        className="underline"
                        href={link.href}
                        onClick={() => dismiss(job.id)}
                      >
                        {link.label}
                      </Link>
                    ))}
                  </nav>
                </article>
              );
            })}
            {onScreen.hidden > 0 && (
              <p className="job-notices__more">
                알림 {onScreen.hidden}건은 여기에 표시하지 않았습니다 ·{" "}
                <Link className="underline" href="/jobs">
                  작업 기록에서 보기
                </Link>
              </p>
            )}
          </div>,
          document.body,
        )}
      {expanded && (
        <div
          ref={details}
          id="team-job-details"
          className="workbench-job-dock__body"
          role="dialog"
          aria-label="팀 작업 진행 상황"
        >
          <header>
            <strong>팀 작업 진행 상황</strong>
            <button
              type="button"
              className="icon-button"
              aria-label="닫기"
              onClick={() => {
                setExpanded(false);
                summaryButton.current?.focus();
              }}
            >
              ×
            </button>
          </header>
          <p>
            팀 전체 작업을 5초마다 갱신합니다(이 탭이 가려져 있는 동안은
            1분마다). 선택한 사용자의 작업만 취소할 수 있습니다. 분할 일괄
            미리보기는 묶음마다 한 줄로 표시합니다.
          </p>
          {failureText && (
            <p role="status">
              최근 {ATTENTION_DAYS}일 동안 확인하지 않은 내 실패 작업{" "}
              {failureText}건 ·{" "}
              <Link className="underline" href={ATTENTION_LINK}>
                작업 기록에서 확인
              </Link>
            </p>
          )}
          <ResourceSchedulerStatus />
          {stale && (
            <p role="alert">
              연결을 다시 시도하고 있습니다. 마지막 확인 상태를 표시합니다.
            </p>
          )}
          {listed.length === 0 && loaded && (
            <p>진행·대기 중인 작업이 없습니다.</p>
          )}
          {panelJobs.map((job) => (
            <JobProgress
              key={job.id}
              job={job}
              stale={stale}
              currentProfileId={currentProfile?.id}
              onJobUpdate={(updated) =>
                setActiveJobs((current) =>
                  current.map((item) =>
                    item.id === updated.id ? updated : item,
                  ),
                )
              }
              onBatchStopped={() => setRefresh((value) => value + 1)}
            />
          ))}
          {recent.length > 0 && (
            <details className="job-recent">
              <summary>
                최근 완료·실패 작업 ({recent.length}) · 내 작업 먼저
              </summary>
              {recent.map((job) => (
                <JobProgress
                  key={job.id}
                  job={job}
                  currentProfileId={currentProfile?.id}
                />
              ))}
            </details>
          )}
        </div>
      )}
    </section>
  );
}
