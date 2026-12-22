"use client";

import "./episode-viewer.css";
import {
  useState,
  useEffect,
  useRef,
  useMemo,
  useCallback,
  lazy,
  Suspense,
} from "react";
import Link from "next/link";
import { LuX } from "react-icons/lu";
import { usePathname, useSearchParams } from "next/navigation";
import { postParentMessageWithParams } from "@/utils/postParentMessage";
import { SimpleVideosPlayer } from "@/components/simple-videos-player";
import PlaybackBar from "@/components/playback-bar";
import {
  TimeProvider,
  useTime,
  useTimeActions,
  validFrameTimeline,
} from "@/context/time-context";
import { isFlagShortcut } from "@/lib/viewer-shortcuts";
import { adjacentEpisode, episodeFromPathname } from "@/lib/viewer-episodes";
import { leavingShownEpisode } from "@/lib/video-release";
import { useBeforeUnloadWarning } from "@/lib/use-before-unload-warning";
import { unsavedDraftEpisodes } from "@/utils/annotationDraftLifecycle";
import { ViewerPreferencesProvider } from "@/context/viewer-preferences-context";
import { alignEpisodeCharts } from "./analysis-data";
import {
  FlaggedEpisodesProvider,
  useFlaggedEpisodes,
} from "@/context/flagged-episodes-context";
import {
  AnnotationsProvider,
  useAnnotations,
} from "@/context/annotations-context";
import { AnnotationsPanel } from "@/components/annotations-panel";
import { AnnotationsTimeline } from "@/components/annotations-timeline";
import Sidebar from "@/components/side-nav";
import StatsPanel from "@/components/stats-panel";
import OverviewPanel from "@/components/overview-panel";
import { loadErrorMessage } from "@/components/analysis-load-error";
import Loading from "@/components/loading-component";
import { ViewerError } from "@/components/viewer-error";
import { DoctorFrame } from "@/components/doctor-frame";
import HfAuthButton from "@/components/hf-auth-button";
import { ThemeSelector } from "@/components/theme-selector";
import { hasURDFSupport } from "@/lib/so101-robot";
import {
  computeColumnMinMax,
  getEpisodeDataSafe,
  type ChartRow,
  loadAllEpisodeLengthsV3,
  loadAllEpisodeFrameInfo,
  loadCrossEpisodeActionVariance,
  type EpisodeData,
  type ColumnMinMax,
  type EpisodeLengthStats,
  type EpisodeFramesData,
  type CrossEpisodeVarianceData,
} from "./fetch-data";
import { getDatasetVersionAndInfo } from "@/utils/versionUtils";
import type { DatasetMetadata } from "@/utils/parquetUtils";
import { registeredDatasetId } from "@/utils/versionUtils";
import {
  PROFILE_STORAGE_KEY,
  storedProfileId,
  viewerProfileNotice,
} from "@/lib/profile-selection";
import {
  datasetOverviewPath,
  datasetWorkflowHref,
} from "@/lib/dataset-navigation";

const URDFViewer = lazy(() => import("@/components/urdf-viewer"));
const ActionInsightsPanel = lazy(
  () => import("@/components/action-insights-panel"),
);
const FilteringPanel = lazy(() => import("@/components/filtering-panel"));
// Recharts is ~150KB gz and not above-the-fold (videos render first on the
// Episodes tab). Lazy-load it so the initial chunk can ship faster and
// videos start downloading in parallel with the chart bundle.
const DataRecharts = lazy(() => import("@/components/data-recharts"));
const Robot3DPanel = lazy(() => import("@/components/robot-3d/robot-3d-panel"));
// 「3D 보기」 is off until the user turns it on; the choice is kept per browser.
const ROBOT_3D_STORAGE_KEY = "datasetui.viewer.robot3d";
// With 3D on, its 「2D 영상」 switch: off hides the video row (default).
const ROBOT_3D_VIDEOS_STORAGE_KEY = "datasetui.viewer.robot3d.videos";

/** An on/off choice kept per browser ("1" = on); off when storage is blocked.
 *  Read on the first render (the viewer mounts client-side only), so the
 *  page does not show the other layout for a frame. */
function useStoredSwitch(key: string): [boolean, () => void] {
  const [on, setOn] = useState(() => {
    try {
      return window.localStorage.getItem(key) === "1";
    } catch {
      return false;
    }
  });
  const toggle = useCallback(
    () =>
      setOn((was) => {
        try {
          window.localStorage.setItem(key, was ? "0" : "1");
        } catch {
          // storage blocked: only this page remembers
        }
        return !was;
      }),
    [key],
  );
  return [on, toggle];
}

/** Per registered dataset: whether its 3D view drew every camera when an
 *  episode of it was last open on this page. */
const drawsAllVideosByDataset = new Map<string, boolean>();

/** The window is wide enough for the videos to stand beside the 3D view. */
const BESIDE_3D_QUERY = "(min-width: 1280px)";
function useWindowMatches(query: string): boolean {
  const [matches, setMatches] = useState(
    () => typeof window !== "undefined" && window.matchMedia(query).matches,
  );
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [query]);
  return matches;
}

/** Skip global playback / navigation shortcuts while typing in a field. */
function isKeyboardFocusInsideTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.closest('[contenteditable="true"]')) {
    return true;
  }
  const tag = target.tagName;
  return (
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    tag === "INPUT" ||
    tag === "BUTTON" ||
    (tag === "A" && target.hasAttribute("href"))
  );
}

type ActiveTab =
  | "episodes"
  | "annotations"
  | "statistics"
  | "frames"
  | "insights"
  | "filtering"
  | "doctor"
  | "urdf";

