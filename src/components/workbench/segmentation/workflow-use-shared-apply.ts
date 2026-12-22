"use client";

import { useCallback, useRef, useState } from "react";
import type { RobotBodyRef } from "@/lib/segmentation-api";
import type { ApplyHandle, ApplyState, SharedRender } from "./shared-apply";

/**
 * Step 1's "선택 에피소드 전체 적용": the render settings every camera shares
 * (always a black background; only the edge margin is the user's),
 * and each camera editor's apply handle, state and result host.
 */
export function useWorkflowSharedApply() {
  const [sharedRender, setSharedRender] = useState<SharedRender>({
    render_mode: "black",
    background_base64: "",
    edge_margin_px: 0,
  });
  const [applyHosts, setApplyHosts] = useState<
    Record<string, HTMLElement | null>
  >({});
  const [applyStates, setApplyStates] = useState<Record<string, ApplyState>>(
    {},
  );
  const [applyMessage, setApplyMessage] = useState<string | null>(null);
  const applyHandles = useRef<Record<string, ApplyHandle>>({});
  const registerApply = useCallback(
    (videoKey: string, handle: ApplyHandle | null) => {
      if (handle) applyHandles.current[videoKey] = handle;
      else delete applyHandles.current[videoKey];
    },
    [],
  );
  const reportApply = useCallback((videoKey: string, state: ApplyState) => {
    setApplyStates((current) => ({ ...current, [videoKey]: state }));
  }, []);
  // The robot body bar saves or removes the robot object through each editor
  // (releaseAgreed: the person agreed once to what it releases in all of them).
  const applyRobot = useCallback(
    async (
      targets: Record<string, RobotBodyRef | null>,
      releaseAgreed = false,
    ) => {
      await Promise.all(
        Object.entries(targets).map(([key, ref]) =>
          applyHandles.current[key]?.setRobotObject(ref, releaseAgreed),
        ),
      );
    },
    [],
  );
  // ... and asks first how many approvals that would release, all cameras
  // together; null while a camera's editor is not there (yet) to ask.
  const robotRelease = useCallback(
    async (
      targets: Record<string, RobotBodyRef | null>,
    ): Promise<number | null> => {
      const keys = Object.keys(targets);
      if (keys.some((key) => !applyHandles.current[key])) return null;
      const counts = await Promise.all(
        keys.map((key) => applyHandles.current[key].robotRelease(targets[key])),
      );
      return counts.reduce((sum, value) => sum + value, 0);
    },
    [],
  );
  // One stable ref callback per camera; a fresh one each render would detach
  // and reattach the host, update state and render again forever.
  const applyHostRefs = useRef<
    Record<string, (node: HTMLElement | null) => void>
  >({});
  const applyHostRef = (videoKey: string) =>
    (applyHostRefs.current[videoKey] ??= (node) =>
      setApplyHosts((current) =>
        current[videoKey] === node ? current : { ...current, [videoKey]: node },
      ));

  return {
    sharedRender,
    setSharedRender,
    applyHosts,
    applyStates,
    applyMessage,
    setApplyMessage,
    applyHandles,
    registerApply,
    reportApply,
    applyRobot,
    robotRelease,
    applyHostRef,
  };
}
