"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  LuCheck,
  LuClock,
  LuFolderSearch,
  LuRotateCw,
  LuSearch,
  LuServerOff,
} from "react-icons/lu";
import { DatasetBulkTrashBar } from "@/components/workbench/dataset-bulk-trash-bar";
import DatasetRow from "@/components/workbench/dataset-row";
import { DatasetTrashPanel } from "@/components/workbench/dataset-trash-panel";
import EmptyState from "@/components/workbench/empty-state";
import HuggingFaceLibrary from "@/components/workbench/hf-library";
import { useProfile } from "@/components/workbench/profile-context";
import { WorkbenchBand } from "@/components/workbench/workbench-band";
import { bulkTrashSelectable } from "@/lib/dataset-bulk-trash";
import { usePolling } from "@/lib/use-polling";
import {
  datasetPathHint,
  duplicateNames,
  MISSING_LABEL,
  READINESS_LABELS,
  scanEstimate,
  scanProgressText,
  scanResultText,
} from "@/lib/library-presentation";
import {
  readLibraryLocation,
  withLibraryLocation,
  type AreaFilter,
  type LibraryLocation,
  type ReadinessFilter,
} from "@/lib/library-location";
import {
  countDatasets,
  getJob,
  isActiveJob,
  listDatasetTrash,
  listDatasets,
  listDatasetsUpTo,
  notifyDatasetsChanged,
  onDatasetsChanged,
  publicJobError,
  refreshLibrary,
  type DatasetCounts,
  type DatasetFilters,
  type DatasetSummary,
  type DatasetSort,
  type DatasetTrashEntry,
} from "@/lib/workbench-api";

const PAGE_SIZE = 25;
const FIRST_LOAD = 100;
/** A library scan is checked this often while it runs. */
const SCAN_POLL_MS = 1500;
/** A list not answered within this long says so. */
const SLOW_ANSWER_MS = 10_000;

function libraryFilters(
  search: string,
  area: AreaFilter,
  readiness: ReadinessFilter,
): DatasetFilters {
  return {
    query: search,
    storageArea: area === "all" ? undefined : area,
    readiness:
      readiness === "all" || readiness === "missing" ? undefined : readiness,
    missingOnly: readiness === "missing",
  };
}

/** Writes the library place into the address without a navigation. */
function showLibraryLocation(location: LibraryLocation) {
  const next = withLibraryLocation(
    `${window.location.pathname}${window.location.search}`,
    location,
  );
  if (next !== `${window.location.pathname}${window.location.search}`)
    window.history.replaceState(null, "", next);
}

export default function LibraryPage() {
  const searchParams = useSearchParams();
  // The tab lives in the address: back from a dataset returns to it.
  const source = readLibraryLocation(searchParams).source;
  const setSource = (next: "nas" | "hf") =>
    showLibraryLocation({
      ...readLibraryLocation(window.location.search),
      source: next,
    });
  const tabs = (
    <nav className="library-source-tabs" aria-label="라이브러리 위치">
      <button
        type="button"
        className={source === "nas" ? "is-active" : ""}
        aria-pressed={source === "nas"}
        onClick={() => setSource("nas")}
      >
        {source === "nas" && <LuCheck aria-hidden />}
        NAS
      </button>
      <button
        type="button"
        className={source === "hf" ? "is-active" : ""}
        aria-pressed={source === "hf"}
        onClick={() => setSource("hf")}
      >
        {source === "hf" && <LuCheck aria-hidden />}
        Hugging Face
      </button>
    </nav>
  );
  return (
    <div className="workbench-page">
      {source === "nas" ? (
        <NasLibrary tabs={tabs} />
      ) : (
        <>
          <WorkbenchBand
            line="Hugging Face의 rainbowrobotics 데이터셋을 NAS로 가져옵니다."
            tools={tabs}
          />
          <HuggingFaceLibrary />
        </>
      )}
    </div>
  );
}

