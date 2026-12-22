"use client";

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  LuActivity,
  LuCheck,
  LuChevronDown,
  LuChevronRight,
  LuClock,
  LuServerOff,
  LuUserRound,
} from "react-icons/lu";
import { useDatasetContext } from "@/components/workbench/dataset-context";
import EmptyState from "@/components/workbench/empty-state";
import JobRow from "@/components/workbench/job-row";
import { ResourceSchedulerStatus } from "@/components/workbench/resource-scheduler-status";
import { useProfile } from "@/components/workbench/profile-context";
import { WorkbenchBand } from "@/components/workbench/workbench-band";
import {
  acknowledgeJobs,
  getJob,
  isActiveJob,
  JOB_LIST_PAGE,
  listJobs,
  type Job,
} from "@/lib/workbench-api";
import {
  countJobs,
  filterJobs,
  groupJobs,
  JOB_GROUP_PAGE,
  jobListState,
  jobsAddress,
  jobsFilterFrom,
  jobsScopeFrom,
  markAcknowledged,
  mergeJobPages,
  newestPageApart,
  type JobScope,
  type JobStatusFilter,
} from "@/lib/job-groups";
import { kindsMatchingLabel } from "@/lib/job-presentation";
import { startPolling } from "@/lib/use-polling";

/** Typing pause before the search goes to the server. */
const SEARCH_DELAY_MS = 300;
/** A search scans every job on the server: refresh its answer rarely. */
const SEARCH_POLL_MS = 30_000;
/** Rows past the newest page refreshed per poll while they still run. */
const OUTSIDE_ACTIVE_REFRESH = 10;
/** A first answer this late is said to be late, with 다시 시도. */
const SLOW_ANSWER_MS = 10_000;

const FILTERS: ReadonlyArray<{ key: JobStatusFilter; label: string }> = [
  { key: "all", label: "전체" },
  { key: "active", label: "진행 중" },
  { key: "attention", label: "확인 필요" },
  { key: "done", label: "완료" },
];

export default function JobsPage() {
  return (
    <Suspense
      fallback={
        <div className="workbench-page">
          <WorkbenchBand />
          작업 기록을 준비하는 중…
        </div>
      }
    >
      <JobsContent />
    </Suspense>
  );
}

