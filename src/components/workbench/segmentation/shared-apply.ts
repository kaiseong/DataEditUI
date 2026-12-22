import type {
  RobotBodyRef,
  SegmentationPreviewResult,
} from "@/lib/segmentation-api";
import type { SegmentationDraft } from "@/lib/segmentation-draft";

/** Output settings every camera of the workflow shares; objects stay per camera. */
export type SharedRender = {
  render_mode: NonNullable<SegmentationDraft["render_mode"]>;
  background_base64: string;
  edge_margin_px: number;
};

/** What the shared panel can ask one camera editor to do. */
export type ApplyHandle = {
  apply: () => Promise<void>;
  approve: () => Promise<void>;
  /**
   * Save (or, with null, remove) this camera's robot body object in its
   * workspace. False when the workspace is not ready or an edit is in progress.
   */
  setRobotObject: (
    ref: RobotBodyRef | null,
    releaseAgreed?: boolean,
  ) => Promise<boolean>;
  /**
   * How many approvals (batch items and previews) saving `ref` here would
   * release, without saving: 0 when nothing would change or it cannot be
   * saved now.
   */
  robotRelease: (ref: RobotBodyRef | null) => Promise<number>;
};

export type ApplyState = {
  configured: boolean;
  running: boolean;
  preview: SegmentationPreviewResult | null;
  approved: boolean;
  /** The workspace is loaded, so robot objects can be read and saved. */
  workspaceReady: boolean;
  /**
   * An object is being edited with unsaved changes (saving would discard
   * them), or a save is in flight.
   */
  editing: boolean;
  /** The robot body object saved in this camera's workspace. */
  robotObject: RobotBodyRef | null;
};

export function canApprove(state: ApplyState): boolean {
  return (
    !state.running &&
    !!state.preview &&
    !state.preview.selection_required &&
    !state.preview.review_blocked
  );
}

/**
 * One "apply to the selected episode" panel drives every camera editor: each
 * editor portals its results into `host` and registers its apply/approve.
 */
export type SharedApply = {
  host: HTMLElement | null;
  render: SharedRender;
  register: (videoKey: string, handle: ApplyHandle | null) => void;
  onState: (videoKey: string, state: ApplyState) => void;
};
