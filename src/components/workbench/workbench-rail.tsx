"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useContext, useEffect, useMemo, useState } from "react";
import {
  LuDatabase,
  LuExternalLink,
  LuHistory,
  LuMenu,
  LuMerge,
  LuSearch,
  LuUserRound,
  LuUsers,
  LuX,
} from "react-icons/lu";
import { datasetOverviewPath } from "@/lib/dataset-navigation";
import {
  datasetChoiceLabel,
  filterDatasetChoices,
  readRecentDatasets,
  rememberRecentDataset,
} from "@/lib/dataset-choices";
import { duplicateNames } from "@/lib/library-presentation";
import {
  datasetMetaLine,
  isDatasetScopedPath,
  railNavigation,
  type RailNavKey,
} from "@/lib/workbench-navigation";
import { ThemeSelector } from "@/components/theme-selector";
import { useProfile } from "./profile-context";
import { useDatasetContext } from "./dataset-context";
import { useReadyDatasets } from "./dataset-picker";
import { WorkbenchJobProgress } from "./workbench-job-progress";
import { SystemBadge } from "./system-status";
import { UnknownAddressContext } from "./workbench-band";

/** The shared pages' icons in the rail. */
const SHARED_ICONS: Partial<Record<RailNavKey, typeof LuDatabase>> = {
  library: LuDatabase,
  merge: LuMerge,
  jobs: LuHistory,
  profiles: LuUsers,
};

/**
 * The one navigation surface of the workbench: the working dataset and its
 * five steps on top, shared pages below, status and account at the bottom.
 * Below 900 px it is a drawer behind the top bar's menu button.
 */
export function WorkbenchRail() {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  // The rail is a drawer only at the narrow breakpoint (same 900 px as the CSS).
  const [narrow, setNarrow] = useState(false);
  const { dataset, datasetId } = useDatasetContext();

  // route or dataset change = destination reached; close the drawer
  useEffect(() => setOpen(false), [pathname, datasetId]);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 900px)");
    const sync = () => {
      setNarrow(query.matches);
      // Widening past the breakpoint leaves no drawer to be open.
      if (!query.matches) setOpen(false);
    };
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      // The job dialog inside the drawer takes Escape first.
      if (event.key !== "Escape" || document.getElementById("team-job-details"))
        return;
      setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <>
      <header className="workbench-topbar">
        {/* The drawer's own buttons only show and hide it: they never ask
            about an unsaved object edit (data-keeps-object-edit). */}
        <button
          type="button"
          className="icon-button"
          aria-label={open ? "메뉴 닫기" : "메뉴 열기"}
          aria-expanded={open}
          aria-controls="workbench-rail"
          onClick={() => setOpen((value) => !value)}
          data-keeps-object-edit
        >
          {open ? <LuX aria-hidden /> : <LuMenu aria-hidden />}
        </button>
        <Brand />
        {dataset && (
          <Link
            href={datasetOverviewPath(datasetId)}
            className="workbench-topbar__dataset"
          >
            {dataset.name}
          </Link>
        )}
      </header>
      {open && narrow && (
        <button
          type="button"
          className="workbench-rail__backdrop"
          aria-label="메뉴 닫기"
          onClick={() => setOpen(false)}
          data-keeps-object-edit
        />
      )}
      <nav
        id="workbench-rail"
        className="workbench-rail"
        aria-label="주 탐색"
        data-open={open ? "true" : "false"}
        // A closed drawer is off screen: keep it out of the tab order too.
        inert={narrow && !open}
        onClick={(event) => {
          // Following a link is a destination even when the route is the same.
          if ((event.target as HTMLElement).closest("a")) setOpen(false);
        }}
      >
        {/* The frost is the rail's ::before; only this wrapper scrolls. */}
        <div className="workbench-rail__scroll">
          <div className="workbench-rail__brand">
            <Brand />
            <button
              type="button"
              className="icon-button"
              aria-label="메뉴 닫기"
              onClick={() => setOpen(false)}
              data-keeps-object-edit
            >
              <LuX aria-hidden />
            </button>
          </div>
          <DatasetBlock />
          <RailFooter />
        </div>
      </nav>
    </>
  );
}

function Brand() {
  return (
    <Link href="/library" className="workbench-brand" aria-label="DatasetUI 홈">
      <svg className="workbench-brand__mark" viewBox="0 0 24 24" aria-hidden>
        <rect width="24" height="24" rx="7" fill="var(--mark)" />
        <path
          d="M6.5 10.5h7M6.5 14h11M6.5 17.5h11"
          stroke="var(--mark-ink)"
          strokeWidth="1.75"
          strokeLinecap="round"
          fill="none"
        />
        <circle cx="16.75" cy="7.25" r="2.25" fill="var(--brand-red)" />
      </svg>
      <strong>DatasetUI</strong>
    </Link>
  );
}

