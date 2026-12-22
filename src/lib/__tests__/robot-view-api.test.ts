import { describe, expect, test } from "bun:test";
import {
  actionPoseColumns,
  cameraPlaceNote,
  featureNames,
  posePoint,
  roleVideos,
  stateJoints,
  stateMismatch,
  viewAngles,
  viewCameras,
  type RobotDatasetView,
  type RobotViewCamera,
  type RobotViewProfile,
} from "../robot-view-api";

const mount = (link: string, side: string | null = null) => ({
  link,
  width: 640,
  height: 480,
  fx: 390,
  fy: 390,
  cx: 320,
  cy: 240,
  R_link_cam: [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ],
  t_link_cam_m: [0, 0, 0],
  side,
});

const profile = {
  id: "toy",
  label: "Toy",
  state_dim: 16,
  arm_joints: Object.fromEntries([
    ...[0, 1, 2, 3, 4, 5, 6].map((i) => [`right_arm_${i}`, i]),
    ...[0, 1, 2, 3, 4, 5, 6].map((i) => [`left_arm_${i}`, 7 + i]),
  ]),
  gripper_columns: { right: 14, left: 15 },
  torso_joints: [0, 1, 2, 3, 4, 5].map((i) => `torso_${i}`),
  head_joints: ["head_0", "head_1"],
  default_torso_deg: [0, -30, 68, -15, 0, 10],
  default_head_deg: [0, 49],
  view_torso_deg: [-0.1, -25, 58, -10, 0, 0],
  roles: {
    head: { link: "head", side: null },
    left_wrist: { link: "ee_left", side: "left" },
    right_wrist: { link: "ee_right", side: "right" },
  },
  role_name_patterns: {
    head: ["front", "head"],
    left_wrist: ["left"],
    right_wrist: ["right"],
  },
  default_cameras: {
    head: mount("head"),
    left_wrist: mount("ee_left", "left"),
    right_wrist: mount("ee_right", "right"),
  },
} as unknown as RobotViewProfile;

const view = (
  calibration: RobotDatasetView["calibration"] = null,
): RobotDatasetView => ({
  dataset_id: "d",
  episode_index: 0,
  robot_profile_id: "toy",
  calibration,
  via: [],
  reason: null,
});

const KEYS = [
  "observation.images.front",
  "observation.images.right",
  "observation.images.left",
];

describe("the cameras the 3D view draws", () => {
  test("a calibration's cameras are used as they are", () => {
    const fitted: Record<string, RobotViewCamera> = {
      head: { ...mount("head"), video_key: KEYS[0], t_link_cam_m: [1, 2, 3] },
    };
    const seen = viewCameras(
      view({
        id: "c",
        dataset_id: "d",
        dataset_name: "d",
        episode_index: 0,
        finished_at: null,
        angles: { torso_deg: [], head_deg: [] },
        cameras: fitted,
      }),
      profile,
      KEYS,
    );
    expect(seen).toEqual({ cameras: fitted, calibrated: true });
  });

  test("without one the profile's mounts go on the videos their names match", () => {
    const seen = viewCameras(view(), profile, KEYS);
    expect(seen.calibrated).toBe(false);
    expect(
      Object.fromEntries(
        Object.entries(seen.cameras).map(([role, camera]) => [
          role,
          [camera.video_key, camera.link, camera.side],
        ]),
      ),
    ).toEqual({
      head: [KEYS[0], "head", null],
      left_wrist: [KEYS[2], "ee_left", "left"],
      right_wrist: [KEYS[1], "ee_right", "right"],
    });
  });

  test("a video no role's name matches gets no camera", () => {
    const seen = viewCameras(view(), profile, [
      KEYS[0],
      "observation.images.side",
    ]);
    expect(Object.keys(seen.cameras)).toEqual(["head"]);
    expect(roleVideos(profile, ["observation.images.side"])).toEqual({
      head: null,
      left_wrist: null,
      right_wrist: null,
    });
  });

  test("a video of another aspect ratio than the mount's camera gets none", () => {
    const seen = viewCameras(view(), profile, KEYS, {
      [KEYS[0]]: [1280, 960], // 4:3 as the 640x480 mount
      [KEYS[1]]: [1280, 720],
      // KEYS[2]: size not known
    });
    expect(Object.keys(seen.cameras)).toEqual(["head", "left_wrist"]);
  });

  test("a robot without calibrations: the mounts its profile has for the view", () => {
    // no calibration roles, only mounts (the whole-body robot)
    const viewOnly = { ...profile, roles: {} };
    expect(roleVideos(viewOnly, KEYS)).toEqual({
      head: KEYS[0],
      left_wrist: KEYS[2],
      right_wrist: KEYS[1],
    });
    const seen = viewCameras(view(), viewOnly, KEYS);
    expect(seen.calibrated).toBe(false);
    expect(
      Object.entries(seen.cameras).map(([role, camera]) => [
        role,
        camera.video_key,
      ]),
    ).toEqual([
      ["head", KEYS[0]],
      ["left_wrist", KEYS[2]],
      ["right_wrist", KEYS[1]],
    ]);
    // a profile with roles maps the same videos, roles in their own order
    expect(roleVideos(profile, KEYS)).toEqual(roleVideos(viewOnly, KEYS));
    expect(Object.keys(roleVideos(profile, KEYS))).toEqual([
      "head",
      "left_wrist",
      "right_wrist",
    ]);
    // neither roles nor mounts: nothing to draw
    expect(roleVideos({ ...viewOnly, default_cameras: {} }, KEYS)).toEqual({});
  });

  test("a backend without default mounts, or no profile, draws no camera", () => {
    const older = { ...profile, default_cameras: undefined };
    expect(viewCameras(view(), older, KEYS)).toEqual({
      cameras: {},
      calibrated: false,
    });
    expect(viewCameras(view(), null, KEYS)).toEqual({
      cameras: {},
      calibrated: false,
    });
  });
});

