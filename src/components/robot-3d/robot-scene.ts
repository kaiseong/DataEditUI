// The 3D view of one episode: the robot driven by observation.state, the
// camera frustums of the dataset's calibration with the player's own video on
// the far plane, the past state path and the commanded (action) path of the
// point between each gripper's fingertips. Plain three.js; the React panel
// (robot-3d-panel.tsx) owns the data loading and the clock.
import * as THREE from "three";
import URDFLoader from "urdf-loader";
import type { URDFJoint, URDFLink, URDFRobot } from "urdf-loader";
import { ColladaLoader } from "three/examples/jsm/loaders/ColladaLoader.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineGeometry } from "three/examples/jsm/lines/LineGeometry.js";
import { LineMaterial } from "three/examples/jsm/lines/LineMaterial.js";
import {
  posePoint,
  stateJoints,
  type RobotViewCamera,
  type RobotViewProfile,
} from "@/lib/robot-view-api";

export const PATH_COLORS = {
  right: 0x3b82f6,
  left: 0x22c55e,
  rightAction: 0x93c5fd,
  leftAction: 0x86efac,
  camera: 0xc9ceea,
} as const;
const GAP_COLOR = 0x9ca3af;
const SIDES = ["right", "left"] as const;
type Side = (typeof SIDES)[number];
export const TRAIL_SECONDS = 3;
export const ACTION_STEPS = 40;
// metres from the lens to the image plane: about the work surface for the
// head camera, just past the fingertips for the wrist cameras
const IMAGE_DEPTH = { head: 0.6, wrist: 0.14 };
const D2R = Math.PI / 180;
const BACKGROUND = 0x1b1e2d;

// What is drawn after what (renderOrder). A camera picture does not write
// depth: what was drawn before it and lies behind it is covered, what is
// drawn after it shows over it.
//  - A picture is a screen: the base and the torso behind it are hidden. The
//    arms and grippers (order 0) are still drawn over it: the hands work past
//    the image plane, and they are what the picture is looked at for.
//  - Seen from behind, the head picture would hide the whole robot: there it
//    is a backdrop and the robot is drawn over it.
//  - A wrist picture lies over the head's in both cases.
export const DRAW = {
  grid: -5,
  headBackdrop: -4,
  body: -3,
  screen: { head: -2, wrist: -1 },
} as const;

/** A camera picture's place in the draw order. fromLens: the viewer is on the
 *  lens' side of the picture (only the head's depends on it). */
export function pictureOrder(role: string, fromLens: boolean): number {
  if (role !== "head") return DRAW.screen.wrist;
  return fromLens ? DRAW.screen.head : DRAW.headBackdrop;
}

/** The viewer at `eye` is on the lens' side of a camera's picture. frame: the
 *  camera in the scene, the lens at its origin looking along +z; the picture
 *  is at z = depth. */
export function seenFromLens(
  frame: THREE.Matrix4,
  depth: number,
  eye: THREE.Vector3,
): boolean {
  const m = frame.elements;
  return (
    (eye.x - m[12]) * m[8] + (eye.y - m[13]) * m[9] + (eye.z - m[14]) * m[10] <
    depth
  );
}

export type ViewPreset = "back" | "top" | "side" | "front";
const PRESETS: Record<
  ViewPreset,
  { eye: number[]; target: number[]; fit?: boolean }
> = {
  // over the right shoulder (9 degrees off the body's forward axis)
  back: { eye: [-0.03, -0.09, 2.14], target: [0.5, 0.0, 0.85] },
  // nearly straight down, tilted from behind so the robot's front is up
  top: { eye: [0.1, 0.0, 2.35], target: [0.45, 0.0, 0.85] },
  side: { eye: [0.49, -1.73, 1.34], target: [0.45, 0.0, 1.0] },
  // facing the robot from its front left and above (over a table the head
  // camera looks down at, its picture is seen from its front side). Only the
  // direction is fixed: the eye stands where the robot and every camera's
  // picture fill the frame (fitView), whatever the robot and its pose.
  front: { eye: [1.6, 0.94, 1.94], target: [0.35, 0.0, 0.9], fit: true },
};
/** fitView: the part of the frame's half width and half height it fills. */
const FIT_FILL = 0.94;
/** fitView poses the robot at one of the episode's frames every FIT_SECONDS
 *  (an arm moves little between two: what it reaches in between stays in
 *  the frame's margin), and the last frame. A short episode is posed more
 *  often (a step of its length ÷ FIT_POSES frames rounded up: at 30 fps 25
 *  poses for 49 frames, at least 48 from 692), a long one less (about
 *  FIT_POSES_MAX). */
const FIT_SECONDS = 0.5;
const FIT_POSES = 48;
const FIT_POSES_MAX = 600;
/** A pointer that goes less far than this (px) between down and up clicks:
 *  the view it turned by that stays fitted (a browser reports fractions of
 *  a pixel of movement in a click). */
const CLICK_TRAVEL = 3;
/** The eye's vertical field of view (degrees) in a frame at least FULL_ASPECT
 *  wide. A narrower frame (the videos stand beside the panel) keeps what that
 *  one shows from side to side: the eye opens wider instead of cutting the
 *  arms off at the left and right. */
const FOV = 38;
const FULL_ASPECT = 1.5;
function fieldOfView(aspect: number) {
  const half = Math.tan((FOV * D2R) / 2) * Math.max(1, FULL_ASPECT / aspect);
  return (2 * Math.atan(half)) / D2R;
}

// ---------------------------------------------------------------- kept for the page
// The renderer, its lighting environment, the grid and every material that
// does not depend on the episode live as long as the page. An episode change
// hands the canvas to the new panel: no WebGL context is made or torn down and
// no shader is compiled again (the renderer frees a shader with its last material).

type RendererLease = {
  renderer: THREE.WebGLRenderer;
  environment: THREE.Texture;
  inUse: boolean;
};
let pageRenderer: RendererLease | null = null;

function createRenderer(): RendererLease {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.95;
  renderer.setClearColor(BACKGROUND);
  renderer.domElement.style.display = "block";
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const environment = pmrem.fromScene(room, 0.04).texture;
  room.dispose();
  pmrem.dispose();
  return { renderer, environment, inUse: true };
}