// Subscribes to `currentTime` so its parent doesn't have to. Keeping this
// in a leaf component means the throttled time ticks (~12.5/s during
// playback) only re-render this no-op sub-tree, not the entire 700-line
// EpisodeViewerInner.
function UrlTimeSync({ episodeId }: { episodeId: number }) {
  const { currentTime, isPlaying } = useTime();
  const searchParams = useSearchParams();
  const lastUrlSecondRef = useRef<number>(-1);

  // Only update the URL ?t= param when the integer second changes, and
  // only while paused — replacing state every frame during playback would
  // spam the browser's history.
  useEffect(() => {
    if (isPlaying) return;
    // The address already names the next episode while it loads: this
    // episode's time must not become the next one's start.
    if (episodeFromPathname(window.location.pathname) !== episodeId) return;
    const currentSec = Math.floor(currentTime);
    if (currentTime > 0 && lastUrlSecondRef.current !== currentSec) {
      lastUrlSecondRef.current = currentSec;
      const newParams = new URLSearchParams(searchParams.toString());
      newParams.set("t", currentSec.toString());
      window.history.replaceState(
        {},
        "",
        `${window.location.pathname}?${newParams.toString()}`,
      );
      postParentMessageWithParams((params: URLSearchParams) => {
        params.set("path", window.location.pathname + window.location.search);
      });
    }
  }, [isPlaying, currentTime, searchParams, episodeId]);

  return null;
}

// Hoisted to module scope. Defined inside EpisodeViewerInner it would be a new
// component type on every parent render — and the parent re-renders ~12.5×/s
// during playback because it consumes `currentTime` from useTime. React would
// unmount and remount every tab on every tick.
function TabButton({
  active,
  onClick,
  label,
  title,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  title?: string;
}) {
  return (
    // The underline tab of episode-viewer.css.
    <button onClick={onClick} title={title} aria-pressed={active}>
      {label}
    </button>
  );
}

/**
 * Moves between episodes of the shown dataset without leaving this page:
 * the address changes through history.pushState, which Next.js keeps on the
 * same page, so the dataset-level state above the episode stays.
 */
function navigateToEpisode(episodeId: number) {
  window.history.pushState(null, "", `./episode_${episodeId}`);
}

export default function EpisodeViewer({
  org,
  dataset,
  episodeId: routeEpisodeId,
}: {
  org: string;
  dataset: string;
  episodeId: number;
}) {
  // ↑/↓ and the episode list change only the address (navigateToEpisode);
  // the requested episode is read from it. A dataset change discards all.
  const episodeId = episodeFromPathname(usePathname()) ?? routeEpisodeId;
  return (
    <EpisodeLoader
      key={JSON.stringify([org, dataset])}
      org={org}
      dataset={dataset}
      episodeId={episodeId}
    />
  );
}

type AnalysisKind = "stats" | "frames" | "insights";

/**
 * Dataset-wide analyses for the statistics, frames, insights and filtering
 * tabs, kept for the dataset while the viewer moves between episodes; each
 * loads once, when its tab first opens. A failed load keeps its reason in
 * `errors` and loads again on the next request (the tab or "다시 시도").
 */
function useDatasetAnalyses(org: string, dataset: string) {
  const [episodeLengthStats, setEpisodeLengthStats] =
    useState<EpisodeLengthStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [episodeFramesData, setEpisodeFramesData] =
    useState<EpisodeFramesData | null>(null);
  const [framesLoading, setFramesLoading] = useState(false);
  const [crossEpData, setCrossEpData] =
    useState<CrossEpisodeVarianceData | null>(null);
  const [insightsLoading, setInsightsLoading] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<AnalysisKind, string>>>(
    {},
  );
  const startedRef = useRef(new Set<AnalysisKind>());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(
    (kind: AnalysisKind) => {
      if (startedRef.current.has(kind)) return;
      startedRef.current.add(kind);
      setErrors((current) => {
        if (!(kind in current)) return current;
        const next = { ...current };
        delete next[kind];
        return next;
      });
      const fail = (error: unknown) => {
        startedRef.current.delete(kind);
        if (mountedRef.current)
          setErrors((current) => ({
            ...current,
            [kind]: loadErrorMessage(error),
          }));
      };
      const repoId = `${org}/${dataset}`;
      const datasetInfo = getDatasetVersionAndInfo(repoId);
      if (kind === "stats") {
        setStatsLoading(true);
        datasetInfo
          .then(({ version, info }) => {
            if (version !== "v3.0") return null;
            return loadAllEpisodeLengthsV3(repoId, version, info.fps);
          })
          .then((result) => {
            if (mountedRef.current) setEpisodeLengthStats(result);
          })
          .catch(fail)
          .finally(() => {
            if (mountedRef.current) setStatsLoading(false);
          });
      } else if (kind === "frames") {
        setFramesLoading(true);
        datasetInfo
          .then(({ version, info }) =>
            loadAllEpisodeFrameInfo(
              repoId,
              version,
              info as unknown as DatasetMetadata,
            ),
          )
          .then((result) => {
            if (mountedRef.current) setEpisodeFramesData(result);
          })
          .catch(fail)
          .finally(() => {
            if (mountedRef.current) setFramesLoading(false);
          });
      } else {
        setInsightsLoading(true);
        datasetInfo
          .then(({ version, info }) =>
            loadCrossEpisodeActionVariance(
              repoId,
              version,
              info as unknown as DatasetMetadata,
              info.fps,
            ),
          )
          .then((result) => {
            if (mountedRef.current) setCrossEpData(result);
          })
          .catch((err) => {
            console.error("[cross-ep] Failed:", err);
            fail(err);
          })
          .finally(() => {
            if (mountedRef.current) setInsightsLoading(false);
          });
      }
    },
    [org, dataset],
  );

  return {
    episodeLengthStats,
    statsLoading,
    episodeFramesData,
    framesLoading,
    crossEpData,
    insightsLoading,
    errors,
    load,
  };
}

type DatasetAnalyses = ReturnType<typeof useDatasetAnalyses>;