describe("what the panel says about where the cameras stand", () => {
  const calibrated = (viewMountRoles?: string[]) =>
    view({
      id: "3c1f0a27-0000-4000-8000-000000000000",
      dataset_id: "d",
      dataset_name: "recording",
      episode_index: 0,
      finished_at: "2026-03-01T05:06:07Z",
      angles: { torso_deg: [], head_deg: [] },
      cameras: {},
      ...(viewMountRoles ? { view_mount_roles: viewMountRoles } : {}),
    });
  const atMounts = {
    ...profile,
    view_mount_roles: ["left_wrist", "right_wrist"],
  };

  test("a calibration: its id and day, and the source a merged episode came from", () => {
    expect(cameraPlaceNote(profile, calibrated(), 3, true)).toBe(
      "카메라 위치: 캘리브레이션 3c1f0a27 (2026-03-01) ·",
    );
    const merged = {
      ...calibrated(),
      via: [
        { dataset_id: "m", dataset_name: "merge", episode_index: 7 },
        { dataset_id: "d", dataset_name: "recording", episode_index: 1 },
      ],
    };
    expect(cameraPlaceNote(profile, merged, 3, true)).toBe(
      "카메라 위치: 원본 recording 에피소드 1의 캘리브레이션 3c1f0a27 (2026-03-01) ·",
    );
  });

  test("wrists the backend drew at the profile's mount are named; without that list none is", () => {
    expect(
      cameraPlaceNote(
        atMounts,
        calibrated(["left_wrist", "right_wrist"]),
        3,
        true,
      ),
    ).toBe(
      "카메라 위치: 캘리브레이션 3c1f0a27 (2026-03-01), 손목 카메라는 설계 도면의 장착 자리 ·",
    );
    // what counts is what the backend did with this calibration, not the profile
    expect(cameraPlaceNote(atMounts, calibrated(), 3, true)).not.toContain(
      "설계 도면",
    );
    expect(cameraPlaceNote(atMounts, calibrated([]), 3, true)).not.toContain(
      "설계 도면",
    );
    expect(
      cameraPlaceNote(atMounts, calibrated(["head"]), 3, true),
    ).not.toContain("설계 도면");
  });

  test("without a calibration: a calibration is only advised where it would move the cameras", () => {
    // cameras at the profile's start poses, a few cm off: a calibration lines the videos up
    const fitStarts = cameraPlaceNote(profile, view(), 3, true);
    expect(fitStarts).toContain("몇 cm 어긋나");
    expect(fitStarts).toContain(
      "정확히 맞추려면 영역 분할 화면에서 캘리브레이션을 실행합니다.",
    );
    // wrists at the design mount: a calibration leaves them there and refits the head alone
    const design = cameraPlaceNote(atMounts, view(), 3, true);
    expect(design).toContain("설계 도면의 장착 자리");
    expect(design).toContain("머리 카메라만 맞춘 자리로 바뀌고");
    expect(design).not.toContain("몇 cm");
    expect(design).not.toContain("정확히 맞추려면");
    // a video that got no camera is still pointed to
    expect(cameraPlaceNote(atMounts, view(), 2, false)).toBe(
      design + " 기본 위치에 그리지 못한 영상은 위쪽 영상 칸에서 봅니다.",
    );
    expect(cameraPlaceNote(atMounts, view(), 3, null)).toBe(design);
  });

  test("a robot no calibration can be run with, and one with nothing to draw", () => {
    const viewOnly = { ...profile, roles: {} };
    const fitted = cameraPlaceNote(viewOnly, view(), 3, true);
    expect(fitted).toContain("녹화 영상 한 편으로 맞춘 값");
    expect(fitted).toContain("캘리브레이션을 실행할 수 없고");
    expect(cameraPlaceNote(profile, view(), 0, false)).toContain(
      "카메라 시야를 그리지 않습니다",
    );
    for (const none of [{}, undefined])
      expect(
        cameraPlaceNote(
          { ...viewOnly, default_cameras: none },
          view(),
          0,
          false,
        ),
      ).toContain("카메라 장착 위치가 등록돼 있지 않아");
  });
});