/** The page's renderer; a second panel open at the same time gets its own. */
function acquireRenderer(): RendererLease {
  if (
    pageRenderer?.renderer.getContext().isContextLost() &&
    !pageRenderer.inUse
  ) {
    pageRenderer.environment.dispose();
    pageRenderer.renderer.dispose();
    pageRenderer = null;
  }
  if (pageRenderer && !pageRenderer.inUse) {
    pageRenderer.inUse = true;
    return pageRenderer;
  }
  const lease = createRenderer();
  pageRenderer ??= lease;
  return lease;
}

function releaseRenderer(lease: RendererLease) {
  lease.renderer.domElement.remove();
  if (lease === pageRenderer) {
    lease.inUse = false;
    return;
  }
  lease.environment.dispose();
  lease.renderer.dispose();
}

const sharedMaterials = new Map<string, THREE.Material>();
function sharedMaterial<T extends THREE.Material>(key: string, make: () => T) {
  let material = sharedMaterials.get(key) as T | undefined;
  if (!material) {
    material = make();
    sharedMaterials.set(key, material);
  }
  return material;
}

let sharedGeometries: {
  grid: THREE.GridHelper;
  sphere: THREE.SphereGeometry;
  ring: THREE.RingGeometry;
} | null = null;
function geometries() {
  if (!sharedGeometries) {
    const grid = new THREE.GridHelper(4, 40, 0x3a3f58, 0x2a2e42); // 10 cm squares
    grid.rotation.x = Math.PI / 2;
    grid.renderOrder = DRAW.grid; // under the camera pictures
    sharedGeometries = {
      grid,
      sphere: new THREE.SphereGeometry(1, 16, 12),
      ring: new THREE.RingGeometry(0.55, 1, 28),
    };
  }
  return sharedGeometries;
}

// ---------------------------------------------------------------- robot

const standard = (color: number, roughness: number, metalness: number) =>
  new THREE.MeshStandardMaterial({ color, roughness, metalness });
// Colours of the real RB-Y1: machined aluminium covers, black anodised
// actuators, black body, red chest light.
const MATERIALS = {
  alu: standard(0xc4c8ce, 0.3, 0.85),
  aluDark: standard(0x9ea3aa, 0.35, 0.8),
  anodised: standard(0x16171a, 0.42, 0.35),
  body: standard(0x1d1e22, 0.58, 0.2),
  greyDark: standard(0x3a3c42, 0.5, 0.3),
  rubber: standard(0x232428, 0.85, 0.0),
  gripper: standard(0x18191c, 0.5, 0.25),
  red: new THREE.MeshStandardMaterial({
    color: 0xd22630,
    roughness: 0.4,
    metalness: 0.1,
    emissive: 0xa01018,
    emissiveIntensity: 0.6,
  }),
};

function robotMaterial(url: string, source: THREE.Material | undefined) {
  const color =
    source && "color" in source && source.color instanceof THREE.Color
      ? source.color
      : null;
  const hsl = { h: 0, s: 0, l: 0 };
  (color ?? new THREE.Color(0.8, 0.8, 0.8)).getHSL(hsl);
  if (/EE_BODY|EE_FINGER|EE_GR/.test(url)) return MATERIALS.gripper; // no material in the file; black in reality
  if (/WHEEL/.test(url)) return MATERIALS.rubber;
  if (color && color.r > 0.5 && color.g < 0.2 && color.b < 0.2)
    return MATERIALS.red;
  if (hsl.l > 0.85) return MATERIALS.alu;
  if (hsl.l > 0.55) return MATERIALS.aluDark;
  if (hsl.l > 0.3) return MATERIALS.greyDark;
  if (hsl.l > 0.15) return MATERIALS.body;
  return MATERIALS.anodised;
}

export type LoadProgress = { loaded: number; total: number };

// One parsed robot per profile for the page's life: an episode change
// remounts the panel and clones it instead of parsing ~30 MB of meshes again.
// Whoever waits for it hears the download's progress, also when it started
// before them (preloadRobot).
type RobotTemplate = {
  promise: Promise<URDFRobot>;
  progress: () => LoadProgress | null;
  listeners: Set<(progress: LoadProgress) => void>;
};
const robotTemplates = new Map<string, RobotTemplate>();

function loadRobotTemplate(
  url: string,
  profile: RobotViewProfile,
  onProgress?: (progress: LoadProgress) => void,
): Promise<URDFRobot> {
  let template = robotTemplates.get(url);
  if (!template) {
    const listeners = new Set<(progress: LoadProgress) => void>();
    let last: LoadProgress | null = null;
    const promise = new Promise<URDFRobot>((resolve, reject) => {
      const manager = new THREE.LoadingManager();
      const loader = new URDFLoader(manager);
      loader.loadMeshCb = (meshUrl, meshManager, done) => {
        new ColladaLoader(meshManager).load(
          meshUrl,
          (collada) => {
            const root = collada.scene;
            // ColladaLoader turns Z_UP assets to Y_UP; URDF meshes are already in the link frame.
            root.rotation.set(0, 0, 0);
            const lights: THREE.Object3D[] = [];
            root.traverse((object) => {
              if ((object as THREE.Light).isLight) lights.push(object);
              const mesh = object as THREE.Mesh;
              if (!mesh.isMesh) return;
              mesh.material = Array.isArray(mesh.material)
                ? mesh.material.map((m) => robotMaterial(meshUrl, m))
                : robotMaterial(meshUrl, mesh.material);
            });
            lights.forEach((light) => light.parent?.remove(light));
            // A Group keeps URDFLoader from replacing the material.
            const group = new THREE.Group();
            group.add(root);
            done(group);
          },
          undefined,
          (error) => done(null as unknown as THREE.Object3D, error as Error),
        );
      };
      let robot: URDFRobot | null = null;
      manager.onProgress = (_url, loaded, total) => {
        last = { loaded, total };
        listeners.forEach((listener) => listener({ loaded, total }));
      };
      // itemEnd fires before the mesh is attached: settle on the next task.
      manager.onLoad = () =>
        setTimeout(() => {
          if (!robot) return reject(new Error("URDF를 읽지 못했습니다."));
          // clones copy the shaped visuals (matrix + matrixAutoUpdate)
          shapeFingers(robot, profile);
          resolve(robot);
        });
      manager.onError = (failed) =>
        reject(new Error(`모델 파일을 받지 못했습니다: ${failed}`));
      loader.load(url, (loaded) => {
        robot = loaded;
      });
    });
    template = { promise, progress: () => last, listeners };
    robotTemplates.set(url, template);
    promise.catch(() => robotTemplates.delete(url));
  }
  if (onProgress) {
    const { listeners, progress, promise } = template;
    listeners.add(onProgress);
    const now = progress();
    if (now) onProgress(now);
    const stop = () => listeners.delete(onProgress);
    promise.then(stop, stop);
  }
  return template.promise;
}