function DatasetBlock() {
  // An unknown address (/jobs/abc) is no rail item and no dataset step.
  const unknownAddress = useContext(UnknownAddressContext);
  const routePath = usePathname();
  const pathname = unknownAddress ? "" : routePath;
  const router = useRouter();
  const { datasetId, dataset, loading, error, selectDataset, refreshDataset } =
    useDatasetContext();
  const list = useReadyDatasets();
  const nav = railNavigation(pathname, datasetId);
  const known = list.datasets.some((item) => item.id === datasetId);
  const [filter, setFilter] = useState("");
  const [recent, setRecent] = useState<string[]>([]);
  const duplicated = useMemo(
    () => duplicateNames(list.datasets),
    [list.datasets],
  );
  // Matches of the filter; the current dataset stays listed so the
  // selector keeps showing it.
  const matches = filterDatasetChoices(list.datasets, filter);
  const current = list.datasets.find((item) => item.id === datasetId);
  const shown =
    current && !matches.includes(current) ? [current, ...matches] : matches;
  const recentChoices = recent
    .map((id) => shown.find((item) => item.id === id))
    .filter((item): item is (typeof shown)[number] => Boolean(item));

  useEffect(() => setRecent(readRecentDatasets()), []);
  // The dataset a page works on becomes the newest recent one (this browser).
  const workingId = dataset?.id;
  useEffect(() => {
    if (workingId) setRecent(rememberRecentDataset(workingId));
  }, [workingId]);

  function choose(id: string) {
    if (!id) {
      router.push("/library");
      return;
    }
    // On a dataset page the page stays and only the dataset changes; from a
    // shared page, choosing a dataset opens its overview.
    if (isDatasetScopedPath(pathname)) selectDataset(id);
    else router.push(datasetOverviewPath(id));
  }

  return (
    <>
      <section className="workbench-rail__dataset" aria-label="현재 데이터셋">
        <label>
          <span className="workbench-rail__label">현재 데이터셋</span>
          <select
            value={datasetId}
            disabled={list.loading}
            onChange={(event) => {
              setFilter("");
              choose(event.target.value);
            }}
          >
            <option value="">
              {list.loading
                ? "목록 불러오는 중…"
                : filter && matches.length === 0
                  ? "찾는 이름이 없습니다"
                  : "데이터셋을 선택하세요"}
            </option>
            {datasetId && !known && (
              <option value={datasetId} disabled>
                {dataset?.name ?? datasetId} · 확인 필요
              </option>
            )}
            {recentChoices.length > 0 && (
              <optgroup label="최근 사용">
                {recentChoices.map((item) => (
                  <option key={`recent-${item.id}`} value={item.id}>
                    {datasetChoiceLabel(item, duplicated)}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup
              label={filter ? `찾은 데이터셋 ${matches.length}개` : "전체"}
            >
              {shown.map((item) => (
                <option key={item.id} value={item.id}>
                  {datasetChoiceLabel(item, duplicated)}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        {list.datasets.length > 1 && (
          <span className="workbench-rail__search">
            <LuSearch aria-hidden />
            <input
              type="search"
              className="workbench-rail__filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              onKeyDown={(event) => {
                // Enter on a single match opens it without the list.
                const others = matches.filter((item) => item.id !== datasetId);
                if (event.key !== "Enter" || others.length !== 1) return;
                event.preventDefault();
                setFilter("");
                choose(others[0].id);
              }}
              placeholder="이름·경로로 목록 좁히기"
              title="찾은 데이터셋이 하나면 Enter로 엽니다"
              aria-label="데이터셋 목록 좁히기"
              autoComplete="off"
              spellCheck={false}
            />
          </span>
        )}
        {datasetId && dataset && (
          <small
            className="workbench-rail__meta"
            title={`메타데이터 지문(meta/info.json) ${dataset.fingerprint}`}
          >
            {datasetMetaLine(dataset)}
            {!dataset.available && " · 파일 없음"}
          </small>
        )}
        {datasetId && !dataset && loading && (
          <small className="workbench-rail__meta">불러오는 중…</small>
        )}
        {error && (
          <small className="workbench-rail__meta" role="alert">
            {error}{" "}
            <button type="button" onClick={refreshDataset}>
              다시 확인
            </button>
          </small>
        )}
        {list.error && (
          <small className="workbench-rail__meta" role="alert">
            {list.error}{" "}
            <button type="button" onClick={list.retry}>
              다시 불러오기
            </button>
          </small>
        )}
      </section>

      <ul className="workbench-rail__group" aria-label="데이터셋 작업">
        {nav.dataset.map((item) =>
          item.href ? (
            <li key={item.key}>
              <Link
                href={item.href}
                className={item.active ? "is-active" : undefined}
                aria-current={item.active ? "page" : undefined}
              >
                <span className="workbench-gate" aria-hidden>
                  {item.step}
                </span>
                {item.label}
              </Link>
            </li>
          ) : (
            <li key={item.key}>
              <span aria-disabled="true" title="먼저 데이터셋을 선택하세요">
                <span className="workbench-gate" aria-hidden>
                  {item.step}
                </span>
                {item.label}
              </span>
            </li>
          ),
        )}
      </ul>

      <span className="workbench-rail__label">공용</span>
      <ul className="workbench-rail__group" aria-label="공용 페이지">
        {nav.global.map((item) => {
          const Icon = SHARED_ICONS[item.key];
          return (
            <li key={item.key}>
              <Link
                href={item.href ?? "/"}
                className={item.active ? "is-active" : undefined}
                aria-current={item.active ? "page" : undefined}
              >
                <span className="workbench-rail__slot" aria-hidden>
                  {Icon && <Icon />}
                </span>
                {item.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </>
  );
}

function RailFooter() {
  const { currentProfile, loading, openProfileDialog } = useProfile();
  return (
    <footer className="workbench-rail__footer">
      <WorkbenchJobProgress />
      <div className="workbench-rail__server">
        <div className="workbench-rail__status">
          <SystemBadge />
          <Link href="/viewer" className="workbench-rail__viewer">
            HF 데이터셋 보기
            <LuExternalLink aria-hidden />
          </Link>
        </div>
      </div>
      <div className="workbench-rail__account">
        <button
          type="button"
          className="profile-trigger"
          onClick={openProfileDialog}
          disabled={loading}
          title={currentProfile?.name}
        >
          <LuUserRound aria-hidden />
          <span>
            {loading ? "확인 중…" : (currentProfile?.name ?? "사용자 선택")}
          </span>
        </button>
        <ThemeSelector />
      </div>
    </footer>
  );
}