function EpisodeLoader({
  org,
  dataset,
  episodeId,
}: {
  org: string;
  dataset: string;
  episodeId: number;
}) {
  const [data, setData] = useState<EpisodeData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);
  const shownEpisodeRef = useRef<number | null>(null);
  shownEpisodeRef.current = data?.episodeId ?? null;
  const analyses = useDatasetAnalyses(org, dataset);
  const repoId = `${org}/${dataset}`;
  const { profileId, profileNotice } = useViewerProfile();

  useEffect(() => {
    if (Number.isNaN(episodeId)) {
      setError("에피소드 번호가 올바르지 않습니다.");
      setData(null);
      return;
    }
    const requestId = ++requestIdRef.current;
    setError(null);
    // Back on the shown episode before the next one loaded: keep it.
    if (shownEpisodeRef.current === episodeId) return;
    // The shown episode stays on screen until the next one has loaded.
    getEpisodeDataSafe(org, dataset, episodeId)
      .then(({ data: loaded, error: loadError }) => {
        if (requestIdRef.current !== requestId) return;
        if (loadError) {
          setError(loadError);
          setData(null);
          return;
        }
        setData(loaded ?? null);
      })
      .catch((err) => {
        if (requestIdRef.current !== requestId) return;
        const message = err instanceof Error ? err.message : String(err);
        setError(message || "알 수 없는 오류");
        setData(null);
      });
    return () => {
      requestIdRef.current = requestId + 1;
    };
  }, [org, dataset, episodeId]);

  // The address changes without a page load: the tab title follows the
  // shown episode. A library dataset has its name here, not its id.
  const shownEpisode = data?.episodeId;
  const shownName = data?.datasetInfo.displayName ?? `${org}/${dataset}`;
  useEffect(() => {
    if (shownEpisode === undefined) return;
    document.title = `${shownName} | episode episode_${shownEpisode}`;
  }, [shownName, shownEpisode]);

  if (error) {
    return <ViewerError title="데이터셋을 열 수 없습니다" message={error} />;
  }

  if (!data) {
    return (
      <div className="relative h-screen bg-[var(--bg)]">
        <Loading />
      </div>
    );
  }

  // Flags, hidden series and cameras and the dataset analyses belong to the
  // dataset; everything below the episode key is rebuilt per episode.
  return (
    <FlaggedEpisodesProvider
      datasetId={registeredDatasetId(repoId) ?? undefined}
      profileId={profileId}
      storageScope={repoId}
      totalEpisodes={data.datasetInfo.total_episodes}
    >
      <ViewerPreferencesProvider>
        <TimeProvider
          key={data.episodeId}
          duration={data.duration}
          frameTimestamps={data.frameTimestamps}
        >
          <AnnotationsProvider>
            <EpisodeBootstrap data={data} profileId={profileId} />
            <EpisodeViewerInner
              data={data}
              org={org}
              dataset={dataset}
              requestedEpisodeId={episodeId}
              analyses={analyses}
              profileNotice={profileNotice}
            />
          </AnnotationsProvider>
        </TimeProvider>
      </ViewerPreferencesProvider>
    </FlaggedEpisodesProvider>
  );
}

/**
 * The user this viewer saves Flags and language annotations as: the one
 * stored when it opened the dataset. The viewer has no user switch, so like a
 * workbench tab working as someone it keeps that user when another tab
 * switches, and says so until the page is reloaded.
 */
function useViewerProfile() {
  const [profileId] = useState(storedProfileId);
  const [profileNotice, setProfileNotice] = useState<string | null>(null);
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== PROFILE_STORAGE_KEY && event.key !== null) return;
      setProfileNotice(viewerProfileNotice(profileId, storedProfileId()));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [profileId]);
  return { profileId, profileNotice };
}

/**
 * Episodes with an edited, unsaved annotation draft in this tab (drafts live
 * in the tab's sessionStorage and go when it closes): reported for the episode
 * list, and closing or reloading the tab asks first while there are any.
 */
function UnsavedDraftWatch({
  onChange,
}: {
  onChange: (episodes: number[]) => void;
}) {
  const { ident, episodeId, dirty, saving } = useAnnotations();
  const [stored, setStored] = useState<number[]>([]);
  useEffect(() => {
    // After this commit's effects, so the provider has written the draft.
    let active = true;
    queueMicrotask(() => {
      if (!active) return;
      try {
        setStored(unsavedDraftEpisodes(sessionStorage, ident));
      } catch {
        setStored([]);
      }
    });
    return () => {
      active = false;
    };
  }, [ident, episodeId, dirty, saving]);
  const episodes = useMemo(() => {
    const unsaved = new Set(stored);
    // Edits not yet written (the draft key resolves after loading) count too.
    if (dirty && episodeId !== null) unsaved.add(episodeId);
    return [...unsaved].sort((a, b) => a - b);
  }, [stored, dirty, episodeId]);
  useBeforeUnloadWarning(episodes.length > 0 || saving);
  const reported = useRef("");
  useEffect(() => {
    const listed = episodes.join(",");
    if (listed === reported.current) return;
    reported.current = listed;
    onChange(episodes);
  }, [episodes, onChange]);
  return null;
}

/** Wires the loaded episode into the AnnotationsProvider. */
function EpisodeBootstrap({
  data,
  profileId,
}: {
  data: EpisodeData;
  profileId: string | null;
}) {
  const { setEpisode } = useAnnotations();
  useEffect(() => {
    const datasetId = registeredDatasetId(data.datasetInfo.repoId);
    setEpisode(
      data.episodeId,
      {
        repoId: data.datasetInfo.repoId,
        revision: "main",
        datasetId,
        profileId: datasetId ? profileId : null,
      },
      data.languageAtoms,
      data.frameTimestamps,
      data.task,
    );
  }, [
    data.episodeId,
    data.datasetInfo.repoId,
    data.languageAtoms,
    data.frameTimestamps,
    data.task,
    profileId,
    setEpisode,
  ]);
  return null;
}

