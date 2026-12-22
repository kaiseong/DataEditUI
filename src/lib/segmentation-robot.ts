/**
 * Robot body (state-driven) masks as one dataset-level switch.
 *
 * The bar above the camera editors owns the robot settings; these helpers hold
 * the decisions it makes so they can be tested without a browser.
 */
import type {
  RobotBodyCalibration,
  RobotBodyProfile,
  RobotBodyRef,
  RobotBodyRole,
} from "./segmentation-api";
import { defaultRobotCameras } from "./segmentation-draft";

/** Dataset-level robot body settings; `enabled: null` follows the saved objects. */
export type RobotBodySettings = {
  enabled: boolean | null;
  torso_deg: number[] | null;
  head_deg: number[] | null;
};

export function emptyRobotBodySettings(): RobotBodySettings {
  return { enabled: null, torso_deg: null, head_deg: null };
}

export const ROBOT_ROLE_LABELS: Record<RobotBodyRole, string> = {
  head: "머리",
  left_wrist: "왼쪽 손목",
  right_wrist: "오른쪽 손목",
};

export function sameAngles(
  left: number[] | null | undefined,
  right: number[] | null | undefined,
): boolean {
  return (
    !!left &&
    !!right &&
    left.length === right.length &&
    left.every((value, index) => Math.abs(value - right[index]) < 1e-6)
  );
}

export function sameRobotRef(
  left: RobotBodyRef | null | undefined,
  right: RobotBodyRef | null | undefined,
): boolean {
  if (!left || !right) return !left && !right;
  return (
    left.profile_id === right.profile_id &&
    left.role === right.role &&
    left.calibration_id === right.calibration_id
  );
}

function newestFirst(items: RobotBodyCalibration[]): RobotBodyCalibration[] {
  return [...items].sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/** The angles to start from: the dataset's latest finished calibration, else READY. */
export function defaultAngles(
  calibrations: RobotBodyCalibration[],
  profile: RobotBodyProfile | null,
): { torso_deg: number[]; head_deg: number[] } {
  const latest = newestFirst(calibrations).find(
    (item) => item.status === "succeeded",
  );
  if (latest)
    return {
      torso_deg: [...latest.angles.torso_deg],
      head_deg: [...latest.angles.head_deg],
    };
  return {
    torso_deg: [...(profile?.default_torso_deg ?? [])],
    head_deg: [...(profile?.default_head_deg ?? [])],
  };
}

/** Which camera plays which role (first match per role) and which cameras are left out. */
export function cameraRoles(
  videoKeys: string[],
  profile: RobotBodyProfile | null,
): { roles: Record<string, RobotBodyRole>; skipped: string[] } {
  const byRole = defaultRobotCameras(videoKeys, profile);
  const roles: Record<string, RobotBodyRole> = {};
  for (const [role, key] of Object.entries(byRole))
    if (key) roles[key] = role as RobotBodyRole;
  return {
    roles,
    skipped: videoKeys.filter((key) => !(key in roles)),
  };
}

/**
 * The finished calibration for these angles: this dataset's newest first, then
 * another dataset's of the same robot profile. Null when none matches.
 */
export function pickCalibration(
  mine: RobotBodyCalibration[],
  others: RobotBodyCalibration[],
  robotProfileId: string | null,
  torso: number[],
  head: number[],
): RobotBodyCalibration | null {
  const matches = (item: RobotBodyCalibration) =>
    item.status === "succeeded" &&
    (!robotProfileId || item.robot_profile_id === robotProfileId) &&
    sameAngles(item.angles.torso_deg, torso) &&
    sameAngles(item.angles.head_deg, head);
  return (
    newestFirst(mine).find(matches) ?? newestFirst(others).find(matches) ?? null
  );
}

/** A calibration of this dataset still queued or running, newest first. */
export function activeCalibration(
  mine: RobotBodyCalibration[],
): RobotBodyCalibration | null {
  return (
    newestFirst(mine).find(
      (item) =>
        item.status === "running" ||
        item.job_status === "queued" ||
        item.job_status === "running",
    ) ?? null
  );
}

/** The robot object every camera should carry for this calibration (none for a role it lacks). */
export function robotTargets(
  roles: Record<string, RobotBodyRole>,
  calibration: RobotBodyCalibration,
): Record<string, RobotBodyRef> {
  const targets: Record<string, RobotBodyRef> = {};
  for (const [key, role] of Object.entries(roles)) {
    if (!calibration.cameras[role]) continue;
    targets[key] = {
      profile_id: calibration.robot_profile_id,
      role,
      calibration_id: calibration.id,
    };
  }
  return targets;
}

export function calibrationScoreText(item: RobotBodyCalibration): string {
  const scores = item.scores ?? {};
  const parts: string[] = [];
  if (typeof scores.head_iou_moved === "number")
    parts.push(`머리 ${scores.head_iou_moved.toFixed(2)}`);
  const body: string[] = [];
  if (typeof scores.head_body_kept === "number")
    body.push(`몸통 ${Math.round(scores.head_body_kept * 100)}% 보임`);
  if (scores.head_body_consistent === 0)
    body.push("에피소드마다 머리 자세가 달라 보임");
  for (const side of ["left_wrist", "right_wrist"] as const) {
    const value = scores[`${side}_iou_other_arm`];
    if (typeof value === "number")
      parts.push(`${side === "left_wrist" ? "좌" : "우"} ${value.toFixed(2)}`);
  }
  const text = [parts.length ? `IoU ${parts.join(" · ")}` : "", ...body];
  return text.filter(Boolean).join(" · ");
}
