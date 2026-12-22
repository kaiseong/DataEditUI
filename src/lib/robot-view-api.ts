// The episode viewer's 3D view: a robot profile's drawing data and one
// episode's cameras (backend datasetui/robot_body/view.py). Read only.
import { requestJson } from "./workbench-api";
import type { RobotBodyRole } from "./segmentation-api";
import { defaultRobotCameras } from "./segmentation-draft";

const BASE = "/api/v1/segmentation/robot-body";

export type RobotViewProfile = {
  id: string;
  label: string;
  urdf: string;
  camera_models: string | null;
  state_dim: number;
  arm_joints: Record<string, number>;
  /** Every joint the state has → its column: the arms, and the torso and head
   *  when the recording kept them (left out: only arm_joints are drawn). */
  state_joints?: Record<string, number>;
  /** The name each state column must have in the dataset, a trailing ".pos"
   *  aside (null: a column the view does not read). */
  state_names?: (string | null)[];
  gripper_columns: Record<string, number>;
  finger_joints: Record<string, string[]>;
  finger_scale: number;
  /** Finger joint 1's value (m) at gripper value 0 and at 1, finger 2
   *  mirrored; null: the mesh stands open and closes by finger_scale. */
  finger_travel_m?: number[] | null;
  /** An action that commands hand poses instead of joints: per side the link
   *  whose pose in the base frame the action gives as <name>.x/.y/.z (m) and
   *  <name>.wx/.wy/.wz (rotation vector, rad). */
  action_poses?: Record<string, { link: string; name: string }>;
  finger_pivot_m: number[];
  /** (thickness, width) the view scales the finger mesh by about
   *  finger_pivot_m: the profile's scales for this view when it has them,
   *  else the ones its masks are drawn with. */
  finger_shape_scale: number[] | null;
  torso_joints: string[];
  head_joints: string[];
  /** What a calibration is run with unless other angles are typed for it. */
  default_torso_deg: number[];
  default_head_deg: number[];
  /** The torso drawn when none was typed for a calibration (none: the
   *  calibration default is drawn). */
  view_torso_deg?: number[] | null;
  /** The cameras a calibration fits (none: a robot no calibration can be run
   *  with; default_cameras may still mount its cameras for this view). */
  roles: Record<string, { link: string; side: string | null }>;
  role_name_patterns: Record<string, string[]>;
  /** Where the profile mounts each camera before any calibration, or for good
   *  when it has no calibration roles (left out: no cameras are drawn). */
  default_cameras?: Record<string, Omit<RobotViewCamera, "video_key">>;
  /** The roles among them that stand at that mount under a calibration too
   *  (none: a calibration moves every camera to its fitted pose). */
  view_mount_roles?: string[];
};

/** A camera in its mount link's frame (x right, y down, z forward) with the
 *  intrinsics of the video as the dataset delivers it. */
export type RobotViewCamera = {
  video_key: string;
  link: string;
  width: number;
  height: number;
  fx: number;
  fy: number;
  cx: number;
  cy: number;
  R_link_cam: number[][];
  t_link_cam_m: number[];
  side?: string | null;
  finger_offset_m?: number | null;
  finger_stroke_m?: number | null;
};

export type RobotDatasetView = {
  dataset_id: string;
  episode_index: number;
  robot_profile_id: string | null;
  calibration: {
    id: string;
    dataset_id: string;
    dataset_name: string | null;
    episode_index: number;
    finished_at: string | null;
    angles: { torso_deg: number[]; head_deg: number[] };
    cameras: Record<string, RobotViewCamera>;
    /** The roles among them the backend put at the profile's mount for this
     *  view instead of the calibrated pose (none: every camera stands where the
     *  calibration fitted it). */
    view_mount_roles?: string[];
  } | null;
  /** Datasets followed to find the calibration (merge / curation sources). */
  via: { dataset_id: string; dataset_name: string; episode_index: number }[];
  reason: string | null;
};

/** The cameras one episode is drawn with. */
export type RobotViewCameras = {
  cameras: Record<string, RobotViewCamera>;
  /** false: the profile's default mounts, not fitted to this dataset's videos */
  calibrated: boolean;
};

/** Role → video key by the profile's name patterns, as a calibration request
 *  maps them. The roles are the ones a calibration fits and the ones the
 *  profile only mounts for this view (a robot without calibrations). */
export function roleVideos(
  profile: RobotViewProfile,
  videoKeys: string[],
): Record<string, string | null> {
  const roles = new Set([
    ...Object.keys(profile.roles),
    ...Object.keys(profile.default_cameras ?? {}),
  ]);
  return defaultRobotCameras(videoKeys, {
    roles: [...roles] as RobotBodyRole[],
    role_name_patterns: profile.role_name_patterns ?? {},
  });
}

/**
 * The calibration's cameras; without a calibration the profile's default
 * mounts on the videos their names match, so the videos are still seen in the
 * 3D view (the mounts the profile wrote for this view, else the poses a
 * calibration starts its fit from, a few cm and degrees off what it fits). A
 * video whose known size ([width, height]) has another aspect ratio than the
 * mount's camera gets none, as a calibration refuses it.
 */