function JobsContent() {
  const {
    currentProfile,
    profiles,
    loading: profilesLoading,
    openProfileDialog,
    refreshProfiles,
  } = useProfile();
  const router = useRouter();
  const parameters = useSearchParams();
  // The chip, the search words and the scope live in the address,
  // so a reload and the Back button keep them. "/jobs?filter=attention" (the
  // rail's failure link) opens that chip; "/jobs?q=<job id>" (a job card's
  // link) finds that job among every user's jobs.
  const filter = jobsFilterFrom(parameters);
  const scope = jobsScopeFrom(parameters);
  // The search runs on the server over every job, not only the loaded pages.
  const search = parameters.get("q")?.trim() ?? "";
  // "/jobs?dataset=<id>" (a dataset overview's link) lists only the jobs
  // that read that dataset, every user's; the rail shows it as the
  // working dataset.
  const {
    datasetId: datasetFilter,
    dataset: filteredDataset,
    loading: datasetLoading,
  } = useDatasetContext();
  // What is typed; it reaches the address after a pause.
  const [query, setQuery] = useState(search);
  // The words this page wrote last: an address changed by a link is taken
  // in, the page's own write is not (a key typed meanwhile stays).
  const writtenQuery = useRef(search);
  const [slow, setSlow] = useState(false);
  const [jobs, setJobs] = useState<Job[]>([]);
  // The poll refreshes the newest page; older pages are fetched on demand.
  // Rows the newest page moves past are kept here too, so new jobs never push
  // a loaded row out of the list.
  const [older, setOlder] = useState<Job[]>([]);
  // Every unacknowledged failure (server-side), however old: "확인 필요"
  // never depends on how many pages are loaded.
  const [attention, setAttention] = useState<Job[]>([]);
  const olderRef = useRef<Job[]>([]);
  const listedScope = useRef("");
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [expandedRows, setExpandedRows] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadRequest, setReloadRequest] = useState(0);
  // per group: open/closed and how many rows are shown
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [shown, setShown] = useState<Record<string, number>>({});
  const [confirmingBulk, setConfirmingBulk] = useState(false);
  const [bulkPending, setBulkPending] = useState(false);
  const [bulkMessage, setBulkMessage] = useState<{
    text: string;
    failed: boolean;
  } | null>(null);

  // The address follows the choices; replace, so Back leaves the page.
  const changeAddress = useCallback(
    (change: { filter?: JobStatusFilter; q?: string; scope?: JobScope }) => {
      if (change.q !== undefined) writtenQuery.current = change.q.trim();
      router.replace(jobsAddress(window.location.search, change), {
        scroll: false,
      });
    },
    [router],
  );
  const setFilter = (next: JobStatusFilter) => changeAddress({ filter: next });
  const setScope = (next: JobScope) => changeAddress({ scope: next });

  useEffect(() => {
    if (search === writtenQuery.current) return;
    writtenQuery.current = search;
    setQuery(search);
  }, [search]);

  useEffect(() => {
    olderRef.current = older;
  }, [older]);

  useEffect(() => {
    const next = query.trim();
    if (next === writtenQuery.current) return;
    const timer = window.setTimeout(
      () => changeAddress({ q: next }),
      SEARCH_DELAY_MS,
    );
    return () => window.clearTimeout(timer);
  }, [query, changeAddress]);

  // Not while the tab is hidden; showing it again reads at once.
  useEffect(() => {
    let first = true;
    let latest: Job[] = [];
    // A new search keeps the rows on screen until its answer arrives.
    const scopeKey = `${scope}:${currentProfile?.id ?? ""}:${reloadRequest}:${datasetFilter}`;
    if (listedScope.current !== scopeKey) {
      listedScope.current = scopeKey;
      setLoading(true);
    }
    setOlder([]);
    setHasOlder(false);
    const profileId = scope === "mine" ? currentProfile?.id : undefined;
    // "병합" is a screen label: send the kinds it names along with the text.
    const searchOptions = {
      detail: "summary" as const,
      foldBatches: true,
      query: search,
      queryKinds: kindsMatchingLabel(search),
      datasetId: datasetFilter || undefined,
    };
    return startPolling(async (signal) => {
      if (scope === "mine" && !currentProfile) {
        setJobs([]);
        setAttention([]);
        setLoading(false);
        return null;
      }
      try {
        const [loaded, failures] = await Promise.all([
          listJobs(profileId, signal, searchOptions),
          listJobs(profileId, signal, {
            ...searchOptions,
            needsAttention: true,
          }),
        ]);
        if (signal.aborted) return null;
        const kept = new Set(loaded.map((job) => job.id));
        // More than a page of new jobs since the last answer (a tab hidden
        // for long): the list starts over from the newest page, as on the
        // first answer, so older pages reach the jobs in between.
        const restart = first || newestPageApart(latest, loaded, JOB_LIST_PAGE);
        const passed = restart ? [] : latest.filter((job) => !kept.has(job.id));
        latest = loaded;
        setJobs(loaded);
        setAttention(failures);
        if (restart) {
          setOlder([]);
          setHasOlder(loaded.length === JOB_LIST_PAGE);
        } else if (passed.length)
          setOlder((current) => mergeJobPages(passed, current));
        first = false;
        setError(null);
        // Rows past the newest page get no update from it: refresh the few
        // that were still running when they left it. A folded batch is left
        // as it was: its own job alone cannot stand for the batch.
        const outside = (restart ? [] : olderRef.current)
          .filter(
            (job) =>
              isActiveJob(job.status) &&
              !job.batch_summary &&
              !kept.has(job.id),
          )
          .slice(0, OUTSIDE_ACTIVE_REFRESH);
        if (outside.length) {
          const fresh = new Map(
            (
              await Promise.all(
                outside.map((job) => getJob(job.id).catch(() => null)),
              )
            )
              .filter((job): job is Job => job !== null)
              .map((job) => [job.id, job]),
          );
          if (signal.aborted) return null;
          setOlder((current) =>
            current.map((job) => {
              const update = fresh.get(job.id);
              return update
                ? { ...update, dataset_name: job.dataset_name }
                : job;
            }),
          );
        }
        return search
          ? SEARCH_POLL_MS
          : loaded.some((job) => isActiveJob(job.status))
            ? 3000
            : 10000;
      } catch (requestError) {
        if (signal.aborted) return null;
        setError(
          requestError instanceof Error
            ? requestError.message
            : "작업 기록을 불러오지 못했습니다.",
        );
        return 2000;
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    });
  }, [scope, currentProfile, reloadRequest, search, datasetFilter]);

  // A first answer that is late says so, with 다시 시도: the job
  // list's, or the user list's while "my jobs" waits for it.
  const waiting =
    loading || (scope === "mine" && !currentProfile && profilesLoading);
  useEffect(() => {
    setSlow(false);
    if (!waiting) return;
    const timer = window.setTimeout(() => setSlow(true), SLOW_ANSWER_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, reloadRequest]);

  // The cursor for older pages follows the newest-first history only.
  const history = useMemo(() => mergeJobPages(jobs, older), [jobs, older]);
  const allJobs = useMemo(
    () => mergeJobPages(history, attention),
    [history, attention],
  );

  async function loadOlder() {
    const oldest = history.at(-1);
    if (loadingOlder || !oldest) return;
    setLoadingOlder(true);
    try {
      // A cursor, not an offset: jobs created meanwhile do not shift it.
      const page = await listJobs(
        scope === "mine" ? currentProfile?.id : undefined,
        undefined,
        {
          detail: "summary",
          foldBatches: true,
          query: search,
          queryKinds: kindsMatchingLabel(search),
          datasetId: datasetFilter || undefined,
          before: oldest.id,
        },
      );
      setOlder((current) => mergeJobPages(current, page));
      setHasOlder(page.length === JOB_LIST_PAGE);
    } catch (requestError) {
      setError(
        requestError instanceof Error
          ? requestError.message
          : "이전 작업을 불러오지 못했습니다.",
      );
    } finally {
      setLoadingOlder(false);
    }
  }

  const profileById = useMemo(
    () => new Map(profiles.map((profile) => [profile.id, profile])),
    [profiles],
  );
  const visibleJobs =
    scope === "everyone"
      ? allJobs
      : allJobs.filter((job) => job.profile_id === currentProfile?.id);
  // The server already applied the search; the chips count those matches.
  const counts = countJobs(visibleJobs);
  // No count before the first answer, after a failed one, or for "my jobs"
  // with no user chosen.
  const listState = jobListState({
    scope,
    profilesLoading,
    hasProfile: Boolean(currentProfile),
    loading,
    error,
    listed: visibleJobs.length,
  });
  const counted = listState === "ready";
  const filtered = filterJobs(visibleJobs, filter, "");
  const groups = groupJobs(filtered);
  // A filter or search is a request to see the matches: open every group.
  const narrowed = filter !== "all" || search !== "";
  const more = hasOlder ? "+" : "";
  const moreAttention = attention.length === JOB_LIST_PAGE ? "+" : "";
  // "모두 확인함" covers my own failures among the listed ones.
  const myFailures = filterJobs(visibleJobs, "attention", "").filter(
    (job) => job.profile_id === currentProfile?.id,
  );

  function replaceJob(updated: Job) {
    const replace = (current: Job[]) =>
      current.map((item) => (item.id === updated.id ? updated : item));
    setJobs(replace);
    setOlder(replace);
    setAttention(replace);
  }

  async function acknowledgeAll() {
    if (!currentProfile || bulkPending || myFailures.length === 0) return;
    setBulkPending(true);
    setBulkMessage(null);
    const seen = myFailures;
    try {
      let marked = 0;
      for (let start = 0; start < seen.length; start += JOB_LIST_PAGE) {
        const result = await acknowledgeJobs(
          seen.slice(start, start + JOB_LIST_PAGE).map((job) => job.id),
          currentProfile.id,
        );
        marked += result.acknowledged;
      }
      const at = new Date().toISOString();
      const update = (current: Job[]) => markAcknowledged(current, seen, at);
      setJobs(update);
      setOlder(update);
      setAttention(update);
      setConfirmingBulk(false);
      setBulkMessage({
        text: `실패 ${marked}건을 확인함으로 표시했습니다. 날짜별 기록에 그대로 남습니다.`,
        failed: false,
      });
    } catch (requestError) {
      setBulkMessage({
        text:
          requestError instanceof Error
            ? requestError.message
            : "확인 처리하지 못했습니다. 잠시 후 다시 시도하세요.",
        failed: true,
      });
    } finally {
      setBulkPending(false);
    }
  }

  return (
    <div className="workbench-page">
      <WorkbenchBand
        line={
          listState === "profiles_loading" ? (
            "사용자 목록을 불러오는 중…"
          ) : listState === "no_profile" ? (
            "사용자를 고르면 내 작업이 보입니다"
          ) : listState === "loading" ? (
            "작업 기록을 불러오는 중…"
          ) : listState === "failed" ? (
            "작업 기록에 연결할 수 없습니다"
          ) : (
            <>
              {scope === "mine" ? "내 작업" : "모든 사용자"} {counts.all}
              {more}건 · 진행 {counts.active} · 확인 필요 {counts.attention}
              {moreAttention}
              {hasOlder && " (최근 작업만 불러옴)"}
            </>
          )
        }
        tools={
          <label className="jobs-scope">
            <span className="sr-only">작업 범위</span>
            <select
              value={scope}
              onChange={(event) => setScope(event.target.value as typeof scope)}
            >
              <option value="mine">내 작업</option>
              <option value="everyone">모든 사용자</option>
            </select>
          </label>
        }
      />

      {datasetFilter && (
        <p className="jobs-dataset-filter">
          데이터셋{" "}
          <strong>
            {filteredDataset?.name ??
              (datasetLoading ? "확인 중…" : `ID ${datasetFilter.slice(0, 8)}`)}
          </strong>
          을(를) 입력으로 쓴 작업만 보는 중 ·{" "}
          <Link href="/jobs">모든 작업 보기</Link>
        </p>
      )}

      {/* One sheet: the toolbar stays while the list below it loads, fails
          or comes back empty, so the search keeps its text and focus. */}
      <div className="jobs-sheet">
        <div className="jobs-filters">
          <div
            role="group"
            aria-label="상태 필터"
            className="jobs-filters__chips"
          >
            {FILTERS.map((item) => (
              <button
                key={item.key}
                type="button"
                className="jobs-filter"
                aria-pressed={filter === item.key}
                data-tone={item.key === "attention" ? "attention" : undefined}
                onClick={() => setFilter(item.key)}
              >
                {item.label}{" "}
                {counted ? (
                  <span>
                    {counts[item.key]}
                    {item.key === "attention"
                      ? moreAttention
                      : item.key === "active"
                        ? ""
                        : more}
                  </span>
                ) : (
                  listState !== "failed" &&
                  listState !== "no_profile" && (
                    <span aria-label="불러오는 중">…</span>
                  )
                )}
              </button>
            ))}
          </div>
          <input
            type="search"
            className="workbench-input jobs-search"
            placeholder="데이터셋·작업 종류·에피소드·작업 ID 검색 (전체 기록)"
            aria-label="작업 검색"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <ResourceSchedulerStatus compact />
        </div>

        {filter === "attention" && (myFailures.length > 0 || bulkMessage) && (
          <div className="jobs-bulk" aria-live="polite">
            {myFailures.length > 0 && !confirmingBulk && (
              <button
                type="button"
                className="workbench-button"
                onClick={() => {
                  setConfirmingBulk(true);
                  setBulkMessage(null);
                }}
              >
                <LuCheck aria-hidden />
                모두 확인함 ({myFailures.length}건)
              </button>
            )}
            {myFailures.length > 0 && confirmingBulk && (
              <div className="jobs-bulk__confirm" role="group">
                <span>
                  내 실패 작업 {myFailures.length}건을 확인함으로 표시할까요?
                  작업 기록과 결과는 그대로 남고 &apos;확인 필요&apos;에서만
                  빠집니다.
                </span>
                <button
                  type="button"
                  className="workbench-button"
                  disabled={bulkPending}
                  onClick={() => void acknowledgeAll()}
                >
                  {bulkPending ? "처리 중…" : "확인함으로 표시"}
                </button>
                <button
                  type="button"
                  className="workbench-button"
                  disabled={bulkPending}
                  onClick={() => setConfirmingBulk(false)}
                >
                  취소
                </button>
              </div>
            )}
            {bulkMessage && (
              <p role={bulkMessage.failed ? "alert" : "status"}>
                {bulkMessage.text}
              </p>
            )}
          </div>
        )}

        {listState === "no_profile" ? (
          <EmptyState
            icon={<LuUserRound />}
            title="사용자를 고르면 내 작업이 보입니다"
            description="작업 기록은 고른 사용자의 작업을 보여 줍니다. 사용자를 고르거나 모든 사용자의 작업을 보세요."
            action={
              <div className="flex flex-wrap justify-center gap-2">
                <button
                  type="button"
                  className="workbench-button"
                  onClick={openProfileDialog}
                >
                  사용자 선택
                </button>
                <button
                  type="button"
                  className="workbench-button"
                  onClick={() => setScope("everyone")}
                >
                  모든 사용자 작업 보기
                </button>
              </div>
            }
          />
        ) : (listState === "loading" || listState === "profiles_loading") &&
          slow ? (
          <EmptyState
            icon={<LuClock />}
            title="응답이 늦습니다"
            description={`${listState === "profiles_loading" ? "사용자 목록" : "작업 기록"}을 ${SLOW_ANSWER_MS / 1000}초 넘게 받지 못했습니다. 조금 더 기다리거나 다시 시도하세요.`}
            action={
              <button
                type="button"
                className="workbench-button"
                onClick={() => {
                  if (listState === "profiles_loading") void refreshProfiles();
                  setReloadRequest((value) => value + 1);
                }}
              >
                다시 시도
              </button>
            }
          />
        ) : listState === "loading" || listState === "profiles_loading" ? (
          <div className="library-skeleton" role="status">
            <span className="sr-only">
              {listState === "profiles_loading"
                ? "사용자 목록을 불러오는 중…"
                : "작업 기록을 불러오는 중…"}
            </span>
            {[0, 1, 2].map((item) => (
              <div key={item} />
            ))}
          </div>
        ) : listState === "failed" ? (
          <EmptyState
            icon={<LuServerOff />}
            title="작업 기록에 연결할 수 없습니다"
            description={error ?? ""}
            action={
              <button
                type="button"
                className="workbench-button"
                onClick={() => setReloadRequest((value) => value + 1)}
              >
                다시 시도
              </button>
            }
          />
        ) : visibleJobs.length === 0 && !narrowed && !datasetFilter ? (
          <EmptyState
            icon={<LuActivity />}
            title="아직 작업 기록이 없습니다"
            description="라이브러리를 새로 확인하거나 데이터셋 작업을 시작하면 여기에 표시됩니다."
          />
        ) : visibleJobs.length === 0 && !narrowed && !hasOlder ? (
          // A dataset's link, no filter set by the person.
          <EmptyState
            icon={<LuActivity />}
            title={
              scope === "mine"
                ? "이 데이터셋으로 실행한 내 작업이 없습니다"
                : "이 데이터셋으로 실행한 작업이 없습니다"
            }
            description="이 데이터셋을 입력으로 쓴 작업이 생기면 여기에 표시됩니다."
            action={
              <div className="flex flex-wrap justify-center gap-2">
                {scope === "mine" && (
                  <button
                    type="button"
                    className="workbench-button"
                    onClick={() => setScope("everyone")}
                  >
                    모든 사용자 작업 보기
                  </button>
                )}
                <Link className="workbench-button" href="/jobs">
                  모든 데이터셋의 작업 보기
                </Link>
              </div>
            }
          />
        ) : groups.length === 0 ? (
          <EmptyState
            icon={<LuActivity />}
            title="조건에 맞는 작업이 없습니다"
            description={
              hasOlder && filter !== "attention"
                ? narrowed
                  ? `불러온 최근 ${history.length}건 안에는 없습니다. 이전 작업을 더 불러오거나 상태 필터·검색어를 바꿔 보세요.`
                  : `불러온 최근 ${history.length}건 안에는 없습니다. 이전 작업을 더 불러오세요.`
                : "상태 필터나 검색어를 바꿔 보세요."
            }
            action={
              <div className="flex flex-wrap justify-center gap-2">
                {narrowed && (
                  <button
                    type="button"
                    className="workbench-button"
                    onClick={() => {
                      setQuery("");
                      changeAddress({ filter: "all", q: "" });
                    }}
                  >
                    필터 지우기
                  </button>
                )}
                {hasOlder && filter !== "attention" && (
                  <button
                    type="button"
                    className="workbench-button"
                    disabled={loadingOlder}
                    onClick={() => void loadOlder()}
                  >
                    {loadingOlder
                      ? "불러오는 중…"
                      : `이전 작업 ${JOB_LIST_PAGE}건 더 불러오기`}
                  </button>
                )}
                {datasetFilter && (
                  <Link className="workbench-button" href="/jobs">
                    모든 데이터셋의 작업 보기
                  </Link>
                )}
              </div>
            }
          />
        ) : (
          <section className="job-list" aria-label="작업 목록">
            {error && (
              <p role="alert">
                상태 갱신이 지연되고 있습니다. 마지막 확인 상태를 유지하며 다시
                연결합니다.
              </p>
            )}
            {filter === "attention" && moreAttention && (
              <p>
                확인하지 않은 실패가 {JOB_LIST_PAGE}건을 넘습니다. 확인함으로
                표시하면 나머지가 이어서 표시됩니다.
              </p>
            )}
            {groups.map((group) => {
              const open =
                openGroups[group.key] ?? (narrowed || !group.collapsed);
              const limit = shown[group.key] ?? JOB_GROUP_PAGE;
              const rows = group.jobs.slice(0, limit);
              const remaining = group.jobs.length - rows.length;
              return (
                <div
                  key={group.key}
                  className="job-group"
                  data-tone={group.tone}
                >
                  <button
                    type="button"
                    className="job-group__header"
                    aria-expanded={open}
                    onClick={() =>
                      setOpenGroups((current) => ({
                        ...current,
                        [group.key]: !open,
                      }))
                    }
                  >
                    {open ? (
                      <LuChevronDown aria-hidden />
                    ) : (
                      <LuChevronRight aria-hidden />
                    )}
                    <span>{group.label}</span>
                    <small>{group.jobs.length}건</small>
                  </button>
                  {open && (
                    <>
                      {rows.map((job) => (
                        <JobRow
                          key={job.id}
                          job={job}
                          profile={profileById.get(job.profile_id)}
                          currentProfileId={currentProfile?.id}
                          onJobUpdate={replaceJob}
                          stale={Boolean(error)}
                          expanded={expandedRows.has(job.id)}
                          onExpandedChange={(expanded) =>
                            setExpandedRows((current) => {
                              const next = new Set(current);
                              if (expanded) next.add(job.id);
                              else next.delete(job.id);
                              return next;
                            })
                          }
                        />
                      ))}
                      {remaining > 0 && (
                        <button
                          type="button"
                          className="job-group__more"
                          onClick={() =>
                            setShown((current) => ({
                              ...current,
                              [group.key]: limit + JOB_GROUP_PAGE,
                            }))
                          }
                        >
                          {Math.min(remaining, JOB_GROUP_PAGE)}건 더 보기 (남은{" "}
                          {remaining}건)
                        </button>
                      )}
                    </>
                  )}
                </div>
              );
            })}
            {hasOlder && filter !== "attention" && (
              <button
                type="button"
                className="job-group__more"
                disabled={loadingOlder}
                onClick={() => void loadOlder()}
              >
                {loadingOlder
                  ? "불러오는 중…"
                  : `이전 작업 ${JOB_LIST_PAGE}건 더 불러오기 (지금 ${history.length}건)`}
              </button>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