describe("the torso and head the 3D view draws", () => {
  const calibrated = (torso_deg: number[], head_deg: number[]) =>
    view({
      id: "c",
      dataset_id: "d",
      dataset_name: "d",
      episode_index: 0,
      finished_at: null,
      angles: { torso_deg, head_deg },
      cameras: {},
    });

  test("without a calibration: the profile's view posture and head", () => {
    expect(viewAngles(view(), profile)).toEqual({
      torso_deg: [-0.1, -25, 58, -10, 0, 0],
      head_deg: [0, 49],
      torso: "view",
    });
  });

  test("a calibration run with the default torso: the view posture, its own head", () => {
    expect(
      viewAngles(calibrated([0, -30, 68, -15, 0, 10], [5, 40]), profile),
    ).toEqual({
      torso_deg: [-0.1, -25, 58, -10, 0, 0],
      head_deg: [5, 40],
      torso: "view",
    });
  });

  test("a torso typed for the calibration is drawn as typed", () => {
    for (const typed of [
      [0, -30, 68, -15, 0, 0],
      [0, -30, 68, -15, 0],
    ])
      expect(viewAngles(calibrated(typed, [0, 49]), profile)).toEqual({
        torso_deg: typed,
        head_deg: [0, 49],
        torso: "calibration",
      });
  });

  test("a backend or profile that names no view posture: the calibration default", () => {
    expect(viewAngles(view(), { ...profile, view_torso_deg: null }).torso).toBe(
      "default",
    );
    const older = { ...profile, view_torso_deg: undefined };
    expect(viewAngles(view(), older)).toEqual({
      torso_deg: [0, -30, 68, -15, 0, 10],
      head_deg: [0, 49],
      torso: "default",
    });
    expect(
      viewAngles(calibrated([0, -30, 68, -15, 0, 10], [5, 40]), older),
    ).toEqual({
      torso_deg: [0, -30, 68, -15, 0, 10],
      head_deg: [5, 40],
      torso: "default",
    });
  });
});