/** The finger mesh is not the real finger's size; the view scales it about
 *  finger_pivot_m by the scales the profile gives for this view (its masks
 *  may be drawn with other ones). */
function shapeFingers(robot: URDFRobot, profile: RobotViewProfile) {
  const scale = profile.finger_shape_scale;
  if (!scale) return;
  const [px, py, pz] = profile.finger_pivot_m;
  const matrix = new THREE.Matrix4()
    .makeTranslation(px, py, pz)
    .multiply(new THREE.Matrix4().makeScale(scale[0], scale[1], 1))
    .multiply(new THREE.Matrix4().makeTranslation(-px, -py, -pz));
  for (const names of Object.values(profile.finger_joints)) {
    for (const name of names) {
      const finger = fingerLink(robot.joints[name]);
      finger?.children
        .filter((child) => (child as { isURDFVisual?: boolean }).isURDFVisual)
        .forEach((visual) => {
          visual.updateMatrix();
          visual.matrix.premultiply(matrix);
          visual.matrixAutoUpdate = false;
        });
    }
  }
}

/** Has the robot's body drawn before the camera pictures (DRAW): every mesh
 *  that does not hang below an arm joint. The arms keep order 0. */
export function drawBodyFirst(
  robot: THREE.Object3D & { joints: Record<string, THREE.Object3D> },
  profile: Pick<RobotViewProfile, "arm_joints">,
) {
  const arms = new Set<THREE.Object3D>(
    Object.keys(profile.arm_joints).map((name) => robot.joints[name]),
  );
  const below = (object: THREE.Object3D) => {
    for (let up: THREE.Object3D | null = object; up; up = up.parent)
      if (arms.has(up)) return true;
    return false;
  };
  robot.traverse((object) => {
    if ((object as THREE.Mesh).isMesh && !below(object))
      object.renderOrder = DRAW.body;
  });
}

const fingerLink = (joint: URDFJoint | undefined) =>
  joint?.children.find((child) => (child as URDFLink).isURDFLink) as
    | URDFLink
    | undefined;

type CameraModelFile = {
  roles: Record<
    string,
    {
      link: string;
      parts: {
        name: string;
        colour: string;
        position: number[];
        index: number[];
      }[];
    }
  >;
};
type CameraModels = {
  link: string;
  parts: { geometry: THREE.BufferGeometry; material: THREE.Material }[];
}[];

// The D405 and bracket models, built once per page like the robot.
const cameraModels = new Map<string, Promise<CameraModels>>();

function loadCameraModels(url: string): Promise<CameraModels> {
  let loading = cameraModels.get(url);
  if (!loading) {
    loading = fetch(url).then(async (response) => {
      if (!response.ok)
        throw new Error(`카메라 모형을 받지 못했습니다: ${url}`);
      const file = (await response.json()) as CameraModelFile;
      return Object.entries(file.roles).map(([role, item]) => ({
        link: item.link,
        parts: item.parts.map((part) => {
          const geometry = new THREE.BufferGeometry();
          geometry.setAttribute(
            "position",
            new THREE.Float32BufferAttribute(part.position, 3),
          );
          geometry.setIndex(part.index);
          geometry.computeVertexNormals();
          const metal = part.name === "bracket" && role === "head";
          const material = standard(
            new THREE.Color(part.colour).getHex(),
            metal ? 0.35 : 0.5,
            metal ? 0.75 : 0.3,
          );
          return { geometry, material };
        }),
      }));
    });
    cameraModels.set(url, loading);
    loading.catch(() => cameraModels.delete(url));
  }
  return loading;
}

/** Starts the download of a profile's model files before the scene exists
 *  (they are the slowest part of opening the view); the scene picks them up. */
export function preloadRobot(profile: RobotViewProfile, assetBase: string) {
  loadRobotTemplate(`${assetBase}${profile.urdf}`, profile).catch(() => {});
  if (profile.camera_models)
    loadCameraModels(`${assetBase}${profile.camera_models}`).catch(() => {});
}

// ---------------------------------------------------------------- paths

function lineMaterial(
  color: number,
  width: number,
  opacity: number,
  depthTest: boolean,
  dashed: boolean,
) {
  return sharedMaterial(
    `line:${color}:${width}:${opacity}:${depthTest}:${dashed}`,
    () =>
      new LineMaterial({
        color,
        linewidth: width,
        opacity,
        transparent: true,
        depthTest,
        depthWrite: false,
        dashed,
        dashSize: 0.014,
        gapSize: 0.009,
      }),
  );
}

/** A polyline of up to `capacity` points, its buffers made once and written in
 *  place: a new geometry per frame would make and free GPU buffers every frame. */
function pathLines(
  color: number,
  width: number,
  dashed: boolean,
  capacity: number,
) {
  const segments = Math.max(1, capacity - 1);
  const geometry = new LineGeometry();
  // capacity points = (capacity - 1) segments; the renderer keeps this count
  // as the most it will draw (_maxInstanceCount)
  geometry.setPositions(new Float32Array((segments + 1) * 3));
  const ends = (
    geometry.getAttribute("instanceStart") as THREE.InterleavedBufferAttribute
  ).data;
  const distances = dashed
    ? new THREE.InstancedInterleavedBuffer(new Float32Array(segments * 2), 2, 1)
    : null;
  if (distances) {
    geometry.setAttribute(
      "instanceDistanceStart",
      new THREE.InterleavedBufferAttribute(distances, 1, 0),
    );
    geometry.setAttribute(
      "instanceDistanceEnd",
      new THREE.InterleavedBufferAttribute(distances, 1, 1),
    );
  }
  // Drawn over the robot and the image planes: the hidden part at 40 % and
  // the visible part at full strength, so a path behind the body reads as behind.
  const make = (opacity: number, depthTest: boolean, order: number) => {
    const line = new Line2(
      geometry,
      lineMaterial(color, width, opacity, depthTest, dashed),
    );
    line.frustumCulled = false;
    line.renderOrder = order;
    return line;
  };
  const group = new THREE.Group();
  group.add(make(0.4, false, 10), make(1, true, 11));
  return {
    group,
    /** points: x, y, z per point; the first `capacity` points are drawn. */
    set(points: Float32Array) {
      const count = Math.min(points.length / 3, segments + 1);
      group.visible = count >= 2;
      if (!group.visible) return;
      const out = ends.array as Float32Array;
      const dist = distances?.array as Float32Array | undefined;
      let along = 0;
      for (let i = 0; i < count - 1; i += 1) {
        const a = i * 3;
        const o = i * 6;
        out[o] = points[a];
        out[o + 1] = points[a + 1];
        out[o + 2] = points[a + 2];
        out[o + 3] = points[a + 3];
        out[o + 4] = points[a + 4];
        out[o + 5] = points[a + 5];
        if (dist) {
          dist[i * 2] = along;
          along += Math.hypot(
            points[a + 3] - points[a],
            points[a + 4] - points[a + 1],
            points[a + 5] - points[a + 2],
          );
          dist[i * 2 + 1] = along;
        }
      }
      ends.needsUpdate = true;
      if (distances) distances.needsUpdate = true;
      geometry.instanceCount = count - 1;
    },
    dispose: () => geometry.dispose(),
  };
}