export function viewCameras(
  view: RobotDatasetView,
  profile: RobotViewProfile | null,
  videoKeys: string[],
  videoSizes: Record<string, [number, number] | undefined> = {},
): RobotViewCameras {
  if (view.calibration)
    return { cameras: view.calibration.cameras, calibrated: true };
  const cameras: Record<string, RobotViewCamera> = {};
  if (profile?.default_cameras) {
    const videos = roleVideos(profile, videoKeys);
    for (const [role, camera] of Object.entries(profile.default_cameras)) {
      const key = videos[role];
      if (!key) continue;
      const size = videoSizes[key];
      if (
        size &&
        Math.abs(size[0] / size[1] - camera.width / camera.height) > 1e-3
      )
        continue;
      cameras[role] = { ...camera, video_key: key };
    }
  }
  return { cameras, calibrated: false };
}

const wristAtMount = (roles: string[] | undefined) =>
  roles?.some((role) => role.endsWith("_wrist")) ?? false;

/**
 * Where the cameras of the 3D view stand, as the panel says it under the
 * view. `drawn` is the number of cameras drawn, `drawsAllVideos` false when a
 * video of the episode got none.
 */
export function cameraPlaceNote(
  profile: RobotViewProfile,
  view: RobotDatasetView,
  drawn: number,
  drawsAllVideos: boolean | null,
): string {
  const calibration = view.calibration;
  if (calibration) {
    const source = view.via.at(-1);
    return `카메라 위치: ${
      source
        ? `원본 ${source.dataset_name} 에피소드 ${source.episode_index}의 `
        : ""
    }캘리브레이션 ${calibration.id.slice(0, 8)}${
      calibration.finished_at
        ? ` (${calibration.finished_at.slice(0, 10)})`
        : ""
    }${
      // a wrist fit trades lens distance for finger size, so the view draws
      // the wrists where the bracket holds them
      wristAtMount(calibration.view_mount_roles)
        ? ", 손목 카메라는 설계 도면의 장착 자리"
        : ""
    } ·`;
  }
  if (Object.keys(profile.default_cameras ?? {}).length === 0)
    return "이 로봇 프로필에는 카메라 장착 위치가 등록돼 있지 않아 카메라 시야를 그리지 않습니다. 영상은 위쪽 영상 칸에서 봅니다.";
  if (drawn === 0)
    return "카메라 보정이 없고, 영상 이름(front·left·right)과 화면 비율이 맞는 기본 카메라 위치도 없어 카메라 시야를 그리지 않습니다.";
  return `카메라 위치: ${
    Object.keys(profile.roles).length === 0
      ? // a robot no calibration can be run with: its mounts were fitted to a recording once
        "로봇 프로필의 기본 위치입니다(녹화 영상 한 편으로 맞춘 값). 이 로봇은 캘리브레이션을 실행할 수 없고, 영상이 로봇과 1 cm 안팎, 녹화한 날에 따라 그보다 더 어긋나 보일 수 있습니다."
      : wristAtMount(profile.view_mount_roles)
        ? // the wrists stand at the design mount with or without a calibration; one only refits the head
          "카메라 보정이 없어 로봇 프로필의 기본 위치(설계 도면의 장착 자리)입니다. 영상이 로봇과 1 cm 안팎, 카메라를 다르게 단 로봇의 녹화는 그보다 더 어긋나 보일 수 있습니다. 영역 분할 화면에서 캘리브레이션을 실행하면 머리 카메라만 맞춘 자리로 바뀌고 손목 카메라는 그대로입니다."
        : "카메라 보정이 없어 로봇 프로필의 기본 위치입니다. 영상이 로봇과 몇 cm 어긋나 보일 수 있고, 정확히 맞추려면 영역 분할 화면에서 캘리브레이션을 실행합니다."
  }${
    drawsAllVideos === false
      ? " 기본 위치에 그리지 못한 영상은 위쪽 영상 칸에서 봅니다."
      : ""
  }`;
}

/** Joint → state column of everything the profile's state has. */
export function stateJoints(profile: RobotViewProfile): Record<string, number> {
  return profile.state_joints ?? profile.arm_joints;
}

/** Value names of a vector feature as info.json has them (a list, or the
 *  older {"motors": [...]}); null when it names nothing. */
export function featureNames(
  feature: { names?: unknown } | undefined,
): string[] | null {
  const names = feature?.names;
  const list = Array.isArray(names)
    ? names
    : names && typeof names === "object"
      ? Object.values(names).flatMap((group) =>
          Array.isArray(group) ? group : [],
        )
      : [];
  return list.length > 0 && list.every((name) => typeof name === "string")
    ? (list as string[])
    : null;
}

const bare = (name: string) => name.replace(/\.pos$/, "");

/**
 * Why a state of `width` values with these names is not the profile's state
 * (the view reads it by column, so another layout would be drawn as a wrong
 * posture), or null when it is. Without names only the width is checked.
 */