// A whole-body recording's layout: torso, both arms, head, grippers.
const WHOLE_BODY = [
  ...[0, 1, 2, 3, 4, 5].map((i) => `torso_${i}`),
  ...[0, 1, 2, 3, 4, 5, 6].map((i) => `right_arm_${i}`),
  ...[0, 1, 2, 3, 4, 5, 6].map((i) => `left_arm_${i}`),
  "head_0",
  "head_1",
  "right_gripper_0",
  "left_gripper_0",
];
const ARMS_ONLY = [
  ...[0, 1, 2, 3, 4, 5, 6].map((i) => `right_arm_${i}`),
  ...[0, 1, 2, 3, 4, 5, 6].map((i) => `left_arm_${i}`),
  "right_gripper_0",
  "left_gripper_0",
];
const wholeBody = {
  ...profile,
  id: "whole",
  label: "Whole",
  state_dim: 24,
  arm_joints: Object.fromEntries(
    WHOLE_BODY.slice(6, 20).map((name, i) => [name, 6 + i]),
  ),
  state_joints: Object.fromEntries(
    WHOLE_BODY.slice(0, 22).map((name, i) => [name, i]),
  ),
  state_names: WHOLE_BODY,
  gripper_columns: { right: 22, left: 23 },
  default_torso_deg: [0, 45, -80, 45, 0, 0],
  default_head_deg: [0, 30],
  view_torso_deg: null,
  action_poses: {
    right: { link: "link_right_arm_6", name: "right_ee" },
    left: { link: "link_left_arm_6", name: "left_ee" },
  },
} as unknown as RobotViewProfile;
const armsOnly = {
  ...profile,
  state_names: ARMS_ONLY,
} as unknown as RobotViewProfile;

describe("the state the 3D view reads by column", () => {
  test("names as info.json has them, the older grouped form too", () => {
    expect(featureNames({ names: ["a", "b"] })).toEqual(["a", "b"]);
    expect(featureNames({ names: { motors: ["a", "b"] } })).toEqual(["a", "b"]);
    for (const none of [
      undefined,
      {},
      { names: null },
      { names: [] },
      { names: ["a", 1] },
      { names: { axes: "xyz" } },
    ])
      expect(featureNames(none)).toBeNull();
  });

  test("the recordings' own names fit their profile, with or without .pos", () => {
    expect(stateMismatch(armsOnly, ARMS_ONLY, 16)).toBeNull();
    expect(
      stateMismatch(
        wholeBody,
        WHOLE_BODY.map((name) => `${name}.pos`),
        24,
      ),
    ).toBeNull();
    // more values after the profile's own (force sensors) are not read
    expect(
      stateMismatch(armsOnly, [...ARMS_ONLY, "right_ft.fx", "right_ft.fy"], 18),
    ).toBeNull();
  });

  test("a state of another layout is refused, not drawn as a wrong posture", () => {
    // a whole-body state read with the arms-only profile: its first value is the torso
    const wrong = stateMismatch(
      armsOnly,
      WHOLE_BODY.map((name) => `${name}.pos`),
      24,
    );
    expect(wrong).toContain("1번째 값 이름이 torso_0.pos");
    expect(wrong).toContain("right_arm_0 값을 읽습니다");
    expect(stateMismatch(wholeBody, ARMS_ONLY, 16)).toContain("24개 값");
    expect(stateMismatch(armsOnly, ARMS_ONLY.slice(7), 9)).toContain("16개 값");
    // names shorter than the values they should name
    expect(stateMismatch(armsOnly, ARMS_ONLY.slice(0, 8), 16)).toContain(
      "16개 값",
    );
    // a velocity is not the position of the same joint
    expect(
      stateMismatch(
        armsOnly,
        ARMS_ONLY.map((name) => `${name}.vel`),
        16,
      ),
    ).toContain("1번째 값 이름이 right_arm_0.vel");
  });

  test("without names, or with a backend that sends none, only the width is checked", () => {
    expect(stateMismatch(armsOnly, null, 16)).toBeNull();
    expect(stateMismatch(armsOnly, null, 15)).toContain("16개 값");
    expect(stateMismatch(profile, WHOLE_BODY, 24)).toBeNull(); // no state_names
  });

  test("the joints the state drives: the arms, and torso and head when it has them", () => {
    expect(Object.keys(stateJoints(profile))).toHaveLength(14);
    expect(stateJoints(wholeBody).torso_0).toBe(0);
    expect(stateJoints(wholeBody).head_1).toBe(21);
    expect(viewAngles(view(), wholeBody)).toEqual({
      torso_deg: [0, 45, -80, 45, 0, 0],
      head_deg: [0, 30],
      torso: "state",
    });
    // the arms-only profile still draws its view posture
    expect(viewAngles(view(), armsOnly).torso).toBe("view");
    // a state with only part of the torso and head does not drive them
    const withoutOneHead = Object.fromEntries(
      Object.entries(stateJoints(wholeBody)).filter(
        ([name]) => name !== "head_1",
      ),
    );
    expect(
      viewAngles(view(), { ...wholeBody, state_joints: withoutOneHead }).torso,
    ).toBe("default");
    // nor does a robot that has neither
    expect(
      viewAngles(view(), {
        ...wholeBody,
        torso_joints: [],
        head_joints: [],
        default_torso_deg: [],
        default_head_deg: [],
      }).torso,
    ).toBe("default");
  });

  test("a column the profile does not read may have any name", () => {
    const sparse = {
      ...armsOnly,
      state_names: [...ARMS_ONLY.slice(0, 14), null, null],
    } as unknown as RobotViewProfile;
    expect(
      stateMismatch(sparse, [...ARMS_ONLY.slice(0, 14), "x", "y"], 16),
    ).toBeNull();
    expect(
      stateMismatch(sparse, ["x", ...ARMS_ONLY.slice(1, 14), "x", "y"], 16),
    ).toContain("1번째 값 이름이 x");
  });
});