function marker(geometry: THREE.BufferGeometry, color: number) {
  const mesh = new THREE.Mesh(
    geometry,
    sharedMaterial(
      `marker:${color}`,
      () =>
        new THREE.MeshBasicMaterial({
          color,
          transparent: true,
          depthTest: false,
          depthWrite: false,
          side: THREE.DoubleSide,
        }),
    ),
  );
  mesh.renderOrder = 12;
  return mesh;
}

// ---------------------------------------------------------------- cameras

function mountMatrix(camera: RobotViewCamera) {
  const R = camera.R_link_cam;
  const t = camera.t_link_cam_m;
  // prettier-ignore
  return new THREE.Matrix4().set(
    R[0][0], R[0][1], R[0][2], t[0],
    R[1][0], R[1][1], R[1][2], t[1],
    R[2][0], R[2][1], R[2][2], t[2],
    0, 0, 0, 1,
  );
}

function frustum(role: string, camera: RobotViewCamera, depth: number) {
  const corners = [
    [0, 0],
    [camera.width, 0],
    [camera.width, camera.height],
    [0, camera.height],
  ].map(
    ([u, v]) =>
      new THREE.Vector3(
        ((u - camera.cx) / camera.fx) * depth,
        ((v - camera.cy) / camera.fy) * depth,
        depth,
      ),
  );
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    "position",
    new THREE.Float32BufferAttribute(
      corners.flatMap((c) => c.toArray()),
      3,
    ),
  );
  // pixel (0, 0) is the image's top-left corner = uv (0, 1) with flipY
  geometry.setAttribute(
    "uv",
    new THREE.Float32BufferAttribute([0, 1, 1, 1, 1, 0, 0, 0], 2),
  );
  geometry.setIndex([0, 2, 1, 0, 3, 2]);
  // Without writing depth: the arms and the paths, drawn after it, show
  // also where they are behind the picture (DRAW; its order is set per frame).
  const plane = new THREE.Mesh(
    geometry,
    sharedMaterial(
      `picture:${role}`,
      () =>
        new THREE.MeshBasicMaterial({
          side: THREE.DoubleSide,
          toneMapped: false,
          depthWrite: false,
        }),
    ),
  );
  plane.visible = false;
  const lineGeometry = new LineGeometry();
  const origin = [0, 0, 0];
  const edges = corners.flatMap((c, i) => [
    ...origin,
    ...c.toArray(),
    ...c.toArray(),
    ...corners[(i + 1) % 4].toArray(),
  ]);
  lineGeometry.setPositions(edges);
  const lines = new Line2(
    lineGeometry,
    sharedMaterial(
      "line:camera",
      () =>
        new LineMaterial({
          color: PATH_COLORS.camera,
          linewidth: 1.5,
          opacity: 0.85,
          transparent: true,
        }),
    ),
  );
  const group = new THREE.Group();
  group.add(plane, lines);
  group.matrixAutoUpdate = false;
  return { group, plane, owned: [geometry, lineGeometry] };
}

// ---------------------------------------------------------------- the scene

export type RobotSceneInput = {
  container: HTMLElement;
  profile: RobotViewProfile;
  assetBase: string;
  /** The view's calibrated cameras, or the profile's default mounts (viewCameras). */
  cameras: Record<string, RobotViewCamera>;
  /** The torso and head where the state does not have them (viewAngles). */
  angles: { torso_deg: number[]; head_deg: number[] };
  timestamps: number[];
  state: number[][];
  action: number[][];
  /** The action's hand poses when it commands poses, not joints
   *  (actionPoseColumns); null: an action of the state's layout. */
  actionPoses: Record<string, { link: string; columns: number[] }> | null;
  fps: number;
  /** Episode time from a playing video, read every animation frame; null when nothing plays. */
  liveTime: () => number | null;
  onProgress: (progress: LoadProgress) => void;
};

const now = new THREE.Vector3();
const command = new THREE.Vector3();

export class RobotScene {
  private readonly lease: RendererLease;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.PerspectiveCamera(FOV, 1, 0.01, 50);
  private readonly controls: OrbitControls;
  private readonly resolution = new THREE.Vector2(1, 1);
  private readonly observer: ResizeObserver;
  private readonly visibility: IntersectionObserver;
  private readonly owned: { dispose(): void }[] = [];
  private readonly gap = new Float32Array(6);
  private readonly frameEvents: boolean;
  private robot: URDFRobot | null = null;
  private frames: {
    right: Float32Array;
    left: Float32Array;
    rightAction: Float32Array;
    leftAction: Float32Array;
  } | null = null;
  private readonly paths = new Map<string, ReturnType<typeof pathLines>>();
  private readonly markers = new Map<string, THREE.Mesh>();
  private readonly cameras: {
    role: string;
    camera: RobotViewCamera;
    /** metres from the lens to the picture */
    depth: number;
    mount: THREE.Matrix4;
    group: THREE.Group;
    plane: THREE.Mesh;
    video: HTMLVideoElement | null;
    texture: THREE.VideoTexture | null;
    unbind: (() => void) | null;
  }[] = [];
  private frameIndex = -1;
  /** The fitting preset the view still stands at (null once another preset
   *  is chosen or the user moves the view): fitted again when the frame's
   *  shape changes and when the robot has loaded. */
  private fitted: ViewPreset | null = null;
  /** fitView's corners for a preset (they depend on its direction and the
   *  episode, not on the frame's shape). */
  private fitExtent: { preset: ViewPreset; seen: Float32Array } | null = null;
  /** The user's pointer is down on the view (or a wheel turns): a change of
   *  the view now is theirs. Not set by a preset (setView). */
  private userMoving = false;
  private settingView = false;
  /** How far the pointer has gone since it went down on the view (px); null
   *  while none is down (a wheel turns the view then). */
  private pointerTravel: number | null = null;
  /** The listeners this scene adds to the canvas (the next panel reuses it). */
  private readonly listeners = new AbortController();
  private dirty = true;
  // nothing is drawn before compile(): the first picture never waits for a shader
  private ready = false;
  private visible = true;
  private raf = 0;
  private disposed = false;