function NasLibrary({ tabs }: { tabs: React.ReactNode }) {
  const searchParams = useSearchParams();
  const requestedOutput = searchParams.get("output") ?? "";
  // Search, filters and page come from the address and go back into it.
  const [initial] = useState(() => readLibraryLocation(searchParams));
  const { currentProfile, openProfileDialog } = useProfile();
  const [datasets, setDatasets] = useState<DatasetSummary[]>([]);
  // Totals for the whole filtered list (not only the loaded rows); null
  // while unknown, then the heading falls back to the loaded rows.
  const [counts, setCounts] = useState<DatasetCounts | null>(null);
  const [trashEntries, setTrashEntries] = useState<DatasetTrashEntry[]>([]);
  const [loading, setLoading] = useState(true);
  // The first list is still not answered after SLOW_ANSWER_MS.
  const [slow, setSlow] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [trashError, setTrashError] = useState<string | null>(null);
  const [query, setQuery] = useState(initial.query);
  const [search, setSearch] = useState(initial.query.trim());
  const [sort, setSort] = useState<DatasetSort>("newest");
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [area, setArea] = useState<AreaFilter>(initial.area);
  const [readiness, setReadiness] = useState<ReadinessFilter>(
    initial.readiness,
  );
  const [refreshJobId, setRefreshJobId] = useState<string | null>(null);
  const [refreshMessage, setRefreshMessage] = useState("");
  // The running scan's estimated share (null: unknown, an indeterminate bar).
  const [refreshEstimate, setRefreshEstimate] =
    useState<ReturnType<typeof scanEstimate>>(null);
  const [submittingRefresh, setSubmittingRefresh] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [page, setPage] = useState(initial.page);
  const refreshSubmissionInFlight = useRef(false);
  const refreshIntentKey = useRef<string | null>(null);
  const loadGeneration = useRef(0);
  const loadController = useRef<AbortController | null>(null);
  const moreInFlight = useRef(false);
  // Rows loaded for the current sort and filters: a reload keeps them all.
  const loaded = useRef<{ key: string; count: number }>({ key: "", count: 0 });
  const listTop = useRef<HTMLElement | null>(null);
  // A load that read the trash was cut short: the next load reads it too.
  const trashOwed = useRef(false);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("datasetui.library.sort.v1");
      if (["newest", "oldest", "name_asc", "name_desc"].includes(saved ?? ""))
        setSort(saved as DatasetSort);
    } catch {
      /* Storage can be disabled by browser policy. */
    }
  }, []);

  useEffect(() => {
    const next = query.trim();
    if (next === search) return;
    const timer = window.setTimeout(() => {
      setSearch(next);
      setPage(0);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [query, search]);

  /**
   * Read the rows and the totals again, and the trash unless `trash` is false
   * (a dataset made, renamed or put away elsewhere leaves the trash as it is).
   */
  const load = useCallback(
    async ({ trash = true }: { trash?: boolean } = {}) => {
      const generation = ++loadGeneration.current;
      loadController.current?.abort();
      const controller = new AbortController();
      loadController.current = controller;
      const withTrash = trash || trashOwed.current;
      trashOwed.current = withTrash;
      setError(null);
      if (withTrash) setTrashError(null);
      const profileId = currentProfile?.id;
      const filters = libraryFilters(search, area, readiness);
      const key = JSON.stringify([sort, filters]);
      // A reload after a rename or 새로 확인 keeps every row loaded so far; a
      // new search, sort or filter starts again from the first rows. The
      // first load reaches the page the address names.
      const wanted =
        loaded.current.key === key
          ? Math.max(FIRST_LOAD, loaded.current.count)
          : loaded.current.key === ""
            ? Math.max(FIRST_LOAD, (initial.page + 1) * PAGE_SIZE)
            : FIRST_LOAD;
      const [datasetResult, countResult, trashResult] =
        await Promise.allSettled([
          listDatasetsUpTo(wanted, {
            ...filters,
            sort,
            signal: controller.signal,
          }),
          countDatasets({ ...filters, signal: controller.signal }),
          !withTrash
            ? Promise.resolve(null)
            : profileId
              ? listDatasetTrash(profileId)
              : Promise.resolve([]),
        ]);
      if (controller.signal.aborted || generation !== loadGeneration.current)
        return;
      const total =
        countResult.status === "fulfilled" ? countResult.value.total : null;
      setCounts(countResult.status === "fulfilled" ? countResult.value : null);
      if (datasetResult.status === "fulfilled") {
        const rows = datasetResult.value;
        loaded.current = { key, count: rows.length };
        setDatasets(rows);
        setHasMore(
          total === null ? rows.length >= wanted : rows.length < total,
        );
      } else {
        const requestError = datasetResult.reason as unknown;
        setError(
          requestError instanceof Error
            ? requestError.message
            : "라이브러리를 불러오지 못했습니다.",
        );
      }
      if (withTrash) {
        trashOwed.current = false;
        if (trashResult.status === "fulfilled") {
          setTrashEntries(trashResult.value ?? []);
        } else {
          setTrashEntries([]);
          setTrashError(
            "휴지통을 불러오지 못했습니다. 잠시 후 다시 확인하세요.",
          );
        }
      }
      setLoading(false);
    },
    [currentProfile?.id, sort, search, area, readiness, initial.page],
  );

  useEffect(() => {
    void load();
    return () => loadController.current?.abort();
  }, [load]);

  useEffect(() => {
    if (!loading) {
      setSlow(false);
      return;
    }
    setSlow(false);
    const timer = window.setTimeout(() => setSlow(true), SLOW_ANSWER_MS);
    return () => window.clearTimeout(timer);
  }, [loading, attempt]);

  /**
   * Another page of the list: its first row comes into view when the list's
   * head has been scrolled away.
   */
  function showPage(next: number) {
    setPage(next);
    const head = listTop.current;
    if (head && head.getBoundingClientRect().top < 0)
      head.scrollIntoView({ block: "start" });
  }

  // A dataset made, renamed, put away or restored anywhere in the workbench
  // (a job that ended, this page's own actions): the rows and totals are read
  // again, not the trash.
  useEffect(() => onDatasetsChanged(() => void load({ trash: false })), [load]);

  // While a purge runs, only the trash is read again: trashed
  // datasets are not in the list, so the list and its totals stay as they are.
  const profileId = currentProfile?.id;
  const reloadTrash = useCallback(async () => {
    if (!profileId) return;
    try {
      setTrashEntries(await listDatasetTrash(profileId));
      setTrashError(null);
    } catch {
      setTrashError("휴지통을 불러오지 못했습니다. 잠시 후 다시 확인하세요.");
    }
  }, [profileId]);

  // The address follows what is shown: after the page has read it,
  // the screen is the source and a link to the same address changes nothing.
  // A new search, sort or filter goes back to the first page where it is
  // changed, so no in-between place is written.
  const address = searchParams.toString();
  useEffect(() => {
    showLibraryLocation({
      source: readLibraryLocation(window.location.search).source,
      query: search,
      area,
      readiness,
      page,
    });
  }, [search, area, readiness, page, address]);

  useEffect(() => {
    setSelectedIds((current) => {
      const next = new Set(
        datasets
          .filter((dataset) => current.has(dataset.id))
          .filter(bulkTrashSelectable)
          .map((dataset) => dataset.id),
      );
      return next.size === current.size ? current : next;
    });
  }, [datasets]);

  const selectedDatasets = datasets
    .filter(bulkTrashSelectable)
    .filter((dataset) => selectedIds.has(dataset.id));
  // The list can shrink (trash, reload); never show a page past its end.
  const shownPage = Math.min(
    page,
    Math.max(0, Math.ceil(datasets.length / PAGE_SIZE) - 1),
  );
  const pageDatasets = datasets.slice(
    shownPage * PAGE_SIZE,
    (shownPage + 1) * PAGE_SIZE,
  );
  // "Select all" covers the rows on screen, not pages the user cannot see.
  const selectableOnPage = pageDatasets.filter(bulkTrashSelectable);
  const allSelected =
    selectableOnPage.length > 0 &&
    selectableOnPage.every((dataset) => selectedIds.has(dataset.id));
  // Some but not all rows of this page are ticked: the head box shows a dash.
  const someSelected =
    !allSelected &&
    selectableOnPage.some((dataset) => selectedIds.has(dataset.id));

  function toggleSelected(datasetId: string, selected: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (selected) next.add(datasetId);
      else next.delete(datasetId);
      return next;
    });
  }

  function toggleAll(selected: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const dataset of selectableOnPage) {
        if (selected) next.add(dataset.id);
        else next.delete(dataset.id);
      }
      return next;
    });
  }

  function removeTrashed(entries: DatasetTrashEntry[]) {
    const trashedIds = new Set(entries.map((entry) => entry.dataset.id));
    setDatasets((current) =>
      current.filter((item) => !trashedIds.has(item.id)),
    );
    loaded.current = {
      ...loaded.current,
      count: Math.max(0, loaded.current.count - trashedIds.size),
    };
    setTrashEntries((current) => [
      ...entries,
      ...current.filter((item) => !trashedIds.has(item.dataset.id)),
    ]);
    // The rows and the heading totals are read again (the listener above).
    notifyDatasetsChanged();
  }

  async function loadMore() {
    if (moreInFlight.current || !hasMore) return;
    moreInFlight.current = true;
    setLoadingMore(true);
    const generation = loadGeneration.current;
    const offset = datasets.length;
    try {
      const items = await listDatasets({
        ...libraryFilters(search, area, readiness),
        sort,
        limit: 100,
        offset,
      });
      if (generation !== loadGeneration.current) return;
      setDatasets((current) => {
        const merged = [
          ...new Map(
            [...current, ...items].map((item) => [item.id, item]),
          ).values(),
        ];
        loaded.current = { ...loaded.current, count: merged.length };
        return merged;
      });
      setHasMore(
        counts ? offset + items.length < counts.total : items.length === 100,
      );
    } catch (requestError) {
      if (generation === loadGeneration.current)
        setError(
          requestError instanceof Error
            ? requestError.message
            : "목록을 더 불러오지 못했습니다.",
        );
    } finally {
      moreInFlight.current = false;
      setLoadingMore(false);
    }
  }

  function changeSort(value: string) {
    setSort(value as DatasetSort);
    setPage(0);
    try {
      localStorage.setItem("datasetui.library.sort.v1", value);
    } catch {
      /* Optional preference. */
    }
  }

  // The scan is followed while the tab is shown; showing it again checks at
  // once.
  usePolling(
    async (signal) => {
      if (!refreshJobId) return null;
      try {
        const job = await getJob(refreshJobId);
        if (signal.aborted) return null;
        if (isActiveJob(job.status)) {
          // What the scan reports (datasets found so far), its estimated
          // share against the last scan and its time.
          setRefreshMessage(scanProgressText(job));
          setRefreshEstimate(scanEstimate(job));
          return SCAN_POLL_MS;
        }
        setRefreshJobId(null);
        setRefreshEstimate(null);
        if (job.status === "succeeded") {
          setRefreshMessage(scanResultText(job.result));
          await load();
        } else {
          setRefreshMessage(
            publicJobError(job.error_code, job.error_message, job.status),
          );
        }
      } catch (requestError) {
        if (signal.aborted) return null;
        setRefreshJobId(null);
        setRefreshEstimate(null);
        setRefreshMessage(
          requestError instanceof Error
            ? requestError.message
            : "작업 상태를 확인하지 못했습니다.",
        );
      }
      return null;
    },
    refreshJobId ?? "",
    Boolean(refreshJobId),
  );

  async function handleRefresh() {
    if (refreshSubmissionInFlight.current) return;
    if (!currentProfile) {
      openProfileDialog();
      return;
    }
    refreshSubmissionInFlight.current = true;
    setSubmittingRefresh(true);
    setRefreshMessage("공유 저장소를 확인하고 있습니다…");
    setError(null);
    refreshIntentKey.current ??= `library-refresh-${crypto.randomUUID()}`;
    try {
      const job = await refreshLibrary(
        currentProfile.id,
        refreshIntentKey.current,
      );
      refreshIntentKey.current = null;
      setRefreshJobId(job.id);
    } catch (requestError) {
      setRefreshMessage("");
      setError(
        requestError instanceof Error
          ? requestError.message
          : "새로 확인하지 못했습니다.",
      );
    } finally {
      refreshSubmissionInFlight.current = false;
      setSubmittingRefresh(false);
    }
  }

  // Without the server's totals, count the loaded rows ("+": more exist).
  const shownCounts = counts ?? {
    total: datasets.length,
    ready: datasets.filter(
      (dataset) => dataset.available && dataset.readiness === "ready",
    ).length,
    raw: datasets.filter((dataset) => dataset.storage_area === "raw").length,
    derived: datasets.filter((dataset) => dataset.storage_area === "derived")
      .length,
    missing: datasets.filter((dataset) => !dataset.available).length,
  };
  const partial = !counts && hasMore ? "+" : "";
  const sameNames = duplicateNames(datasets);
  // Unread, the trash has no count.
  const trashCount = trashError
    ? "확인 안 됨"
    : trashEntries.length.toLocaleString("ko-KR");

  return (
    <>
      <WorkbenchBand
        line={
          // Before the first answer there is nothing to count.
          loading ? (
            slow ? (
              "목록 응답이 늦습니다 · 삭제는 휴지통을 거칩니다"
            ) : (
              "라이브러리를 불러오는 중… · 삭제는 휴지통을 거칩니다"
            )
          ) : (
            <>
              {counts ? "" : "불러온 "}
              {shownCounts.total.toLocaleString("ko-KR")}개{partial} · 열람 가능{" "}
              {shownCounts.ready.toLocaleString("ko-KR")}
              {partial} · 원본 {shownCounts.raw.toLocaleString("ko-KR")}
              {partial} · 작업본 {shownCounts.derived.toLocaleString("ko-KR")}
              {partial} · 휴지통 {trashCount} · 삭제는 휴지통을 거칩니다
            </>
          )
        }
        wait={refreshJobId ? { jobId: refreshJobId } : null}
        tools={
          <>
            {tabs}
            <button
              type="button"
              className="workbench-button"
              onClick={handleRefresh}
              disabled={submittingRefresh}
            >
              <LuRotateCw
                className={
                  refreshJobId || submittingRefresh ? "animate-spin" : ""
                }
                aria-hidden
              />
              {submittingRefresh ? "접수 중…" : "새로 확인"}
            </button>
          </>
        }
      />

      {/* One sheet: the toolbar (filters, trash, scan), notes, list, pager. */}
      <section className="library-sheet">
        <div className="library-bar">
          <section className="library-toolbar" aria-label="데이터셋 필터">
            <label className="library-search">
              <LuSearch aria-hidden />
              <span className="sr-only">데이터셋 검색</span>
              <input
                value={query}
                maxLength={160}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="이름, 경로, 로봇으로 검색"
              />
            </label>
            <FilterGroup
              label="정렬"
              value={sort}
              onChange={changeSort}
              options={[
                ["newest", "최근 등록순"],
                ["oldest", "오래된 등록순"],
                ["name_asc", "이름 오름차순"],
                ["name_desc", "이름 내림차순"],
              ]}
            />
            <FilterGroup
              label="위치"
              value={area}
              onChange={(value) => {
                setArea(value as AreaFilter);
                setPage(0);
              }}
              options={[
                ["all", "전체"],
                ["raw", "원본"],
                ["derived", "작업본"],
              ]}
            />
            <FilterGroup
              label="상태"
              value={readiness}
              onChange={(value) => {
                setReadiness(value as ReadinessFilter);
                setPage(0);
              }}
              options={[
                ["all", "모든 상태"],
                ["ready", READINESS_LABELS.ready],
                ["incomplete", READINESS_LABELS.incomplete],
                ["unsupported", READINESS_LABELS.unsupported],
                ["invalid", READINESS_LABELS.invalid],
                ["missing", MISSING_LABEL],
              ]}
            />
          </section>
          <DatasetTrashPanel
            entries={trashEntries}
            currentProfileId={currentProfile?.id}
            error={trashError}
            loading={loading}
            onRefresh={load}
            onPoll={reloadTrash}
            onRestored={(_restored, trashId) => {
              setTrashEntries((current) =>
                current.filter((entry) => entry.dataset.id !== trashId),
              );
              // The rows come back through the listener above.
              notifyDatasetsChanged();
            }}
          />
          {refreshJobId && <ScanProgressBar estimate={refreshEstimate} />}
        </div>
        <p className="workbench-live-message" aria-live="polite">
          {refreshMessage}
        </p>
        {readiness === "missing" && (
          <p className="workbench-live-message">
            마지막 새로 확인에서 폴더를 찾지 못한 데이터셋입니다. 읽기 전용이며,
            펼치면 이 데이터셋에 남은 작업과 같은 내용으로 보이는 데이터셋을
            확인할 수 있습니다.
          </p>
        )}
        {requestedOutput && (
          <p className="workbench-live-message">
            이전 작업의 출력 경로를 찾고 있습니다. 이 기록에는 고정된 데이터셋
            ID가 없으므로 이름과 리비전을 확인하세요.
          </p>
        )}

        {/* Outside the loading/error switch so a failed reload after a
            partly failed bulk move keeps the bar and its result dialog; the
            CSS pins it as the list's first row. */}
        <DatasetBulkTrashBar
          selected={selectedDatasets}
          currentProfileId={currentProfile?.id}
          onRequireProfile={openProfileDialog}
          onClear={() => setSelectedIds(new Set())}
          onTrashed={removeTrashed}
          onRefresh={load}
        />
        {loading && slow ? (
          <EmptyState
            icon={<LuClock />}
            title="응답이 늦습니다"
            description={`데이터셋 목록을 ${SLOW_ANSWER_MS / 1000}초 넘게 받지 못했습니다. 조금 더 기다리거나 다시 시도하세요. 60초가 지나면 요청을 멈추고 이유를 보입니다.`}
            action={
              <button
                type="button"
                className="workbench-button"
                onClick={() => {
                  setAttempt((value) => value + 1);
                  void load();
                }}
              >
                다시 시도
              </button>
            }
          />
        ) : loading ? (
          <div className="library-skeleton" aria-label="라이브러리 불러오는 중">
            {[0, 1, 2].map((item) => (
              <div key={item} />
            ))}
          </div>
        ) : error ? (
          <EmptyState
            icon={<LuServerOff />}
            title="라이브러리에 연결할 수 없습니다"
            description={error}
            action={
              <button
                type="button"
                className="workbench-button"
                onClick={() => void load()}
              >
                다시 시도
              </button>
            }
          />
        ) : datasets.length === 0 ? (
          <EmptyState
            icon={<LuFolderSearch />}
            title={
              search || area !== "all" || readiness !== "all"
                ? "검색 결과가 없습니다"
                : "아직 데이터셋이 없습니다"
            }
            description={
              search || area !== "all" || readiness !== "all"
                ? "검색어나 필터를 바꿔보세요. 저장소를 다시 스캔할 필요는 없습니다."
                : "라이브러리를 새로 확인하면 공유 저장소의 데이터셋을 찾아옵니다."
            }
            action={
              search || area !== "all" || readiness !== "all" ? (
                <button
                  type="button"
                  className="workbench-button"
                  onClick={() => {
                    setQuery("");
                    setSearch("");
                    setArea("all");
                    setReadiness("all");
                    setPage(0);
                  }}
                >
                  검색·필터 초기화
                </button>
              ) : (
                <button
                  type="button"
                  className="workbench-button workbench-button--primary"
                  onClick={handleRefresh}
                  disabled={submittingRefresh}
                >
                  <LuRotateCw aria-hidden /> 새로 확인
                </button>
              )
            }
          />
        ) : (
          <section
            ref={listTop}
            className="dataset-list dataset-list--selectable"
            aria-label="데이터셋 목록"
          >
            <div className="dataset-list__head">
              <label className="dataset-row__pick">
                <input
                  type="checkbox"
                  className="dataset-row__select"
                  ref={(input) => {
                    if (input) input.indeterminate = someSelected;
                  }}
                  checked={allSelected}
                  disabled={!selectableOnPage.length}
                  onChange={(event) => toggleAll(event.target.checked)}
                  aria-label="이 페이지의 데이터셋 전체 선택"
                />
              </label>
              <span>데이터셋</span>
              <span>위치</span>
              <span>버전</span>
              <span className="dataset-list__col--num">에피소드</span>
              <span className="dataset-list__col--num">프레임</span>
              <span className="dataset-list__col--num dataset-list__col--size">
                용량
              </span>
              <span className="dataset-list__col--registered">등록일</span>
              <span>상태</span>
              <span className="sr-only">열기</span>
              <span />
            </div>
            {pageDatasets.map((dataset) => (
              <DatasetRow
                key={dataset.id}
                dataset={dataset}
                currentProfileId={currentProfile?.id}
                onRequireProfile={openProfileDialog}
                onRenamed={notifyDatasetsChanged}
                onDeleted={(entry) => removeTrashed([entry])}
                onRefresh={load}
                selected={selectedIds.has(dataset.id)}
                onSelectedChange={(selected) =>
                  toggleSelected(dataset.id, selected)
                }
                pathHint={
                  sameNames.has(dataset.name)
                    ? datasetPathHint(dataset)
                    : undefined
                }
              />
            ))}
            <footer className="dataset-list__footer">
              <span>
                {shownPage * PAGE_SIZE + 1}–
                {Math.min((shownPage + 1) * PAGE_SIZE, datasets.length)} /{" "}
                {counts
                  ? `${datasets.length.toLocaleString("ko-KR")}개 불러옴 · 전체 ${counts.total.toLocaleString("ko-KR")}개`
                  : `${datasets.length}${hasMore ? "+" : ""}`}
              </span>
              <div>
                <button
                  type="button"
                  className="workbench-button"
                  disabled={shownPage === 0}
                  onClick={() => showPage(shownPage - 1)}
                  aria-label="이전 페이지"
                >
                  ‹
                </button>
                <button
                  type="button"
                  className="workbench-button"
                  disabled={(shownPage + 1) * PAGE_SIZE >= datasets.length}
                  onClick={() => showPage(shownPage + 1)}
                  aria-label="다음 페이지"
                >
                  ›
                </button>
                {hasMore && !error && (
                  <button
                    type="button"
                    className="workbench-button"
                    disabled={loadingMore}
                    onClick={() => void loadMore()}
                  >
                    {loadingMore ? "불러오는 중…" : "100개 더 불러오기"}
                  </button>
                )}
              </div>
            </footer>
          </section>
        )}
      </section>
    </>
  );
}

