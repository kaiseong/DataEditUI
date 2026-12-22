"use client";

// 「에피소드 보기」 3D panel: the robot of this episode on the player's clock,
// its cameras' fields of view with the player's own videos on them (at the
// calibration of the dataset, or of the recording a merged episode came from;
// without one, and for the roles the profile keeps there, at the robot
// profile's mounts), and both arms' state and action paths.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTime } from "@/context/time-context";
import { useHiddenList } from "@/context/viewer-preferences-context";
import { HiddenVideosMenu } from "@/components/hidden-videos-menu";
import {
  roomAbovePlaybackBar,
  videoFeatureSize,
  watchEpisodeColumn,
} from "@/lib/camera-row";
import { episodeTimeOfVideo } from "@/lib/video-sync";
import {
  actionPoseColumns,
  cameraPlaceNote,
  featureNames,
  getRobotDatasetView,
  getRobotViewProfile,
  robotAssetBase,
  stateMismatch,
  viewAngles,
  viewCameras,
  type RobotDatasetView,
  type RobotViewAngles,
  type RobotViewCameras,
  type RobotViewProfile,
} from "@/lib/robot-view-api";
import { getDatasetVersionAndInfo } from "@/utils/versionUtils";
import { loadEpisodeVectors } from "@/app/[org]/[dataset]/[episode]/fetch-data";
import type { VideoInfo } from "@/types";
import type { DatasetMetadata } from "@/utils/parquetUtils";
import {
  ACTION_STEPS,
  PATH_COLORS,
  preloadRobot,
  RobotScene,
  TRAIL_SECONDS,
  type LoadProgress,
  type ViewPreset,
} from "./robot-scene";

const VIEWS: { id: ViewPreset; label: string; title?: string }[] = [
  { id: "back", label: "뒤" },
  { id: "top", label: "위" },
  { id: "side", label: "옆" },
  { id: "front", label: "앞 대각", title: "로봇을 마주 보는 대각 시점" },
];
/** The tall canvas is never lower than this, however low the window. */
const TALL_CANVAS_MIN = 320;
const hex = (color: number) => `#${color.toString(16).padStart(6, "0")}`;

type Props = {
  datasetId: string;
  repoId: string;
  episodeId: number;
  fps: number;
  videosInfo: VideoInfo[];
  /** The player's <video> per camera key (the frustums show them). */
  videoElements: Record<string, HTMLVideoElement | null>;
  /** The 「2D 영상」 switch: the videos are shown too, above this panel or,
   *  in a wide window, to its left. */
  showVideoRow: boolean;
  /** The videos stand to the left of this panel (it is then as tall as
   *  when it is the only view of the videos). */
  videosBeside: boolean;
  /** What the dataset's last episode told of drawing every camera (the page
   *  remembers it): this panel goes by it until it knows itself. */
  lastDrawsAllVideos: boolean | null;
  onToggleVideoRow: () => void;
  /** Whether this view draws every camera of the episode (null: not known
   *  yet); the page keeps the video row when it does not. */
  onDrawsAllVideos: (drawsAll: boolean | null) => void;
};

/** What one episode is drawn from, read together (no profile: none draws it). */
type Shown = {
  view: RobotDatasetView;
  profile: RobotViewProfile | null;
  cameras: RobotViewCameras;
  angles: RobotViewAngles | null;
};

type Status =
  | { kind: "loading"; progress: LoadProgress | null; startedAt: number }
  | { kind: "ready" }
  | { kind: "failed"; message: string };

/** [width, height] of a video as info.json records it. */
const videoSize = (info: DatasetMetadata, key: string) =>
  videoFeatureSize(info.features[key]);

function remaining(progress: LoadProgress, startedAt: number): string {
  if (progress.loaded === 0 || progress.loaded >= progress.total) return "";
  const elapsed = (performance.now() - startedAt) / 1000;
  const seconds = Math.ceil(
    (elapsed / progress.loaded) * (progress.total - progress.loaded),
  );
  return ` · 약 ${seconds}초 남음`;
}