export function stateMismatch(
  profile: RobotViewProfile,
  names: string[] | null,
  width: number,
): string | null {
  const short = `observation.state가 ${profile.label} 로봇의 ${profile.state_dim}개 값과 맞지 않아 그릴 수 없습니다.`;
  if (width < profile.state_dim) return short;
  if (!names || !profile.state_names) return null;
  if (names.length < profile.state_dim) return short;
  const at = profile.state_names.findIndex(
    (expected, column) => expected !== null && bare(names[column]) !== expected,
  );
  return at < 0
    ? null
    : `observation.state의 ${at + 1}번째 값 이름이 ${names[at]}인데, ${profile.label} 로봇 프로필은 그 자리에서 ${profile.state_names[at]} 값을 읽습니다. 값 구성이 달라 그릴 수 없습니다.`;
}

const POSE_PARTS = ["x", "y", "z", "wx", "wy", "wz"] as const;

/**
 * Per side the six action columns of the hand pose the profile's
 * action_poses name (x, y, z, wx, wy, wz); null when the profile has none or
 * the action does not name them all.
 */
export function actionPoseColumns(
  profile: RobotViewProfile,
  names: string[] | null,
): Record<string, { link: string; columns: number[] }> | null {
  const poses = Object.entries(profile.action_poses ?? {});
  if (!names || poses.length === 0) return null;
  const found: Record<string, { link: string; columns: number[] }> = {};
  for (const [side, { link, name }] of poses) {
    const columns = POSE_PARTS.map((part) => names.indexOf(`${name}.${part}`));
    if (columns.some((column) => column < 0)) return null;
    found[side] = { link, columns };
  }
  return found;
}

/**
 * Where a point fixed to a link is when the link has this pose in the base
 * frame: `pose` = x, y, z (m) and a rotation vector (rad), `point` in the
 * link's frame.
 */
export function posePoint(pose: number[], point: number[]): number[] {
  const [x, y, z, wx, wy, wz] = pose;
  const angle = Math.hypot(wx, wy, wz);
  if (angle < 1e-12) return [x + point[0], y + point[1], z + point[2]];
  const k = [wx / angle, wy / angle, wz / angle];
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const dot = k[0] * point[0] + k[1] * point[1] + k[2] * point[2];
  const cross = [
    k[1] * point[2] - k[2] * point[1],
    k[2] * point[0] - k[0] * point[2],
    k[0] * point[1] - k[1] * point[0],
  ];
  // Rodrigues: p cos + (k x p) sin + k (k . p)(1 - cos)
  return [x, y, z].map(
    (origin, i) =>
      origin + point[i] * cos + cross[i] * sin + k[i] * dot * (1 - cos),
  );
}

/** The torso and head one episode is drawn with. */
export type RobotViewAngles = {
  torso_deg: number[];
  head_deg: number[];
  /** where the torso comes from: the state itself (the angles here are then
   *  only drawn until the first frame), typed for the calibration, the
   *  profile's view posture, or the profile's calibration default (a profile
   *  without a view posture) */
  torso: "state" | "calibration" | "view" | "default";
};

/**
 * The head is the calibration's (the head camera was fitted at it), without one
 * the profile's. The torso is the calibration's only when one was typed for it:
 * a calibration run with the profile's default torso was not told how the robot
 * stood, and that default may differ from the posture of the recordings; the
 * profile's view posture is drawn instead. Where the state has no torso,
 * recordings made in another posture are drawn a few cm off in chest height. A
 * profile whose state has the torso and the head is drawn from the state.
 */
export function viewAngles(
  view: RobotDatasetView,
  profile: RobotViewProfile,
): RobotViewAngles {
  const joints = stateJoints(profile);
  const body = [...profile.torso_joints, ...profile.head_joints];
  if (body.length > 0 && body.every((name) => name in joints))
    return {
      torso_deg: profile.default_torso_deg,
      head_deg: profile.default_head_deg,
      torso: "state",
    };
  const angles = view.calibration?.angles;
  const typed =
    angles !== undefined &&
    (angles.torso_deg.length !== profile.default_torso_deg.length ||
      angles.torso_deg.some(
        (value, i) => Math.abs(value - profile.default_torso_deg[i]) > 1e-6,
      ));
  const head_deg = angles?.head_deg ?? profile.default_head_deg;
  if (typed)
    return { torso_deg: angles.torso_deg, head_deg, torso: "calibration" };
  return profile.view_torso_deg
    ? { torso_deg: profile.view_torso_deg, head_deg, torso: "view" }
    : { torso_deg: profile.default_torso_deg, head_deg, torso: "default" };
}

export function getRobotDatasetView(datasetId: string, episodeIndex: number) {
  const query = new URLSearchParams({
    dataset_id: datasetId,
    episode_index: String(episodeIndex),
  });
  return requestJson<RobotDatasetView>(`${BASE}/dataset-view?${query}`);
}

export function getRobotViewProfile(robotProfileId: string) {
  return requestJson<RobotViewProfile>(
    `${BASE}/profiles/${encodeURIComponent(robotProfileId)}/view`,
  );
}

/** Folder the profile's URDF, meshes and camera models are served from. */
export function robotAssetBase(robotProfileId: string): string {
  return `${BASE}/profiles/${encodeURIComponent(robotProfileId)}/assets/`;
}