/**
 * 새로 확인's bar: the share estimated from the last scan's dataset count,
 * or a moving bar while there is none (queued, a first scan).
 */
function ScanProgressBar({
  estimate,
}: {
  estimate: ReturnType<typeof scanEstimate>;
}) {
  return (
    <div
      className="validation-progress library-scan-progress"
      data-active="true"
      data-determinate={estimate !== null}
    >
      <div
        className="validation-progress__track"
        role="progressbar"
        aria-label="새로 확인 진행률(추정)"
        aria-valuemin={estimate ? 0 : undefined}
        aria-valuemax={estimate ? 100 : undefined}
        aria-valuenow={estimate?.percent}
      >
        <span
          style={
            estimate
              ? { width: `${estimate.percent}%`, minWidth: 0 }
              : undefined
          }
        />
      </div>
      {estimate && (
        <small>
          진행률과 남은 시간은 지난 새로 확인에서 찾은 데이터셋 수로 추정한
          값입니다.
        </small>
      )}
    </div>
  );
}

function FilterGroup({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: [string, string][];
}) {
  return (
    <label className="library-select">
      <span>{label}</span>
      <select
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        {options.map(([optionValue, optionLabel]) => (
          <option key={optionValue} value={optionValue}>
            {optionLabel}
          </option>
        ))}
      </select>
    </label>
  );
}
