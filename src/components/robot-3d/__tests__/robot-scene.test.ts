import { describe, expect, test } from "bun:test";
import * as THREE from "three";
import {
  DRAW,
  drawBodyFirst,
  pictureOrder,
  seenFromLens,
} from "@/components/robot-3d/robot-scene";

const ARMS = 0; // the arms' meshes keep the default order

describe("what a camera picture hides (draw order)", () => {
  test("grid, head backdrop, body, screens, arms: in that order", () => {
    const order = [
      DRAW.grid,
      DRAW.headBackdrop,
      DRAW.body,
      DRAW.screen.head,
      DRAW.screen.wrist,
      ARMS,
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(new Set(order).size).toBe(order.length);
  });

  test("the head picture comes after the body from the lens' side, before it from behind", () => {
    expect(pictureOrder("head", true)).toBe(DRAW.screen.head);
    expect(pictureOrder("head", false)).toBe(DRAW.headBackdrop);
  });

  test("a wrist picture comes after the body and the head's from every side", () => {
    for (const role of ["left_wrist", "right_wrist"])
      for (const fromLens of [true, false]) {
        expect(pictureOrder(role, fromLens)).toBe(DRAW.screen.wrist);
        for (const head of [true, false])
          expect(pictureOrder(role, fromLens)).toBeGreaterThan(
            pictureOrder("head", head),
          );
      }
  });

  test("the arms come after every picture", () => {
    for (const role of ["head", "left_wrist"])
      for (const fromLens of [true, false])
        expect(pictureOrder(role, fromLens)).toBeLessThan(ARMS);
  });
});

describe("which side of a picture the viewer is on", () => {
  // a lens 1.4 m up at x = 0.1, looking forward and 60 degrees down
  const down = (60 * Math.PI) / 180;
  const axis = new THREE.Vector3(Math.cos(down), 0, -Math.sin(down));
  const lens = new THREE.Vector3(0.1, 0, 1.4);
  const frame = new THREE.Matrix4()
    .lookAt(axis, new THREE.Vector3(), new THREE.Vector3(0, 1, 0))
    .setPosition(lens);
  const at = (along: number, aside = 0) =>
    lens
      .clone()
      .addScaledVector(axis, along)
      .add(new THREE.Vector3(0, aside, 0));

  test("the frame looks along +z", () => {
    const z = new THREE.Vector3().setFromMatrixColumn(frame, 2);
    expect(z.distanceTo(axis)).toBeLessThan(1e-9);
  });

  test("between the lens and the picture, behind the lens, and beside them: the lens' side", () => {
    expect(seenFromLens(frame, 0.6, at(0.3))).toBe(true);
    expect(seenFromLens(frame, 0.6, at(-2))).toBe(true);
    expect(seenFromLens(frame, 0.6, at(0.59, 5))).toBe(true);
    // straight above the picture: where the base showed through it
    expect(seenFromLens(frame, 0.6, new THREE.Vector3(0.45, 0, 2.35))).toBe(
      true,
    );
  });

  test("past the picture: behind it", () => {
    expect(seenFromLens(frame, 0.6, at(0.61))).toBe(false);
    expect(seenFromLens(frame, 0.6, at(0.61, 5))).toBe(false);
    // in front of the robot at chest height
    expect(seenFromLens(frame, 0.6, new THREE.Vector3(2.2, 0, 1.2))).toBe(
      false,
    );
    // the same viewer is on the lens' side of a picture farther out
    expect(seenFromLens(frame, 1.5, new THREE.Vector3(2.2, 0, 1.2))).toBe(true);
  });
});

describe("the robot's body is drawn before the pictures, the arms after", () => {
  const mesh = (name: string) => {
    const object = new THREE.Mesh();
    object.name = name;
    return object;
  };
  const chain = (parent: THREE.Object3D, ...names: string[]) =>
    names.reduce((above, name) => {
      const object = name.endsWith("_mesh") ? mesh(name) : new THREE.Group();
      object.name = name;
      above.add(object);
      return object.type === "Mesh" ? above : object;
    }, parent);

  function robot() {
    const root = new THREE.Group();
    chain(root, "base", "base_mesh");
    const torso = chain(root, "base", "torso_5", "link_torso_5", "torso_mesh");
    chain(torso, "head_1", "link_head_1", "head_mesh", "head_camera_mesh");
    const arm = chain(torso, "right_arm_0", "link_right_arm_0", "arm_mesh");
    const hand = chain(arm, "right_arm_6", "ee_right", "wrist_camera_mesh");
    chain(hand, "gripper_finger_r1", "finger", "finger_mesh");
    const joints: Record<string, THREE.Object3D> = {};
    root.traverse((object) => {
      if (/^(torso|head|right_arm|gripper)_/.test(object.name))
        joints[object.name] = object;
    });
    return Object.assign(root, { joints });
  }
  const orders = (root: THREE.Object3D) => {
    const out: Record<string, number> = {};
    root.traverse((object) => {
      if ((object as THREE.Mesh).isMesh) out[object.name] = object.renderOrder;
    });
    return out;
  };
  const profile = { arm_joints: { right_arm_0: 0, right_arm_6: 6 } };

  test("base, torso, head and the head camera are body; arm, gripper and wrist camera are not", () => {
    const root = robot();
    drawBodyFirst(root, profile);
    expect(orders(root)).toEqual({
      base_mesh: DRAW.body,
      torso_mesh: DRAW.body,
      head_mesh: DRAW.body,
      head_camera_mesh: DRAW.body,
      arm_mesh: ARMS,
      wrist_camera_mesh: ARMS,
      finger_mesh: ARMS,
    });
  });

  test("an arm joint the model does not have is passed over", () => {
    const root = robot();
    drawBodyFirst(root, { arm_joints: { left_arm_0: 7, right_arm_6: 6 } });
    const found = orders(root);
    expect(found.arm_mesh).toBe(DRAW.body); // nothing above it names an arm
    expect(found.finger_mesh).toBe(ARMS);
    expect(found.base_mesh).toBe(DRAW.body);
  });
});