function EpisodeViewerInner({
  data,
  org,
  dataset,
  requestedEpisodeId,
  analyses,
  profileNotice,
}: {
  data: EpisodeData;
  org?: string;
  dataset?: string;
  /** The episode in the address; differs from data while it loads. */
  requestedEpisodeId: number;
  analyses: DatasetAnalyses;
  /** Another tab switched the user this view keeps saving as. */
  profileNotice: string | null;
}) {
  const { datasetInfo, episodeId, videosInfo, episodes, task } = data;
  // Optional groups (progress parquet) are appended when they arrive so the
  // base charts never wait for them. This subtree is rebuilt per episode, so
  // the state starts empty for every episode.
  const [lateChartGroups, setLateChartGroups] = useState<ChartRow[][]>([]);
  useEffect(() => {
    let active = true;
    setLateChartGroups([]);
    void data.lateChartGroups?.then((groups) => {
      if (active && groups.length > 0) setLateChartGroups(groups);
    });
    return () => {
      active = false;
    };
  }, [data]);
  const chartDataGroups = useMemo(
    () =>
      lateChartGroups.length > 0
        ? [...data.chartDataGroups, ...lateChartGroups]
        : data.chartDataGroups,
    [data.chartDataGroups, lateChartGroups],
  );
  const registeredId = registeredDatasetId(datasetInfo.repoId);
  const isRegisteredDataset = registeredId !== null;
  // Library datasets only (the view reads the dataset's calibration); robots
  // with the URDF tab keep that tab.
  const can3D = isRegisteredDataset && !hasURDFSupport(datasetInfo.robot_type);
  const [show3D, toggle3D] = useStoredSwitch(ROBOT_3D_STORAGE_KEY);
  // With 3D on, the video row is hidden unless this is on: the 3D view shows
  // the same videos on its camera views.
  const [show3DVideos, toggle3DVideos] = useStoredSwitch(
    ROBOT_3D_VIDEOS_STORAGE_KEY,
  );
  // Whether the 3D view draws every camera of the episode (null: not known
  // yet). When it does not, the video row stays. Each episode starts from
  // what the dataset's last episode told (drawsAllVideosByDataset): the
  // videos do not stand beside the 3D view first and jump above it then.
  const [videosIn3D, setVideosIn3DState] = useState<boolean | null>(() =>
    registeredId ? (drawsAllVideosByDataset.get(registeredId) ?? null) : null,
  );
  const setVideosIn3D = useCallback(
    (value: boolean | null) => {
      if (registeredId && value !== null)
        drawsAllVideosByDataset.set(registeredId, value);
      setVideosIn3DState(
        value ??
          (registeredId
            ? (drawsAllVideosByDataset.get(registeredId) ?? null)
            : null),
      );
    },
    [registeredId],
  );
  const [videoElements, setVideoElements] = useState<
    Record<string, HTMLVideoElement | null>
  >({});
  const {
    has: hasFlag,
    toggle: toggleFlag,
    flagged: flaggedEpisodes,
  } = useFlaggedEpisodes();
  // Episodes with unsaved annotation drafts in this tab, for the list.
  const [draftEpisodes, setDraftEpisodes] = useState<number[]>([]);
  const draftEpisodeSet = useMemo(
    () => new Set(draftEpisodes),
    [draftEpisodes],
  );
  const analysisCharts = useMemo(
    () =>
      alignEpisodeCharts(
        data.flatChartData,
        chartDataGroups,
        validFrameTimeline(data.frameTimestamps ?? [], data.duration),
        datasetInfo.codebase_version.startsWith("v3."),
      ),
    [
      data.flatChartData,
      chartDataGroups,
      data.frameTimestamps,
      data.duration,
      datasetInfo.codebase_version,
    ],
  );

  const [videosReady, setVideosReady] = useState(!videosInfo.length);
  const [chartsReady, setChartsReady] = useState(false);

  const loadStartRef = useRef(performance.now());

  const searchParams = useSearchParams();
  const initialTimeParam = useRef(searchParams.get("t"));

  // Tab state & lazy stats — read sessionStorage in the initializer so the
  // correct tab renders on the very first frame (no post-mount flash).
  // Safe because EpisodeViewerInner only mounts client-side (behind a loading gate).
  const [activeTab, setActiveTab] = useState<ActiveTab>(() => {
    if (typeof window !== "undefined") {
      const stored = sessionStorage.getItem("activeTab");
      if (
        stored &&
        [
          "episodes",
          "annotations",
          "statistics",
          "frames",
          "insights",
          "filtering",
          "urdf",
        ].includes(stored)
      ) {
        return stored as ActiveTab;
      }
    }
    return "episodes";
  });
  // Only the charts gate the loading screen: the videos report readiness for
  // autoplay but a slow stream must not hide the already loaded data.
  const isLoading = activeTab === "episodes" && !chartsReady;
  const videoRowShown =
    (activeTab === "episodes" || activeTab === "annotations") &&
    !(
      activeTab === "episodes" &&
      can3D &&
      show3D &&
      !show3DVideos &&
      videosIn3D !== false
    );
  // The 「2D 영상」 switch in a wide window: the videos stand to the left of
  // the 3D view, not above it (both are seen without scrolling).
  const wideWindow = useWindowMatches(BESIDE_3D_QUERY);
  const videosBeside3D =
    wideWindow &&
    activeTab === "episodes" &&
    can3D &&
    show3D &&
    show3DVideos &&
    videosIn3D !== false &&
    videosInfo.length > 0;

  useEffect(() => {
    if (!isLoading) {
      console.log(
        `[perf] Loading complete in ${(performance.now() - loadStartRef.current).toFixed(0)}ms (videos: ${videosReady ? "✓" : "…"}, charts: ${chartsReady ? "✓" : "…"})`,
      );
    }
  }, [isLoading, videosReady, chartsReady]);
  const [, setColumnMinMax] = useState<ColumnMinMax[] | null>(null);
  const {
    episodeLengthStats,
    statsLoading,
    episodeFramesData,
    framesLoading,
    crossEpData,
    insightsLoading,
    errors: analysisErrors,
  } = analyses;
  const [framesFlaggedOnly, setFramesFlaggedOnly] = useState(() =>
    typeof window !== "undefined"
      ? sessionStorage.getItem("framesFlaggedOnly") === "true"
      : false,
  );
  const [sidebarFlaggedOnly, setSidebarFlaggedOnly] = useState(() =>
    typeof window !== "undefined"
      ? sessionStorage.getItem("sidebarFlaggedOnly") === "true"
      : false,
  );

  // Eagerly load the URDFViewer bundle + warm the STL geometry cache while
  // the user is on the Episodes tab, so the 3D Replay tab opens faster.
  useEffect(() => {
    if (
      hasURDFSupport(datasetInfo.robot_type) &&
      datasetInfo.codebase_version >= "v3.0"
    ) {
      void import("@/components/urdf-viewer");
    }
  }, [datasetInfo.robot_type, datasetInfo.codebase_version]);

  // Persist UI state across episode navigations. One effect instead of
  // three near-identical writes — fewer commit hooks per render and the
  // intent (mirror three primitives to sessionStorage) reads as one unit.
  useEffect(() => {
    sessionStorage.setItem("activeTab", activeTab);
    sessionStorage.setItem("sidebarFlaggedOnly", String(sidebarFlaggedOnly));
    sessionStorage.setItem("framesFlaggedOnly", String(framesFlaggedOnly));
  }, [activeTab, sidebarFlaggedOnly, framesFlaggedOnly]);

  const loadStats = () => {
    setColumnMinMax(computeColumnMinMax(chartDataGroups));
    analyses.load("stats");
  };
  const loadFrames = () => analyses.load("frames");
  const loadInsights = () => analyses.load("insights");

  // Re-trigger data loading for the restored tab on mount
  useEffect(() => {
    if (activeTab === "statistics") loadStats();
    if (activeTab === "frames") loadFrames();
    if (activeTab === "insights") loadInsights();
    if (activeTab === "filtering") {
      loadStats();
      loadInsights();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleTabChange = (tab: ActiveTab) => {
    setIsPlaying(false);
    setActiveTab(tab);
    if (tab === "statistics") loadStats();
    if (tab === "frames") loadFrames();
    if (tab === "insights") loadInsights();
    if (tab === "filtering") {
      loadStats();
      loadInsights();
    }
  };

  // `currentTime` is intentionally NOT read here. Subscribing to it would
  // re-render this 700-line component every ~80ms during playback. The
  // <UrlTimeSync /> child handles its only consumer (the ?t= URL writer).
  // `seek` and `setIsPlaying` are stable references from useCallback /
  // useState — they don't drive renders.
  const { seek, setIsPlaying } = useTimeActions();

  // URDFViewer episode changer and play toggle — populated by URDFViewer on mount
  const urdfChangerRef = useRef<((ep: number) => void) | undefined>(undefined);
  const urdfPlayToggleRef = useRef<(() => void) | undefined>(undefined);
  const [urdfEpisode, setUrdfEpisode] = useState(episodeId);
  useEffect(() => setUrdfEpisode(episodeId), [episodeId]);

  // Pagination state
  const pageSize = 100;
  const [currentPage, setCurrentPage] = useState(1);
  const totalPages = Math.ceil(episodes.length / pageSize);
  const paginatedEpisodes = episodes.slice(
    (currentPage - 1) * pageSize,
    currentPage * pageSize,
  );

  // Initialize based on URL time parameter
  useEffect(() => {
    // URL writes from UrlTimeSync must not become new (integer-second) seeks.
    // The keyed episode loader owns initialization; tab changes retain time.
    const timeParam = initialTimeParam.current;
    if (timeParam) {
      const timeValue = parseFloat(timeParam);
      if (!isNaN(timeValue)) {
        seek(timeValue);
      }
    }
  }, [seek]);

  // Framed by huggingface.co, the page there keeps this path in its address.
  useEffect(() => {
    postParentMessageWithParams((params: URLSearchParams) => {
      params.set("path", window.location.pathname + window.location.search);
    });
  }, []);

  // Initialize page based on the current episode. Splitting this out from
  // the keyboard listener effect lets the listener attach exactly once.
  useEffect(() => {
    const episodeIndex = episodes.indexOf(episodeId);
    if (episodeIndex !== -1) {
      setCurrentPage(Math.floor(episodeIndex / pageSize) + 1);
    }
  }, [episodes, episodeId, pageSize]);

  // Mirror the values the keydown handler needs into a ref. Without this,
  // `useCallback` would produce a new handler whenever `activeTab` /
  // `episodeId` / `urdfEpisode` changed, and the keydown effect would
  // detach + reattach the listener each time. Now the listener attaches
  // once and reads the latest state via the ref.
  const keyStateRef = useRef({
    activeTab,
    episodeId,
    requestedEpisodeId,
    episodes,
    urdfEpisode,
    toggleFlag,
    sidebarFlaggedOnly,
    flaggedEpisodes,
  });
  keyStateRef.current = {
    activeTab,
    episodeId,
    requestedEpisodeId,
    episodes,
    urdfEpisode,
    toggleFlag,
    sidebarFlaggedOnly,
    flaggedEpisodes,
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const { key } = e;
      const s = keyStateRef.current;
      const inTextEntry = isKeyboardFocusInsideTextEntry(e.target);

      if (key === " ") {
        if (inTextEntry) return;
        e.preventDefault();
        if (s.activeTab === "urdf") {
          urdfPlayToggleRef.current?.();
        } else {
          setIsPlaying((prev: boolean) => !prev);
        }
      } else if (key === "ArrowDown" || key === "ArrowUp") {
        if (inTextEntry) return;
        e.preventDefault();
        const direction = key === "ArrowDown" ? 1 : -1;
        // While the list shows Flagged episodes only, the keys move among them.
        const flagged =
          s.sidebarFlaggedOnly && s.flaggedEpisodes.size > 0
            ? [...s.flaggedEpisodes].sort((a, b) => a - b)
            : null;
        if (s.activeTab === "urdf") {
          const nextEp = adjacentEpisode(
            s.urdfEpisode,
            direction,
            s.episodes,
            flagged,
          );
          if (nextEp !== null) {
            setUrdfEpisode(nextEp);
            urdfChangerRef.current?.(nextEp);
          }
        } else {
          // From the episode in the address, so repeated presses keep
          // moving while the next episode is still loading.
          const nextEpisodeId = adjacentEpisode(
            s.requestedEpisodeId,
            direction,
            s.episodes,
            flagged,
          );
          if (nextEpisodeId !== null) navigateToEpisode(nextEpisodeId);
        }
      } else if (isFlagShortcut(e)) {
        if (inTextEntry) return;
        e.preventDefault();
        s.toggleFlag(s.activeTab === "urdf" ? s.urdfEpisode : s.episodeId);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // setIsPlaying is stable; the rest is read via keyStateRef.
  }, [setIsPlaying]);

  // Pagination functions
  const nextPage = () => {
    if (currentPage < totalPages) {
      setCurrentPage((prev) => prev + 1);
    }
  };

  const prevPage = () => {
    if (currentPage > 1) {
      setCurrentPage((prev) => prev - 1);
    }
  };

  const renderTab = (tab: ActiveTab, label: string, title?: string) => (
    <TabButton
      active={activeTab === tab}
      onClick={() => handleTabChange(tab)}
      label={label}
      title={title}
    />
  );

  return (
    <div className="episode-workspace flex flex-col text-[var(--text-primary)]">
      <UrlTimeSync episodeId={episodeId} />
      <UnsavedDraftWatch onChange={setDraftEpisodes} />
      {/* Top tab bar: a frosted pane (episode-viewer.css) */}
      <div className="episode-workspace-tabs flex flex-wrap items-center shrink-0">
        {renderTab("episodes", "에피소드 보기")}
        {renderTab(
          "annotations",
          "언어 주석",
          "task·subtask·plan·memory·interjection·VQA 주석 편집",
        )}
        {hasURDFSupport(datasetInfo.robot_type) &&
          datasetInfo.codebase_version >= "v3.0" &&
          renderTab("urdf", "3D 재생")}
        {renderTab("statistics", "데이터셋 통계")}
        {renderTab("filtering", "선별")}
        {renderTab("frames", "프레임 개요")}
        {renderTab("insights", "동작 분석")}
        {!isRegisteredDataset &&
          renderTab(
            "doctor",
            "품질 진단",
            "데이터셋 품질 진단 (lerobot-doctor 제공)",
          )}
        <div className="ml-auto flex flex-wrap items-center gap-3">
          {requestedEpisodeId !== episodeId && (
            <span
              role="status"
              className="text-xs text-[var(--on-glass-2)] tabular"
            >
              에피소드 {requestedEpisodeId} 불러오는 중…
            </span>
          )}
          <ThemeSelector />
          {registeredId ? (
            // The links are quiet buttons (episode-viewer.css).
            <div className="episode-workspace-links flex items-center gap-1">
              {profileNotice && (
                <span
                  role="status"
                  className="episode-profile-notice mr-2 max-w-md rounded-md border border-[color:var(--warn)]/25 bg-[var(--warn-soft)] px-2 py-1 text-xs text-warn"
                >
                  {profileNotice}
                </span>
              )}
              <FlagSyncIndicator />
              <Link
                href={`/datasets/${encodeURIComponent(registeredId)}/curate`}
              >
                선별·가공 Recipe
              </Link>
              <Link href={datasetOverviewPath(registeredId)}>
                ← 데이터셋 개요
              </Link>
              <Link href={datasetWorkflowHref("/library", registeredId)}>
                ← 데이터셋 목록
              </Link>
            </div>
          ) : (
            <HfAuthButton variant="tab" />
          )}
        </div>
      </div>

      {/* Body: sidebar + content */}
      <div className="episode-workspace-body flex flex-1 min-h-0">
        {/* Sidebar — on Episodes and 3D Replay tabs */}
        {(activeTab === "episodes" ||
          activeTab === "annotations" ||
          activeTab === "urdf") && (
          <Sidebar
            datasetInfo={datasetInfo}
            episodes={episodes}
            draftEpisodes={draftEpisodeSet}
            paginatedEpisodes={paginatedEpisodes}
            episodeId={activeTab === "urdf" ? urdfEpisode : episodeId}
            totalPages={totalPages}
            currentPage={currentPage}
            prevPage={prevPage}
            nextPage={nextPage}
            showFlaggedOnly={sidebarFlaggedOnly}
            onShowFlaggedOnlyChange={setSidebarFlaggedOnly}
            onEpisodeSelect={
              activeTab === "urdf"
                ? (ep) => {
                    setUrdfEpisode(ep);
                    urdfChangerRef.current?.(ep);
                  }
                : activeTab === "annotations"
                  ? navigateToEpisode
                  : undefined
            }
            onEpisodeNavigate={navigateToEpisode}
          />
        )}

        {/* Main content */}
        <div
          className={`episode-workspace-main flex flex-col gap-4 flex-1 relative ${isLoading ? "overflow-hidden" : "overflow-y-auto"}`}
        >
          {isLoading && <Loading />}
          {/* Dataset title + episode stay top-left, above the analysis controls. */}
          {activeTab === "episodes" && (
            <div className="flex items-center gap-4">
              <div className="min-w-0">
                {isRegisteredDataset ? (
                  <h1 className="text-base font-medium truncate">
                    {datasetInfo.displayName ?? datasetInfo.repoId}
                  </h1>
                ) : (
                  <a
                    href={`https://huggingface.co/datasets/${datasetInfo.repoId}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-slate-200 hover:text-cyan-300 transition-colors"
                  >
                    <h1 className="text-base font-medium truncate">
                      {datasetInfo.repoId}
                    </h1>
                  </a>
                )}
                <div className="mt-0.5 flex items-center gap-1">
                  {/* On the ground: the wash ink (faint fails on the wash). */}
                  <p className="text-xs text-[var(--on-glass-2)] tabular">
                    Episode · {episodeId}
                  </p>
                  <button
                    type="button"
                    onClick={() => toggleFlag(episodeId)}
                    aria-pressed={hasFlag(episodeId)}
                    aria-label={`에피소드 ${episodeId} 검토 표시 ${hasFlag(episodeId) ? "해제" : "추가"} (단축키 F)`}
                    title={
                      hasFlag(episodeId)
                        ? "검토 표시 해제 (F)"
                        : "검토 표시 (F)"
                    }
                    className={`inline-grid size-6 place-items-center rounded-md bg-[var(--surface-0)] text-sm leading-none transition-colors ${
                      hasFlag(episodeId)
                        ? "text-flag hover:opacity-80"
                        : "text-[var(--text-muted)] hover:text-flag"
                    }`}
                  >
                    ⚑
                  </button>
                </div>
              </div>
              {can3D && (
                <button
                  type="button"
                  className="workbench-button ml-auto"
                  aria-pressed={show3D}
                  onClick={toggle3D}
                  title="로봇 자세, 카메라 시야, state·action 궤적을 영상과 같은 시각으로 봅니다"
                >
                  3D 보기
                </button>
              )}
            </div>
          )}
          {/* Keep the same media instance and shared clock across analysis tabs.
              Remounting segmented video would seek back to segmentStart.
              Hidden, the videos still play (the 3D view draws them). */}
          {/* One box for the videos and the 3D view, always there (the videos
              keep their place in the tree). Beside each other it is a
              two-column grid (videos left, 3D right: their order in the tree):
              the videos' column takes its height from the 3D panel (contain:
              size keeps their own height out of the row's), and the player fits
              them into the part above the playback bar. Otherwise it is no box
              at all (display: contents): the two are the column's own items,
              with its gap. */}
          <div
            className={
              videosBeside3D
                ? "grid grid-cols-[minmax(280px,30%)_minmax(0,1fr)] items-stretch gap-x-4"
                : "contents"
            }
          >
            {videosInfo.length > 0 && (
              <div
                className={
                  !videoRowShown
                    ? "hidden"
                    : videosBeside3D
                      ? "mb-4 flex flex-col [contain:size]"
                      : ""
                }
              >
                <SimpleVideosPlayer
                  videosInfo={videosInfo}
                  autoPlayOnReady={
                    activeTab === "episodes" || activeTab === "annotations"
                  }
                  // The address already names another episode: free the
                  // connection before that episode's data and videos need it.
                  released={leavingShownEpisode(requestedEpisodeId, episodeId)}
                  onVideosReady={() => setVideosReady(true)}
                  onVideoElements={setVideoElements}
                  layout={videosBeside3D ? "box" : "row"}
                />
              </div>
            )}
            {activeTab === "episodes" && can3D && show3D && registeredId && (
              // While the panel's code loads (the first time 3D is switched
              // on), an empty sheet keeps its column: the videos go to their
              // place beside it at once.
              <Suspense
                fallback={
                  videosBeside3D ? (
                    <div
                      className="panel mb-4 h-[min(75vh,760px)]"
                      aria-hidden="true"
                    />
                  ) : null
                }
              >
                <Robot3DPanel
                  datasetId={registeredId}
                  repoId={datasetInfo.repoId}
                  episodeId={episodeId}
                  fps={datasetInfo.fps}
                  videosInfo={videosInfo}
                  videoElements={videoElements}
                  showVideoRow={show3DVideos}
                  videosBeside={videosBeside3D}
                  lastDrawsAllVideos={videosIn3D}
                  onToggleVideoRow={toggle3DVideos}
                  onDrawsAllVideos={setVideosIn3D}
                />
              </Suspense>
            )}
          </div>

          {activeTab === "episodes" && (
            <>
              {/* Language Instruction */}
              {task && (
                <div className="mb-6 panel p-4">
                  <p className="text-xs text-slate-500">작업 지시</p>
                  <div className="mt-1.5 space-y-0.5 text-sm text-slate-200">
                    {task
                      .split("\n")
                      .map((instruction: string, index: number) => (
                        <p key={index}>{instruction}</p>
                      ))}
                  </div>
                </div>
              )}

              {/* Graph */}
              <div className="mb-4">
                <Suspense fallback={null}>
                  <DataRecharts
                    data={analysisCharts}
                    onChartsReady={() => setChartsReady(true)}
                  />
                </Suspense>
              </div>

              <PlaybackBar />
            </>
          )}

          {activeTab === "annotations" && (
            <div className="annotations-skin flex flex-col gap-4">
              <div className="flex items-center gap-3">
                <h1 className="text-base font-medium text-slate-200 truncate">
                  {datasetInfo.displayName ?? datasetInfo.repoId}
                </h1>
                <p className="text-xs text-[var(--on-glass-2)] tabular">
                  Episode · {episodeId}
                </p>
              </div>
              <div className="grounding-intro">
                <span className="section-kicker">
                  영상 위 질문 (Grounded VQA)
                </span>
                <ul>
                  <li>
                    영상 위에서 드래그하면 영역(bbox) 질문, 클릭하면
                    점(keypoint) 질문을 만듭니다. 카메라는 그린 영상으로
                    정해집니다.
                  </li>
                  <li>
                    뜨는 창은 <kbd>↵</kbd>로 확정하고 <kbd>Esc</kbd>로
                    취소합니다.
                  </li>
                </ul>
              </div>
              <PlaybackBar />
              <AnnotationsTimeline duration={data.duration} />
              <AnnotationsPanel
                cameraKeys={videosInfo.map((v) => v.filename)}
              />
            </div>
          )}

          {activeTab === "statistics" && (
            <StatsPanel
              datasetInfo={datasetInfo}
              episodeLengthStats={episodeLengthStats}
              loading={statsLoading}
              error={analysisErrors.stats ?? null}
              onRetry={loadStats}
            />
          )}

          {activeTab === "frames" && (
            <OverviewPanel
              data={episodeFramesData}
              loading={framesLoading}
              error={analysisErrors.frames ?? null}
              onRetry={loadFrames}
              flaggedOnly={framesFlaggedOnly}
              onFlaggedOnlyChange={setFramesFlaggedOnly}
            />
          )}

          {activeTab === "insights" && (
            <Suspense fallback={<Loading />}>
              <ActionInsightsPanel
                flatChartData={data.flatChartData}
                fps={datasetInfo.fps}
                crossEpisodeData={crossEpData}
                crossEpisodeLoading={insightsLoading}
                crossEpisodeError={analysisErrors.insights ?? null}
                onRetryCrossEpisode={loadInsights}
                sourceFrameCount={data.frameTimestamps?.length ?? 0}
              />
            </Suspense>
          )}

          {activeTab === "filtering" && (
            <Suspense fallback={<Loading />}>
              <FilteringPanel
                repoId={datasetInfo.repoId}
                totalEpisodes={datasetInfo.total_episodes}
                showCliCommands={!isRegisteredDataset}
                crossEpisodeData={crossEpData}
                crossEpisodeLoading={insightsLoading}
                crossEpisodeError={analysisErrors.insights ?? null}
                onRetryCrossEpisode={loadInsights}
                episodeLengthStats={episodeLengthStats}
                episodeLengthError={analysisErrors.stats ?? null}
                onRetryEpisodeLengths={loadStats}
                flatChartData={data.flatChartData}
                onViewFlaggedEpisodes={() => {
                  setSidebarFlaggedOnly(true);
                  handleTabChange("episodes");
                }}
              />
            </Suspense>
          )}

          {activeTab === "doctor" && (
            <div className="flex flex-col h-full">
              <div className="flex items-center justify-between px-1 pb-2 text-xs text-[var(--on-glass-2)]">
                <span>
                  데이터셋 품질 진단 &mdash; 제공:{" "}
                  <a
                    href="https://github.com/jashshah999/lerobot-doctor"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline hover:text-slate-200"
                  >
                    lerobot-doctor
                  </a>
                </span>
                <a
                  href={`https://jashshah999-lerobot-doctor.hf.space/?dataset=${org}/${dataset}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline hover:text-slate-200"
                >
                  새 탭에서 열기
                </a>
              </div>
              <DoctorFrame
                key={`${org}/${dataset}`}
                src={`https://jashshah999-lerobot-doctor.hf.space/?dataset=${org}/${dataset}`}
              />
            </div>
          )}

          {activeTab === "urdf" && (
            <Suspense fallback={<Loading />}>
              <URDFViewer
                data={data}
                org={org}
                dataset={dataset}
                episodeChangerRef={urdfChangerRef}
                playToggleRef={urdfPlayToggleRef}
              />
            </Suspense>
          )}
        </div>
      </div>
    </div>
  );
}

function FlagSyncIndicator() {
  const {
    count,
    loading,
    syncing,
    error,
    saveError,
    dismissSaveError,
    profileRequired,
  } = useFlaggedEpisodes();
  const label = loading
    ? "검토 표시 확인 중"
    : syncing
      ? "검토 표시 저장 중"
      : profileRequired
        ? "사용자 선택 필요"
        : error
          ? "검토 표시 연결 오류"
          : saveError
            ? `⚑ 검토 표시 · ${count} · 저장 안 됨`
            : `⚑ 검토 표시 · ${count}`;
  const warn = Boolean(error || profileRequired || saveError);

  return (
    <span className="relative mr-2 inline-flex">
      {/* On the frosted tab bar: an opaque fill of its own. */}
      <span
        className={`inline-flex min-h-6 items-center rounded-full border px-2 text-xs tabular ${
          warn
            ? "border-[color:var(--warn)]/25 bg-[var(--warn-soft)] text-warn"
            : "border-flag/30 bg-[var(--surface-0)] text-flag"
        }`}
        title={
          error ??
          saveError ??
          "검토 표시는 서버에 저장됩니다. Eval 배정은 선별·가공 Recipe에서 별도로 지정합니다."
        }
        role={error ? "status" : undefined}
      >
        {label}
      </span>
      {/* A change that was not saved says why under the chip, without
          moving the tab bar, until it is closed or the next change saves. */}
      {saveError && !syncing && (
        <span
          role="alert"
          className="panel-raised absolute right-0 top-full z-[var(--z-popover)] mt-1.5 flex w-max max-w-sm items-start gap-2 whitespace-normal p-2 text-xs leading-snug text-[var(--text-primary)]"
        >
          <span>{saveError}</span>
          <button
            type="button"
            className="inline-grid size-6 shrink-0 place-items-center rounded-md text-[var(--text-muted)] hover:bg-[var(--nav-hover)] hover:text-[var(--text-primary)]"
            aria-label="저장 실패 안내 닫기"
            onClick={dismissSaveError}
          >
            <LuX aria-hidden size={14} />
          </button>
        </span>
      )}
    </span>
  );
}