describe("an action that commands hand poses", () => {
  const ACTION = [
    ...["torso", "right", "left"].flatMap((part) =>
      ["x", "y", "z", "wx", "wy", "wz"].map((axis) => `${part}_ee.${axis}`),
    ),
    "head_0.pos",
    "right_gripper_0.pos",
  ];

  test("its columns are found by name", () => {
    expect(actionPoseColumns(wholeBody, ACTION)).toEqual({
      right: { link: "link_right_arm_6", columns: [6, 7, 8, 9, 10, 11] },
      left: { link: "link_left_arm_6", columns: [12, 13, 14, 15, 16, 17] },
    });
    const moved = [...ACTION.slice(12, 18), ...ACTION.slice(0, 12)];
    expect(actionPoseColumns(wholeBody, moved)?.left.columns).toEqual([
      0, 1, 2, 3, 4, 5,
    ]);
  });

  test("a joint action, a pose that is not whole, or no names: none", () => {
    expect(actionPoseColumns(wholeBody, ARMS_ONLY)).toBeNull();
    expect(
      actionPoseColumns(
        wholeBody,
        ACTION.filter((name) => name !== "left_ee.wz"),
      ),
    ).toBeNull();
    expect(actionPoseColumns(wholeBody, null)).toBeNull();
    expect(actionPoseColumns(profile, ACTION)).toBeNull(); // a profile of joint actions
  });

  test("a point fixed to the link is where the commanded pose puts it", () => {
    // two frames of a whole-body action; expected by scipy's
    // Rotation.from_rotvec(pose[3:]).apply(point) + pose[:3]
    const point = [0.01, -0.02, -0.15];
    const cases: [number[], number[]][] = [
      [
        [
          0.470154375, -0.415931553, 0.982025862, 0.243969604, -1.703918457,
          0.232522115,
        ],
        [0.616418855, -0.391604189, 1.013883064],
      ],
      [
        [
          0.533302009, 0.298395902, 1.316375375, 0.199399009, -2.134493589,
          -1.231953621,
        ],
        [0.612947274, 0.175528845, 1.355876235],
      ],
    ];
    for (const [pose, expected] of cases)
      posePoint(pose, point).forEach((value, i) =>
        expect(value).toBeCloseTo(expected[i], 8),
      );
    // no rotation: only moved
    expect(posePoint([1, 2, 3, 0, 0, 0], point)).toEqual([1.01, 1.98, 2.85]);
    // a very small turn is still a turn (1e-6 rad about z moves x = 1 by 1e-6 in y)
    const small = posePoint([0, 0, 0, 0, 0, 1e-6], [1, 0, 0]);
    expect(small[0]).toBeCloseTo(1, 11);
    expect(small[1]).toBeCloseTo(1e-6, 11);
    expect(small[1]).toBeGreaterThan(0.99e-6);
    // half a turn about z
    posePoint([0, 0, 0, 0, 0, Math.PI], [1, 2, 3]).forEach((value, i) =>
      expect(value).toBeCloseTo([-1, -2, 3][i], 12),
    );
  });
});
