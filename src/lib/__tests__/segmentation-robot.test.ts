import { describe, expect, test } from "bun:test";

import type {
  RobotBodyCalibration,
  RobotBodyProfile,
} from "../segmentation-api";
import {
  activeCalibration,
  calibrationScoreText,
  cameraRoles,
  defaultAngles,
  pickCalibration,
  robotTargets,
  sameAngles,
  sameRobotRef,
} from "../segmentation-robot";

const profile: RobotBodyProfile = {
  id: "rby1m-v1.2-high-speed",
  label: "RB-Y1 M v1.2 고속 그리퍼",
  state_dim: 16,
  roles: ["head", "left_wrist", "right_wrist"],
  default_torso_deg: [0, -29.75, 67.57, -15.38, 0, 10],
  default_head_deg: [0, 49],
  role_name_patterns: {
    head: ["front", "head", "top"],
    left_wrist: ["left"],
    right_wrist: ["right"],
  },
  role_sizes: {
    head: [640, 480],
    left_wrist: [480, 640],
    right_wrist: [480, 640],
  },
};

const READY = {
  torso_deg: profile.default_torso_deg,
  head_deg: profile.default_head_deg,
};

function calibration(
  over: Partial<RobotBodyCalibration>,
): RobotBodyCalibration {
  return {
    id: "cal",
    profile_id: "user",
    dataset_id: "ds-a",
    dataset_name: "A",
    dataset_fingerprint: null,
    robot_profile_id: profile.id,
    angles: { torso_deg: [...READY.torso_deg], head_deg: [...READY.head_deg] },
    cameras: {
      head: "observation.images.front",
      left_wrist: "observation.images.left",
      right_wrist: "observation.images.right",
    },
    status: "succeeded",
    scores: {
      head_iou_moved: 0.43,
      left_wrist_iou_other_arm: 0.76,
      right_wrist_iou_other_arm: 0.6,
    },
    record_sha256: "e".repeat(64),
    error: null,
    created_at: "2026-10-07T05:00:00Z",
    finished_at: "2026-10-07T05:04:00Z",
    job_status: "succeeded",
    ...over,
  };
}

describe("robot body switch", () => {
  test("angles compare numerically and robot refs by all three fields", () => {
    expect(sameAngles([0, 49], [0, 49.0000001])).toBe(true);
    expect(sameAngles([0, 49], [0, 50])).toBe(false);
    expect(sameAngles(null, [0])).toBe(false);
    const ref = {
      profile_id: profile.id,
      role: "head" as const,
      calibration_id: "c1",
    };
    expect(sameRobotRef(ref, { ...ref })).toBe(true);
    expect(sameRobotRef(ref, { ...ref, calibration_id: "c2" })).toBe(false);
    expect(sameRobotRef(null, null)).toBe(true);
    expect(sameRobotRef(ref, null)).toBe(false);
  });

  test("the recording pose starts from the dataset's latest finished calibration, else READY", () => {
    expect(defaultAngles([], profile)).toEqual({
      torso_deg: profile.default_torso_deg,
      head_deg: profile.default_head_deg,
    });
    const older = calibration({
      id: "old",
      created_at: "2026-10-06T00:00:00Z",
      angles: { torso_deg: [1, 2, 3, 4, 5, 6], head_deg: [7, 8] },
    });
    const newer = calibration({
      id: "new",
      created_at: "2026-10-07T00:00:00Z",
      angles: { torso_deg: [9, 9, 9, 9, 9, 9], head_deg: [1, 1] },
    });
    const failed = calibration({
      id: "bad",
      status: "failed",
      created_at: "2026-10-08T00:00:00Z",
      angles: { torso_deg: [0, 0, 0, 0, 0, 0], head_deg: [0, 0] },
    });
    expect(defaultAngles([older, failed, newer], profile)).toEqual({
      torso_deg: [9, 9, 9, 9, 9, 9],
      head_deg: [1, 1],
    });
  });

  test("camera names decide roles; unrecognised cameras are listed as skipped", () => {
    const { roles, skipped } = cameraRoles(
      [
        "observation.images.front",
        "observation.images.left",
        "observation.images.right",
        "observation.images.cam_top2",
      ],
      profile,
    );
    expect(roles).toEqual({
      "observation.images.front": "head",
      "observation.images.left": "left_wrist",
      "observation.images.right": "right_wrist",
    });
    expect(skipped).toEqual(["observation.images.cam_top2"]);
    expect(cameraRoles(["x"], null)).toEqual({ roles: {}, skipped: ["x"] });
  });

  test("the calibration for the pose: this dataset first, then another dataset's; none when angles differ", () => {
    const mineOld = calibration({
      id: "m1",
      created_at: "2026-10-06T00:00:00Z",
    });
    const mineNew = calibration({
      id: "m2",
      created_at: "2026-10-07T00:00:00Z",
    });
    const other = calibration({
      id: "o1",
      dataset_id: "ds-b",
      created_at: "2026-10-08T00:00:00Z",
    });
    expect(
      pickCalibration(
        [mineOld, mineNew],
        [other],
        profile.id,
        READY.torso_deg,
        READY.head_deg,
      )?.id,
    ).toBe("m2");
    expect(
      pickCalibration([], [other], profile.id, READY.torso_deg, READY.head_deg)
        ?.id,
    ).toBe("o1");
    expect(
      pickCalibration(
        [mineNew],
        [other],
        profile.id,
        [0, 0, 0, 0, 0, 0],
        READY.head_deg,
      ),
    ).toBeNull();
    expect(
      pickCalibration(
        [calibration({ status: "running" })],
        [],
        profile.id,
        READY.torso_deg,
        READY.head_deg,
      ),
    ).toBeNull();
    expect(
      pickCalibration(
        [mineNew],
        [],
        "other-robot",
        READY.torso_deg,
        READY.head_deg,
      ),
    ).toBeNull();
  });

  test("a queued or running calibration of this dataset is followed", () => {
    expect(activeCalibration([calibration({})])).toBeNull();
    expect(
      activeCalibration([
        calibration({ id: "r", status: "running", job_status: "running" }),
      ])?.id,
    ).toBe("r");
    expect(
      activeCalibration([
        calibration({ id: "q", status: "running", job_status: "queued" }),
      ])?.id,
    ).toBe("q");
  });

  test("every camera with a role gets the robot object of the calibration, skipping roles it lacks", () => {
    const { roles } = cameraRoles(
      [
        "observation.images.front",
        "observation.images.left",
        "observation.images.right",
      ],
      profile,
    );
    const noRight = calibration({
      id: "c",
      cameras: {
        head: "observation.images.front",
        left_wrist: "observation.images.left",
        right_wrist: null,
      },
    });
    expect(robotTargets(roles, noRight)).toEqual({
      "observation.images.front": {
        profile_id: profile.id,
        role: "head",
        calibration_id: "c",
      },
      "observation.images.left": {
        profile_id: profile.id,
        role: "left_wrist",
        calibration_id: "c",
      },
    });
    expect(calibrationScoreText(noRight)).toBe(
      "IoU 머리 0.43 · 좌 0.76 · 우 0.60",
    );
    expect(calibrationScoreText(calibration({ scores: null }))).toBe("");
    expect(
      calibrationScoreText(
        calibration({
          scores: {
            head_iou_moved: 0.43,
            head_body_kept: 0.25,
            head_body_consistent: 0,
          },
        }),
      ),
    ).toBe(
      "IoU 머리 0.43 · 몸통 25% 보임 · 에피소드마다 머리 자세가 달라 보임",
    );
  });
});