  constructor(private readonly input: RobotSceneInput) {
    this.lease = acquireRenderer();
    const renderer = this.lease.renderer;
    input.container.appendChild(renderer.domElement);

    const scene = this.scene;
    scene.background = new THREE.Color(BACKGROUND);
    scene.environment = this.lease.environment;
    scene.add(new THREE.HemisphereLight(0xffffff, 0x30344a, 0.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.4);
    sun.position.set(-1.5, -1.0, 3.0);
    scene.add(sun);
    // a copy shares the grid's buffers; the object itself has one parent
    scene.add(geometries().grid.clone());

    this.camera.up.set(0, 0, 1);
    this.controls = new OrbitControls(this.camera, renderer.domElement);
    this.controls.addEventListener("change", () => {
      this.dirty = true;
      // the user turned, moved or zoomed the view: it is theirs now (a click
      // leaves it fitted, though the pointer went a fraction of a pixel)
      if (
        this.userMoving &&
        !this.settingView &&
        (this.pointerTravel === null || this.pointerTravel >= CLICK_TRAVEL)
      )
        this.fitted = null;
    });
    this.controls.addEventListener("start", () => (this.userMoving = true));
    this.controls.addEventListener("end", () => (this.userMoving = false));
    // Added after the controls': each pointer move is counted before the
    // controls turn the view by it.
    const canvas = renderer.domElement;
    const { signal } = this.listeners;
    let downAt: { x: number; y: number } | null = null;
    canvas.addEventListener(
      "pointerdown",
      (event) => {
        downAt = { x: event.clientX, y: event.clientY };
        this.pointerTravel = 0;
      },
      { signal },
    );
    canvas.addEventListener(
      "pointermove",
      (event) => {
        if (!downAt || this.pointerTravel === null) return;
        this.pointerTravel = Math.max(
          this.pointerTravel,
          Math.hypot(event.clientX - downAt.x, event.clientY - downAt.y),
        );
      },
      { signal },
    );
    const released = () => {
      downAt = null;
      this.pointerTravel = null;
    };
    canvas.addEventListener("pointerup", released, { signal });
    canvas.addEventListener("pointercancel", released, { signal });
    this.setView("back");

    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(input.container);
    // a panel scrolled out of the window is not drawn
    this.visibility = new IntersectionObserver(([entry]) => {
      this.visible = entry?.isIntersecting ?? true;
      if (this.visible) this.dirty = true;
    });
    this.visibility.observe(input.container);
    this.resize();
    // the canvas still shows the previous panel's last picture
    renderer.setRenderTarget(null);
    renderer.clear();

    // A new video frame marks the scene dirty (setVideos); without that
    // callback every animation frame of a playing video is drawn.
    this.frameEvents =
      "requestVideoFrameCallback" in HTMLVideoElement.prototype;
    const tick = () => {
      this.raf = requestAnimationFrame(tick);
      const live = this.input.liveTime();
      if (live !== null) {
        this.setTime(live);
        if (!this.frameEvents) this.dirty = true;
      }
      if (!this.dirty || !this.visible || !this.ready) return;
      this.dirty = false;
      this.beforeRender();
      this.lease.renderer.render(this.scene, this.camera);
    };
    this.raf = requestAnimationFrame(tick);
  }

  /** Loads the robot and the camera models, then precomputes both paths. */
  async load(): Promise<void> {
    const { profile, assetBase, fps } = this.input;
    const [template, models] = await Promise.all([
      loadRobotTemplate(
        `${assetBase}${profile.urdf}`,
        profile,
        this.input.onProgress,
      ),
      profile.camera_models
        ? loadCameraModels(`${assetBase}${profile.camera_models}`).catch(
            (): CameraModels => [],
          )
        : Promise.resolve<CameraModels>([]),
    ]);
    if (this.disposed) return;
    const robot = template.clone() as URDFRobot;
    // clone() resets ignoreLimits: finger q1 = +s and q2 = -s close both
    // fingers, outside the URDF limits [-0.05, 0] and [0, 0.05].
    for (const names of Object.values(profile.finger_joints))
      for (const name of names) {
        const joint = robot.joints[name];
        if (joint) joint.ignoreLimits = true;
      }
    this.robot = robot;
    this.scene.add(robot);

    for (const model of models) {
      const link = robot.links[model.link];
      if (!link) continue;
      for (const { geometry, material } of model.parts)
        link.add(new THREE.Mesh(geometry, material));
    }
    drawBodyFirst(robot, profile); // with the camera models: the head's is body

    const { torso_deg: torso, head_deg: head } = this.input.angles;
    profile.torso_joints.forEach((name, i) =>
      robot.setJointValue(name, (torso[i] ?? 0) * D2R),
    );
    profile.head_joints.forEach((name, i) =>
      robot.setJointValue(name, (head[i] ?? 0) * D2R),
    );

    for (const [role, camera] of Object.entries(this.input.cameras)) {
      if (!robot.links[camera.link]) continue;
      const depth = role === "head" ? IMAGE_DEPTH.head : IMAGE_DEPTH.wrist;
      const { group, plane, owned } = frustum(role, camera, depth);
      this.owned.push(...owned);
      this.scene.add(group);
      this.cameras.push({
        role,
        camera,
        depth,
        mount: mountMatrix(camera),
        group,
        plane,
        video: null,
        texture: null,
        unbind: null,
      });
    }

    this.frames = this.precomputePaths(robot);
    const trail = Math.round(TRAIL_SECONDS * fps) + 1;
    for (const side of SIDES) {
      for (const [key, lines] of [
        [side, pathLines(PATH_COLORS[side], 3, false, trail)],
        [
          `${side}Action`,
          pathLines(PATH_COLORS[`${side}Action`], 4, true, ACTION_STEPS + 1),
        ],
        [`${side}Gap`, pathLines(GAP_COLOR, 1.5, false, 2)],
      ] as const) {
        this.paths.set(key, lines);
        this.owned.push(lines);
        this.scene.add(lines.group);
      }
      const { sphere, ring } = geometries();
      const current = marker(sphere, PATH_COLORS[side]);
      const commanded = marker(ring, PATH_COLORS[`${side}Action`]);
      this.markers.set(side, current);
      this.markers.set(`${side}Action`, commanded);
      this.scene.add(current, commanded);
    }
    this.resize();
    this.frameIndex = -1;
    this.setTime(0);
    // a fitting preset chosen while the model was loading
    if (this.fitted) this.setView(this.fitted);
  }

  /** Compiles the shaders the scene needs without holding the page
   *  (KHR_parallel_shader_compile where the browser has it), then draws.
   *  Call after setVideos: a picture with a video is another shader. */
  async compile(): Promise<void> {
    if (this.disposed) return;
    await this.lease.renderer.compileAsync(this.scene, this.camera);
    this.ready = true;
    this.dirty = true;
  }

  /** The point between the fingertips in the ee frame, from the open finger mesh. */
  private fingertipPoint(
    robot: URDFRobot,
    side: Side,
  ): { ee: URDFLink; point: THREE.Vector3 } | null {
    const finger = this.input.profile.finger_joints[side]?.[0];
    const joint = finger ? robot.joints[finger] : undefined;
    const ee = joint?.parent as URDFLink | undefined;
    const link = fingerLink(joint);
    if (!ee || !link) return null;
    robot.updateMatrixWorld(true);
    const inverse = ee.matrixWorld.clone().invert();
    const v = new THREE.Vector3();
    let minZ = Infinity; // fingers point to -z of the ee frame
    link.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      const toEe = new THREE.Matrix4().multiplyMatrices(
        inverse,
        mesh.matrixWorld,
      );
      const position = mesh.geometry.attributes.position;
      for (let i = 0; i < position.count; i += 1)
        minZ = Math.min(
          minZ,
          v.fromBufferAttribute(position, i).applyMatrix4(toEe).z,
        );
    });
    return Number.isFinite(minZ)
      ? { ee, point: new THREE.Vector3(0, 0, minZ) }
      : null;
  }

  /** Every joint the state has: the arms, and the torso and head when the
   *  recording kept them. */
  private setJoints(robot: URDFRobot, row: number[]) {
    for (const [name, column] of Object.entries(
      stateJoints(this.input.profile),
    ))
      if (Number.isFinite(row[column])) robot.setJointValue(name, row[column]);
  }

  private setFingers(robot: URDFRobot, row: number[]) {
    const { profile, cameras } = this.input;
    for (const side of SIDES) {
      const column = profile.gripper_columns[side];
      const names = profile.finger_joints[side];
      if (column === undefined || !names || !Number.isFinite(row[column]))
        continue;
      const value = Math.min(Math.max(row[column], 0), 1);
      const travel = profile.finger_travel_m;
      // each finger moves inward by s = offset + stroke * (1 - value), the
      // offset and stroke fitted to the wrist camera's own fingers
      const wrist = Object.values(cameras).find(
        (camera) => camera.side === side,
      );
      const offset = wrist?.finger_offset_m ?? 0;
      const stroke = wrist?.finger_stroke_m ?? profile.finger_scale;
      // a profile with a travel: joint value from closed (0) to open (1)
      const s = travel
        ? travel[0] + (travel[1] - travel[0]) * value
        : Math.max(0, offset + stroke * (1 - value));
      robot.setJointValue(names[0], s);
      if (names[1]) robot.setJointValue(names[1], -s);
    }
  }

  private precomputePaths(robot: URDFRobot) {
    const { state, action, profile } = this.input;
    const tips = Object.fromEntries(
      SIDES.map((side) => [side, this.fingertipPoint(robot, side)]),
    ) as Record<Side, { ee: URDFLink; point: THREE.Vector3 } | null>;
    const p = new THREE.Vector3();
    const trace = (rows: number[][]) => {
      const out = {
        right: new Float32Array(rows.length * 3),
        left: new Float32Array(rows.length * 3),
      };
      rows.forEach((row, i) => {
        this.setJoints(robot, row);
        for (const side of SIDES) {
          const tip = tips[side];
          if (!tip) continue;
          tip.ee.updateWorldMatrix(true, false); // only the chain above the ee
          p.copy(tip.point).applyMatrix4(tip.ee.matrixWorld);
          out[side].set([p.x, p.y, p.z], i * 3);
        }
      });
      return out;
    };
    const past = trace(state);
    const ahead =
      action.length !== state.length
        ? { right: new Float32Array(), left: new Float32Array() }
        : this.input.actionPoses
          ? this.tracePoses(robot, tips, action, this.input.actionPoses)
          : // an action of another layout than the state has no path
            action[0]?.length === profile.state_dim
            ? trace(action)
            : { right: new Float32Array(), left: new Float32Array() };
    return {
      right: past.right,
      left: past.left,
      rightAction: ahead.right,
      leftAction: ahead.left,
    };
  }

  /** The fingertip point's path when the action commands the pose of a link
   *  above the gripper (base frame): the point rides that link rigidly. */
  private tracePoses(
    robot: URDFRobot,
    tips: Record<Side, { ee: URDFLink; point: THREE.Vector3 } | null>,
    rows: number[][],
    poses: Record<string, { link: string; columns: number[] }>,
  ) {
    const out = {
      right: new Float32Array(rows.length * 3),
      left: new Float32Array(rows.length * 3),
    };
    robot.updateMatrixWorld(true);
    const p = new THREE.Vector3();
    for (const side of SIDES) {
      const tip = tips[side];
      const pose = poses[side];
      const link = pose ? robot.links[pose.link] : undefined;
      const commands = (pose ? rows : []).map((row) => {
        const values = pose.columns.map((column) => row[column]);
        return values.every(Number.isFinite) ? values : null;
      });
      // a frame without a command shows the last one, and those before the
      // hand's first command show that first one
      let command = commands.find((values) => values !== null);
      if (!tip || !link || !command) {
        out[side] = new Float32Array();
        continue;
      }
      // the fingertip point in the commanded link's frame (fixed joints between)
      const inLink = tip.point
        .clone()
        .applyMatrix4(tip.ee.matrixWorld)
        .applyMatrix4(link.matrixWorld.clone().invert())
        .toArray();
      commands.forEach((values, i) => {
        command = values ?? command!;
        p.fromArray(posePoint(command, inLink)).applyMatrix4(
          robot.matrixWorld, // the base frame is the robot's root
        );
        out[side].set([p.x, p.y, p.z], i * 3);
      });
    }
    return out;
  }

  /** Shows the frame at episode time `seconds` (the nearest recorded frame). */
  setTime(seconds: number) {
    const { timestamps } = this.input;
    if (!timestamps.length) return;
    let lo = 0;
    let hi = timestamps.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (timestamps[mid] <= seconds + 0.5 / this.input.fps) lo = mid;
      else hi = mid - 1;
    }
    this.showFrame(lo);
  }

  private showFrame(index: number) {
    const robot = this.robot;
    const frames = this.frames;
    if (!robot || !frames || index === this.frameIndex) return;
    this.frameIndex = index;
    const row = this.input.state[index];
    this.setJoints(robot, row);
    this.setFingers(robot, row);
    robot.updateMatrixWorld(true);
    for (const item of this.cameras)
      item.group.matrix.multiplyMatrices(
        robot.links[item.camera.link].matrixWorld,
        item.mount,
      );

    const trail = Math.round(TRAIL_SECONDS * this.input.fps);
    for (const side of SIDES) {
      const past = frames[side];
      this.paths
        .get(side)
        ?.set(past.subarray(Math.max(0, index - trail) * 3, (index + 1) * 3));
      now.fromArray(past, index * 3);
      this.markers.get(side)?.position.copy(now);
      const ahead = frames[`${side}Action`];
      const commandMark = this.markers.get(`${side}Action`);
      if (ahead.length > index * 3) {
        this.paths
          .get(`${side}Action`)
          ?.set(
            ahead.subarray(
              index * 3,
              Math.min(ahead.length, (index + ACTION_STEPS + 1) * 3),
            ),
          );
        command.fromArray(ahead, index * 3);
        now.toArray(this.gap, 0);
        command.toArray(this.gap, 3);
        this.paths.get(`${side}Gap`)?.set(this.gap);
        if (commandMark) {
          commandMark.visible = true;
          commandMark.position.copy(command);
        }
      } else {
        this.paths.get(`${side}Action`)?.set(this.gap.subarray(0, 0));
        this.paths.get(`${side}Gap`)?.set(this.gap.subarray(0, 0));
        if (commandMark) commandMark.visible = false;
      }
    }
    this.dirty = true;
  }

  /** Binds each calibrated camera's frustum to the player's <video> of its stream. */
  setVideos(videos: Record<string, HTMLVideoElement | null>) {
    for (const item of this.cameras) {
      const video = videos[item.camera.video_key] ?? null;
      if (video === item.video) continue;
      item.texture?.dispose();
      item.unbind?.();
      item.video = video;
      item.texture = null;
      item.unbind = null;
      const material = item.plane.material as THREE.MeshBasicMaterial;
      material.map = null;
      if (video) {
        const texture = new THREE.VideoTexture(video);
        texture.colorSpace = THREE.SRGBColorSpace;
        // a paused video that has its frame already sends no frame or load
        // event (the panel turned on again): upload that frame now
        if (video.readyState >= video.HAVE_CURRENT_DATA)
          texture.needsUpdate = true;
        item.texture = texture;
        material.map = texture;
        // a paused video that seeks or loads shows a new frame without a clock tick
        const redraw = () => {
          texture.needsUpdate = true;
          this.dirty = true;
        };
        const events = ["seeked", "loadeddata"] as const;
        events.forEach((name) => video.addEventListener(name, redraw));
        // a playing video's new frame is drawn once, when it arrives
        let frameCallback = 0;
        const onFrame = () => {
          this.dirty = true;
          frameCallback = video.requestVideoFrameCallback(onFrame);
        };
        if (this.frameEvents)
          frameCallback = video.requestVideoFrameCallback(onFrame);
        item.unbind = () => {
          events.forEach((name) => video.removeEventListener(name, redraw));
          if (frameCallback) video.cancelVideoFrameCallback(frameCallback);
        };
      }
      material.needsUpdate = true;
    }
    this.dirty = true;
  }

  private beforeRender() {
    // a hidden camera's video has no frame: its image plane stays empty
    for (const item of this.cameras)
      item.plane.visible = Boolean(
        item.video && item.texture && item.video.readyState >= 2,
      );
    // the head picture: a screen from the lens' side, a backdrop from behind
    // (DRAW). A frustum's frame in the scene is its group's matrix (showFrame).
    for (const item of this.cameras)
      item.plane.renderOrder = pictureOrder(
        item.role,
        seenFromLens(item.group.matrix, item.depth, this.camera.position),
      );
    // markers keep their size on screen (6.5 px radius) and the ring faces the viewer
    const focal =
      this.resolution.y / (2 * Math.tan((this.camera.fov * D2R) / 2));
    for (const [key, mark] of this.markers) {
      mark.scale.setScalar(
        (6.5 * this.camera.position.distanceTo(mark.position)) / focal,
      );
      if (key.endsWith("Action")) mark.quaternion.copy(this.camera.quaternion);
    }
  }

  setView(preset: ViewPreset) {
    const { eye, target, fit } = PRESETS[preset];
    this.camera.position.set(eye[0], eye[1], eye[2]);
    this.controls.target.set(target[0], target[1], target[2]);
    this.fitted = fit ? preset : null;
    if (fit) this.fitView(preset);
    this.settingView = true;
    this.controls.update();
    this.settingView = false;
    this.dirty = true;
  }

  /**
   * Keeps the direction the eye looks in and moves the eye and its target so
   * that the robot and every camera's frustum are in the frame and centred,
   * at every pose of the episode (a frame every FIT_SECONDS): the view holds
   * while the episode plays. Before the robot is loaded the preset's
   * own eye stays (load fits).
   */
  private fitView(preset: ViewPreset) {
    if (!this.robot || !this.frames) return;
    const back = this.camera.position
      .clone()
      .sub(this.controls.target)
      .normalize();
    const right = new THREE.Vector3()
      .crossVectors(this.camera.up, back)
      .normalize();
    const up = new THREE.Vector3().crossVectors(back, right);
    if (this.fitExtent?.preset !== preset)
      this.fitExtent = {
        preset,
        seen: this.extentSeen(this.robot, right, up, back),
      };
    const seen = this.fitExtent.seen;
    if (!seen.length) return;

    const tanV = Math.tan((this.camera.fov * D2R) / 2) * FIT_FILL;
    const tanH = tanV * this.camera.aspect;
    // The nearest eye on the sight line through (x, y) that shows every
    // corner; the line is moved to the middle of what that eye sees, twice
    // (a near corner counts for more than a far one, so the middle depends
    // on the eye), and the eye is set for the last line.
    let x = 0;
    let y = 0;
    let distance = 0;
    let near = Infinity;
    let far = -Infinity;
    for (let i = 2; i < seen.length; i += 3) {
      near = Math.min(near, seen[i]);
      far = Math.max(far, seen[i]);
    }
    for (let pass = 0; pass < 3; pass++) {
      distance = -Infinity;
      for (let i = 0; i < seen.length; i += 3)
        distance = Math.max(
          distance,
          seen[i + 2] +
            Math.max(
              Math.abs(seen[i] - x) / tanH,
              Math.abs(seen[i + 1] - y) / tanV,
            ),
        );
      if (pass === 2) break;
      const span = [Infinity, -Infinity, Infinity, -Infinity];
      for (let i = 0; i < seen.length; i += 3) {
        const depth = distance - seen[i + 2];
        span[0] = Math.min(span[0], (seen[i] - x) / depth);
        span[1] = Math.max(span[1], (seen[i] - x) / depth);
        span[2] = Math.min(span[2], (seen[i + 1] - y) / depth);
        span[3] = Math.max(span[3], (seen[i + 1] - y) / depth);
      }
      // the frame's middle, at the depth of the corners' middle
      const depth = distance - (near + far) / 2;
      x += ((span[0] + span[1]) / 2) * depth;
      y += ((span[2] + span[3]) / 2) * depth;
    }
    const at = (depth: number) =>
      new THREE.Vector3()
        .addScaledVector(right, x)
        .addScaledVector(up, y)
        .addScaledVector(back, depth);
    this.controls.target.copy(at((near + far) / 2));
    this.camera.position.copy(at(distance));
  }

  /**
   * What fitView keeps in the frame, as (x right, y up, z towards the eye)
   * triples: at a frame every FIT_SECONDS of the episode, the corners of each
   * drawn mesh's own box and, of each camera's frustum, its lens and the
   * picture's corners. Not one box around everything: its empty corners would
   * push the eye away. Poses the robot and puts the shown frame back.
   */
  private extentSeen(
    robot: URDFRobot,
    right: THREE.Vector3,
    up: THREE.Vector3,
    back: THREE.Vector3,
  ): Float32Array {
    // what is drawn, each in its own axes
    const boxes: { object: THREE.Object3D; corners: THREE.Vector3[] }[] = [];
    robot.traverse((object) => {
      const geometry = (object as THREE.Mesh).geometry as
        | THREE.BufferGeometry
        | undefined;
      if (!geometry) return;
      if (!geometry.boundingBox) geometry.computeBoundingBox();
      const box = geometry.boundingBox;
      if (!box || box.isEmpty()) return;
      boxes.push({
        object,
        corners: Array.from(
          { length: 8 },
          (_, i) =>
            new THREE.Vector3(
              i & 1 ? box.max.x : box.min.x,
              i & 2 ? box.max.y : box.min.y,
              i & 4 ? box.max.z : box.min.z,
            ),
        ),
      });
    });
    const frusta = this.cameras.map((item) => {
      const picture = item.plane.geometry.getAttribute("position");
      return {
        item,
        corners: [
          new THREE.Vector3(),
          ...Array.from({ length: picture.count }, (_, i) =>
            new THREE.Vector3().fromBufferAttribute(picture, i),
          ),
        ],
      };
    });
    const { state, fps } = this.input;
    const perStep =
      Number.isFinite(fps) && fps > 0 ? Math.round(FIT_SECONDS * fps) : 1;
    const step = Math.max(
      1,
      Math.min(
        Math.ceil(state.length / FIT_POSES),
        Math.max(perStep, Math.ceil(state.length / FIT_POSES_MAX)),
      ),
    );
    const poses = Array.from(
      { length: Math.ceil(state.length / step) },
      (_, i) => i * step,
    );
    if (state.length && poses[poses.length - 1] !== state.length - 1)
      poses.push(state.length - 1);
    const perPose =
      boxes.length * 8 +
      frusta.reduce((sum, { corners }) => sum + corners.length, 0);
    const seen = new Float32Array(poses.length * perPose * 3);
    let filled = 0;
    const point = new THREE.Vector3();
    const frame = new THREE.Matrix4();
    const add = (corners: THREE.Vector3[], matrix: THREE.Matrix4) => {
      for (const corner of corners) {
        point.copy(corner).applyMatrix4(matrix);
        seen[filled++] = point.dot(right);
        seen[filled++] = point.dot(up);
        seen[filled++] = point.dot(back);
      }
    };
    for (const index of poses) {
      this.setJoints(robot, state[index]);
      this.setFingers(robot, state[index]);
      robot.updateMatrixWorld(true);
      for (const { object, corners } of boxes) add(corners, object.matrixWorld);
      for (const { item, corners } of frusta)
        add(
          corners,
          frame.multiplyMatrices(
            robot.links[item.camera.link].matrixWorld,
            item.mount,
          ),
        );
    }
    // back to the frame on show
    const shown = this.frameIndex;
    this.frameIndex = -1;
    if (shown >= 0) this.showFrame(shown);
    return seen;
  }

  private resize() {
    const { clientWidth: width, clientHeight: height } = this.input.container;
    if (!width || !height) return;
    const renderer = this.lease.renderer;
    renderer.setSize(width, height, false);
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    this.camera.aspect = width / height;
    this.camera.fov = fieldOfView(this.camera.aspect);
    this.camera.updateProjectionMatrix();
    // a fitted view fits the frame's new shape
    if (this.fitted) this.setView(this.fitted);
    this.resolution.set(width, height);
    for (const material of sharedMaterials.values())
      if (material instanceof LineMaterial)
        material.resolution.set(width, height);
    this.dirty = true;
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.observer.disconnect();
    this.visibility.disconnect();
    this.listeners.abort();
    this.controls.dispose();
    for (const item of this.cameras) {
      item.unbind?.();
      item.texture?.dispose();
      (item.plane.material as THREE.MeshBasicMaterial).map = null;
    }
    this.owned.forEach((resource) => resource.dispose());
    // the grid, materials, robot meshes and renderer stay for the next panel
    this.scene.clear();
    releaseRenderer(this.lease);
  }
}