export default function Robot3DPanel({
  datasetId,
  repoId,
  episodeId,
  fps,
  videosInfo,
  videoElements,
  showVideoRow,
  videosBeside,
  lastDrawsAllVideos,
  onToggleVideoRow,
  onDrawsAllVideos,
}: Props) {
  const { currentTime, subscribe } = useTime();
  const host = useRef<HTMLDivElement | null>(null);
  const sceneRef = useRef<RobotScene | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const [preset, setPreset] = useState<ViewPreset>("back");
  // a view chosen while the scene is still being made is applied to it
  const presetRef = useRef(preset);
  presetRef.current = preset;
  const [status, setStatus] = useState<Status>({
    kind: "loading",
    progress: null,
    startedAt: performance.now(),
  });
  // read by the scene every animation frame while a video plays
  const live = useRef({ videosInfo, videoElements });
  live.current = { videosInfo, videoElements };
  const startTime = useRef(currentTime);

  useEffect(() => {
    const container = host.current;
    if (!container) return;
    let cancelled = false;
    let scene: RobotScene | null = null;
    const startedAt = performance.now();
    setStatus({ kind: "loading", progress: null, startedAt });
    (async () => {
      const viewLoading = getRobotDatasetView(datasetId, episodeId);
      const profileLoading = viewLoading.then((found) =>
        found.robot_profile_id
          ? getRobotViewProfile(found.robot_profile_id)
          : null,
      );
      // The model files take longest: their download starts as soon as the
      // profile is known, while the episode's rows still load.
      profileLoading
        .then((found) => found && preloadRobot(found, robotAssetBase(found.id)))
        .catch(() => {});
      const [datasetView, profile, { info, episode }] = await Promise.all([
        viewLoading,
        profileLoading,
        getDatasetVersionAndInfo(repoId).then(async ({ version, info }) => ({
          info: info as unknown as DatasetMetadata,
          episode: await loadEpisodeVectors(
            repoId,
            version,
            info as unknown as DatasetMetadata,
            episodeId,
            ["observation.state", "action"],
          ),
        })),
      ]);
      if (cancelled) return;
      const videoKeys = live.current.videosInfo.map((item) => item.filename);
      const cameras = viewCameras(
        datasetView,
        profile,
        videoKeys,
        Object.fromEntries(videoKeys.map((key) => [key, videoSize(info, key)])),
      );
      const angles = profile ? viewAngles(datasetView, profile) : null;
      setShown({ view: datasetView, profile, cameras, angles });
      if (!profile || !angles) {
        setStatus({ kind: "ready" });
        return;
      }
      const state = episode.columns["observation.state"] ?? [];
      // the state is read by column: a dataset whose columns are other
      // joints than the profile's is refused, not drawn as a wrong posture
      const mismatch = stateMismatch(
        profile,
        featureNames(info.features["observation.state"]),
        state[0]?.length ?? 0,
      );
      if (mismatch) {
        setStatus({ kind: "failed", message: mismatch });
        return;
      }
      scene = new RobotScene({
        container,
        profile,
        assetBase: robotAssetBase(profile.id),
        cameras: cameras.cameras,
        angles,
        timestamps: episode.timestamps,
        state,
        action: episode.columns["action"] ?? [],
        actionPoses: actionPoseColumns(
          profile,
          featureNames(info.features["action"]),
        ),
        fps,
        liveTime: () => {
          const { videosInfo: infos, videoElements: elements } = live.current;
          for (const info of infos) {
            const video = elements[info.filename];
            if (video && !video.paused && video.readyState >= 2)
              return episodeTimeOfVideo(info, video.currentTime);
          }
          return null;
        },
        onProgress: (progress) =>
          !cancelled && setStatus({ kind: "loading", progress, startedAt }),
      });
      sceneRef.current = scene;
      if (presetRef.current !== "back") scene.setView(presetRef.current);
      await scene.load();
      if (cancelled) return;
      scene.setVideos(live.current.videoElements);
      await scene.compile();
      if (cancelled) return;
      scene.setTime(startTime.current);
      setStatus({ kind: "ready" });
    })().catch((error: unknown) => {
      if (!cancelled)
        setStatus({
          kind: "failed",
          message: error instanceof Error ? error.message : String(error),
        });
    });
    return () => {
      cancelled = true;
      scene?.dispose();
      sceneRef.current = null;
    };
  }, [datasetId, repoId, episodeId, fps]);

  useEffect(() => sceneRef.current?.setVideos(videoElements), [videoElements]);
  useEffect(
    () => subscribe((seconds) => sceneRef.current?.setTime(seconds)),
    [subscribe],
  );

  const view = shown?.view ?? null;
  const calibration = view?.calibration ?? null;
  const drawn = Object.values(shown?.cameras.cameras ?? {});
  // Known once the dataset's cameras are read; it stays while another
  // episode of the same dataset loads, so the video row does not flash.
  const drawsAllVideos =
    status.kind === "failed"
      ? false
      : shown
        ? videosInfo.length > 0 &&
          videosInfo.every((info) =>
            drawn.some((camera) => camera.video_key === info.filename),
          )
        : null;
  useEffect(
    () => onDrawsAllVideos(drawsAllVideos),
    [drawsAllVideos, onDrawsAllVideos],
  );
  useEffect(() => () => onDrawsAllVideos(null), [onDrawsAllVideos]);
  const videoRowHidden =
    !showVideoRow && (drawsAllVideos ?? lastDrawsAllVideos) !== false;
  // Tall when it is the only view of the videos, or they stand beside it:
  // as tall as the window allows, but never under the playback bar (the
  // whole canvas is seen with the page at its top).
  const tall = videoRowHidden || videosBeside;
  const canvasBox = useRef<HTMLDivElement | null>(null);
  const [canvasRoom, setCanvasRoom] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!tall) return;
    const measure = () => {
      if (canvasBox.current)
        setCanvasRoom(roomAbovePlaybackBar(canvasBox.current));
    };
    measure();
    // before the browser paints: no frame shows the canvas under the bar
    return canvasBox.current
      ? watchEpisodeColumn(canvasBox.current, () => flushSync(measure))
      : undefined;
  }, [tall]);
  // Beside the videos, the 「숨긴 영상」 button is in this header.
  const [hiddenVideos] = useHiddenList("cameras");
  const hiddenMenu = videosBeside && hiddenVideos.length > 0;
  return (
    <section
      className="panel mb-4 shrink-0 overflow-hidden"
      aria-label="3D 보기"
    >
      <div className="flex flex-wrap items-center gap-2 px-3 py-2">
        <h2 className="text-sm font-medium text-slate-200">3D 보기</h2>
        {hiddenMenu && (
          <HiddenVideosMenu className="relative ml-auto" align="right" />
        )}
        {drawsAllVideos !== false && (
          <button
            type="button"
            className={`workbench-button${hiddenMenu ? "" : " ml-auto"}`}
            aria-pressed={showVideoRow}
            onClick={onToggleVideoRow}
            title="3D 안의 카메라 영상을 영상 칸에도 보여 줍니다 (넓은 창에서는 3D 왼쪽, 좁은 창에서는 위)"
          >
            2D 영상
          </button>
        )}
        <div
          className={`${
            drawsAllVideos !== false || hiddenMenu ? "" : "ml-auto "
          }flex gap-1`}
          role="group"
          aria-label="시점"
        >
          {VIEWS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="workbench-button"
              aria-pressed={preset === item.id}
              title={item.title}
              onClick={() => {
                setPreset(item.id);
                sceneRef.current?.setView(item.id);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>
      <div
        ref={canvasBox}
        className={`relative w-full ${tall ? "h-[min(75vh,760px)]" : "h-[520px]"}`}
        style={
          tall && canvasRoom !== null
            ? {
                height: `max(${TALL_CANVAS_MIN}px, min(75vh, 760px, ${canvasRoom}px))`,
              }
            : undefined
        }
      >
        <div ref={host} className="absolute inset-0" />
        {status.kind === "loading" && (
          <div className="absolute inset-x-6 top-1/2 -translate-y-1/2">
            <div
              className="validation-progress"
              data-active="true"
              data-determinate={status.progress !== null}
            >
              <div
                className="validation-progress__track"
                role="progressbar"
                aria-label="3D 모델 불러오기"
                aria-valuemin={status.progress ? 0 : undefined}
                aria-valuemax={status.progress?.total}
                aria-valuenow={status.progress?.loaded}
              >
                <span
                  style={
                    status.progress
                      ? {
                          width: `${(100 * status.progress.loaded) / Math.max(1, status.progress.total)}%`,
                          minWidth: 0,
                        }
                      : undefined
                  }
                />
              </div>
              <p>
                {status.progress
                  ? `로봇 모델 파일 ${status.progress.loaded} / ${status.progress.total}${remaining(status.progress, status.startedAt)}`
                  : "에피소드 관절값과 카메라 보정을 읽는 중"}
              </p>
            </div>
          </div>
        )}
        {status.kind === "failed" && (
          <p className="absolute inset-x-6 top-1/2 -translate-y-1/2 text-sm text-[var(--danger)]">
            3D 보기를 만들지 못했습니다: {status.message}
          </p>
        )}
        {status.kind === "ready" && view && !view.robot_profile_id && (
          <p className="absolute inset-x-6 top-1/2 -translate-y-1/2 text-sm text-[var(--text-muted)]">
            {view.reason}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2 text-xs text-[var(--text-muted)]">
        {(["right", "left"] as const).map((side) => (
          <span key={side} className="inline-flex items-center gap-1.5">
            <span
              className="inline-block h-0 w-4 border-t-[3px]"
              style={{ borderColor: hex(PATH_COLORS[side]) }}
            />
            <span
              className="inline-block h-0 w-4 border-t-[3px] border-dashed"
              style={{ borderColor: hex(PATH_COLORS[`${side}Action`]) }}
            />
            {side === "right" ? "오른손" : "왼손"}
          </span>
        ))}
        <span>
          실선 = 지난 {TRAIL_SECONDS}초 state · 점선 = 다음 {ACTION_STEPS} step
          action · 기준점 = 그리퍼 손끝 가운데 · 바닥 격자 10 cm
        </span>
      </div>
      {/* a view that could not be made says why above */}
      {shown && view && status.kind !== "failed" && (
        <p className="border-t border-[var(--border-subtle)] px-3 py-2 text-xs text-[var(--text-faint)]">
          {!shown.angles || !shown.profile
            ? view.reason
            : `로봇 모델: ${shown.profile.label}(자동 선택) · ${cameraPlaceNote(
                shown.profile,
                view,
                drawn.length,
                drawsAllVideos,
              )} ${
                shown.angles.torso === "state"
                  ? "몸통·머리 각도는 state 값으로 그립니다."
                  : // "default": the profile's calibration default, which is also
                    // what a calibration not given a torso was run with
                    !calibration
                    ? shown.angles.torso === "view"
                      ? "몸통·머리 각도는 state에 없어 로봇 프로필의 기준 자세로 그립니다(녹화마다 조금 다를 수 있습니다)."
                      : "몸통·머리 각도는 state에 없어 로봇 프로필의 기본값을 씁니다."
                    : shown.angles.torso === "view"
                      ? "몸통·머리 각도는 state에 없어 머리는 캘리브레이션 값, 몸통은 로봇 프로필의 기준 자세로 그립니다(녹화마다 조금 다를 수 있습니다)."
                      : "몸통·머리 각도는 state에 없어 캘리브레이션 값을 씁니다."
              }`}
        </p>
      )}
    </section>
  );
}
