"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  LuCircleCheck,
  LuCircleDashed,
  LuInfo,
  LuLoaderCircle,
} from "react-icons/lu";

import { Hint } from "../hint";
import { JobProgress } from "../job-progress";
import { getJob, isTerminalJob, type Job } from "@/lib/workbench-api";
import {
  createRobotBodyCalibration,
  listRobotBodyCalibrations,
  listRobotBodyProfiles,
  robotBodySheetUrl,
  type RobotBodyCalibration,
  type RobotBodyProfile,
  type RobotBodyRef,
} from "@/lib/segmentation-api";
import {
  activeCalibration,
  calibrationScoreText,
  cameraRoles,
  defaultAngles,
  pickCalibration,
  ROBOT_ROLE_LABELS,
  robotTargets,
  sameRobotRef,
  type RobotBodySettings,
} from "@/lib/segmentation-robot";
import type { ApplyState } from "./shared-apply";
import { errorText, jobMessage, pollRetryNotice, waitForJob } from "./support";

/** Asked before 캘리브레이션 다시 실행 sends the job. */
export const RERUN_CALIBRATION =
  "캘리브레이션을 다시 실행할까요? GPU에서 약 4분 걸립니다. 끝나면 이 데이터셋에서 새로 하는 작업(샘플·적용)은 새 캘리브레이션을 씁니다.";

/**
 * Saving the robot body objects would release approvals: the standing notice,
 * its button and the one question that button asks. `released` is null when
 * the count could not be read.
 */
export function robotReleaseWords(
  targets: Record<string, RobotBodyRef | null>,
  released: number | null,
): { notice: string; button: string; question: string } {
  const cameras = Object.keys(targets).length;
  const removing = Object.values(targets).every((ref) => ref === null);
  const what = removing
    ? `카메라 ${cameras}대의 로봇 몸체 객체를 지우면`
    : `카메라 ${cameras}대의 로봇 몸체 객체를 지금 캘리브레이션으로 바꾸면`;
  const release =
    released === null
      ? "승인이 해제될 수 있습니다(해제될 승인 수를 미리 확인하지 못했습니다)"
      : `승인 ${released}건이 해제됩니다`;
  return {
    notice: removing
      ? `${what} ${release}. 그래서 아직 지우지 않았습니다.`
      : `저장된 로봇 몸체 객체가 지금 캘리브레이션과 다릅니다. ${what} ${release}. 그래서 아직 바꾸지 않았습니다.`,
    button: removing ? "모든 카메라에서 지우기" : "모든 카메라 바꾸기",
    question: `${what} ${release}. 다시 적용·승인해야 내보낼 수 있습니다. 계속할까요?`,
  };
}

type Props = {
  datasetId: string;
  datasetFingerprint: string | null;
  /** The workflow's cameras, in display order. */
  videoKeys: string[];
  /** The user's profile; null when none is chosen yet. */
  profileId: string | null;
  configured: boolean;
  settings: RobotBodySettings;
  onChange: (settings: RobotBodySettings) => void;
  /** Each camera editor's state (workspace, robot object, editing). */
  cameras: Record<string, ApplyState | undefined>;
  /**
   * Save or remove the robot object in the given cameras' workspaces;
   * `releaseAgreed` when the person already agreed to what that releases.
   */
  applyRobot: (
    targets: Record<string, RobotBodyRef | null>,
    releaseAgreed?: boolean,
  ) => Promise<void>;
  /**
   * How many approvals that save would release, all cameras together; null
   * while a camera's editor is not ready to be asked.
   */
  robotRelease: (
    targets: Record<string, RobotBodyRef | null>,
  ) => Promise<number | null>;
  /** True outside step 1 or while a batch episode is under review: objects are not touched. */
  paused?: boolean;
};

/**
 * One switch for the dataset: robot body masks from the robot state, with the
 * recording pose (torso and head angles) right below it and the calibration
 * that pose needs. Checking it saves a robot object in every camera whose role
 * the name reveals; unchecking removes them again.
 */
export function RobotBodyBar({
  datasetId,
  datasetFingerprint,
  videoKeys,
  profileId,
  configured,
  settings,
  onChange,
  cameras,
  applyRobot,
  robotRelease,
  paused = false,
}: Props) {
  const [profiles, setProfiles] = useState<RobotBodyProfile[]>([]);
  const [robotProfileId, setRobotProfileId] = useState<string | null>(null);
  const [mine, setMine] = useState<RobotBodyCalibration[]>([]);
  const [others, setOthers] = useState<RobotBodyCalibration[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [job, setJob] = useState<Job | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const mounted = useRef(true);
  const generation = useRef(0);
  const syncing = useRef(false);
  const followed = useRef<string | null>(null);
  // The robot objects that would release approvals: asked by a button, never on load.
  const [pending, setPending] = useState<{
    targets: Record<string, RobotBodyRef | null>;
    released: number | null;
  } | null>(null);
  // The targets last checked, so a check runs once per change, not per render.
  const checkedTargets = useRef<string | null>(null);
  // The switch was just pressed: its question comes now, once.
  const askNow = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const profile = useMemo(
    () =>
      profiles.find((item) => item.id === robotProfileId) ??
      profiles[0] ??
      null,
    [profiles, robotProfileId],
  );

  useEffect(() => {
    let active = true;
    listRobotBodyProfiles()
      .then((items) => {
        if (active && mounted.current) setProfiles(items);
      })
      .catch((error) => mounted.current && setMessage(errorText(error)));
    return () => {
      active = false;
    };
  }, []);

  const reload = useCallback(async () => {
    if (!profileId || !profile) return;
    const current = ++generation.current;
    try {
      const [own, all] = await Promise.all([
        listRobotBodyCalibrations(profileId, { datasetId }),
        listRobotBodyCalibrations(profileId, { robotProfileId: profile.id }),
      ]);
      if (!mounted.current || current !== generation.current) return;
      setMine(own);
      setOthers(all.filter((item) => item.dataset_id !== datasetId));
      setLoaded(true);
    } catch (error) {
      if (mounted.current) setMessage(errorText(error));
    }
  }, [datasetId, profile, profileId]);
  useEffect(() => {
    void reload();
  }, [reload]);

  const defaults = useMemo(() => defaultAngles(mine, profile), [mine, profile]);
  const torso = settings.torso_deg ?? defaults.torso_deg;
  const head = settings.head_deg ?? defaults.head_deg;
  const { roles, skipped } = useMemo(
    () => cameraRoles(videoKeys, profile),
    [videoKeys, profile],
  );
  const headKey = Object.entries(roles).find(
    ([, role]) => role === "head",
  )?.[0];
  const selected = useMemo(
    () => pickCalibration(mine, others, profile?.id ?? null, torso, head),
    [mine, others, profile, torso, head],
  );
  const running = useMemo(() => activeCalibration(mine), [mine]);
  const anySaved = videoKeys.some((key) => !!cameras[key]?.robotObject);
  const enabled = settings.enabled ?? anySaved;
  const runningJob = job && !isTerminalJob(job.status) ? job : null;

  // Follow a calibration started earlier (another tab, a reload) until it ends.
  useEffect(() => {
    if (!running || runningJob || followed.current === running.id) return;
    followed.current = running.id;
    let active = true;
    getJob(running.id)
      .then((initial) =>
        waitForJob(initial, {
          onUpdate: (value) => active && mounted.current && setJob(value),
          isCurrent: () => active && mounted.current,
          intervalMs: 2500,
          onRetry: pollRetryNotice(setMessage),
        }),
      )
      .then((finished) => {
        if (!active || !mounted.current) return;
        if (finished && finished.status !== "succeeded")
          setMessage(`캘리브레이션 ${jobMessage(finished)}`);
        void reload();
      })
      .catch(
        (error) => active && mounted.current && setMessage(errorText(error)),
      );
    return () => {
      active = false;
    };
  }, [running, runningJob, reload]);

  // Keep every camera's robot object in step with the switch and the
  // calibration, in step 1 only. A change that releases no approval is saved
  // silently; one that would release approvals waits for the notice's button
  // (or, right after the switch was pressed, asks once).
  useEffect(() => {
    if (paused) {
      // Approvals may change in steps 2 and 3: count again back in step 1.
      checkedTargets.current = null;
      return;
    }
    if (!loaded || syncing.current) return;
    const ask = askNow.current;
    askNow.current = false;
    const targets: Record<string, RobotBodyRef | null> = {};
    const wanted = enabled && selected ? robotTargets(roles, selected) : null;
    if (enabled && !selected) return; // nothing to point the objects at yet
    for (const key of videoKeys) {
      const state = cameras[key];
      if (!state?.workspaceReady || state.editing) continue;
      const desired = wanted?.[key] ?? null;
      if (!sameRobotRef(state.robotObject, desired)) targets[key] = desired;
    }
    if (!Object.keys(targets).length) {
      checkedTargets.current = null;
      setPending(null);
      return;
    }
    const signature = JSON.stringify(targets);
    if (signature === checkedTargets.current) return;
    checkedTargets.current = signature;
    setPending(null);
    syncing.current = true;
    (async () => {
      let released: number | null = null;
      try {
        const counted = await robotRelease(targets);
        if (counted === null) {
          // An editor is still mounting: its report runs this again.
          checkedTargets.current = null;
          return;
        }
        released = counted;
      } catch {
        released = null; // said as "could not read the count"
      }
      if (!mounted.current) return;
      if (
        released === 0 ||
        (ask && window.confirm(robotReleaseWords(targets, released).question))
      ) {
        await applyRobot(targets, true);
        return;
      }
      setPending({ targets, released });
    })()
      .catch((error) => mounted.current && setMessage(errorText(error)))
      .finally(() => {
        syncing.current = false;
      });
  }, [
    paused,
    loaded,
    enabled,
    selected,
    roles,
    videoKeys,
    cameras,
    applyRobot,
    robotRelease,
  ]);

  /**
   * The notice's button: counts the approvals again (they may have grown
   * since the notice), asks once for every camera with that count, then saves.
   */
  async function applyPending() {
    if (!pending || syncing.current) return;
    const { targets } = pending;
    syncing.current = true;
    try {
      let released: number | null;
      try {
        released = await robotRelease(targets);
      } catch {
        released = null; // said as "could not read the count"
      }
      if (!mounted.current) return;
      setPending({ targets, released });
      if (
        released !== 0 &&
        !window.confirm(robotReleaseWords(targets, released).question)
      )
        return;
      setPending(null);
      await applyRobot(targets, true);
    } catch (error) {
      if (mounted.current) setMessage(errorText(error));
    } finally {
      syncing.current = false;
    }
  }

  async function runCalibration() {
    if (!profile || !profileId) return;
    if (!headKey) {
      setMessage(
        "머리(front) 카메라를 이름으로 찾지 못했습니다. 카메라 이름에 front/head가 필요합니다.",
      );
      return;
    }
    setMessage(null);
    try {
      const wrist = (role: "left_wrist" | "right_wrist") =>
        Object.entries(roles).find(([, value]) => value === role)?.[0] ?? null;
      const created = await createRobotBodyCalibration({
        profile_id: profileId,
        idempotency_key: crypto.randomUUID(),
        dataset_id: datasetId,
        // the page may not know the fingerprint yet; the server records its own
        fingerprint: datasetFingerprint || null,
        robot_profile_id: profile.id,
        torso_deg: torso,
        head_deg: head,
        cameras: {
          head: headKey,
          left_wrist: wrist("left_wrist"),
          right_wrist: wrist("right_wrist"),
        },
      });
      followed.current = created.id;
      const finished = await waitForJob(created, {
        onUpdate: (value) => mounted.current && setJob(value),
        isCurrent: () => mounted.current,
        intervalMs: 2500,
        onRetry: pollRetryNotice(setMessage),
      });
      if (finished && finished.status !== "succeeded")
        setMessage(`캘리브레이션 ${jobMessage(finished)}`);
      await reload();
    } catch (error) {
      if (mounted.current) setMessage(errorText(error));
    }
  }

  function toggle(checked: boolean) {
    if (
      !checked &&
      anySaved &&
      !window.confirm("모든 카메라의 로봇 몸체 객체를 삭제할까요?")
    )
      return;
    setMessage(null);
    askNow.current = true;
    onChange({ ...settings, enabled: checked });
  }

  const angleInput = (
    values: number[],
    field: "torso_deg" | "head_deg",
    label: string,
  ) =>
    values.map((value, index) => (
      <input
        key={`${field}-${index}`}
        type="number"
        step="0.01"
        aria-label={`${label} ${index}`}
        className="workbench-input w-20"
        value={value}
        disabled={!!runningJob}
        onChange={(event) => {
          const next = [...values];
          next[index] = Number.isFinite(event.target.valueAsNumber)
            ? event.target.valueAsNumber
            : 0;
          onChange({ ...settings, [field]: next });
        }}
      />
    ));

  const busy = !!runningJob || !!running;
  let status: ReactNode;
  if (busy) {
    status = (
      <span role="status" className="segmentation-robot-body__state">
        <LuLoaderCircle className="animate-spin" aria-hidden />
        캘리브레이션 중 · {runningJob ? jobMessage(runningJob) : "대기 중"}
      </span>
    );
  } else if (selected) {
    status = (
      <>
        <span
          role="status"
          className="segmentation-robot-body__state"
          data-tone="ok"
        >
          <LuCircleCheck aria-hidden />
          {selected.dataset_id !== datasetId
            ? `데이터셋 ${selected.dataset_name ?? selected.dataset_id}의 캘리브레이션 재사용 · `
            : "캘리브레이션 완료 · "}
          {new Date(selected.created_at).toLocaleDateString("ko-KR")}
        </span>
        {calibrationScoreText(selected) && (
          // The end edge: the row ends at the sheet's right side.
          <Hint label="캘리브레이션 점수" align="end">
            {new Date(selected.created_at).toLocaleString("ko-KR")} ·{" "}
            {calibrationScoreText(selected)}
          </Hint>
        )}
        {profileId && (
          <a
            className="segmentation-link"
            href={robotBodySheetUrl(selected.id, profileId)}
            target="_blank"
            rel="noreferrer"
          >
            확인 시트
          </a>
        )}
        <button
          type="button"
          className="workbench-button"
          disabled={!configured}
          onClick={() => {
            // A GPU job of minutes whose result new work then uses: asked.
            if (window.confirm(RERUN_CALIBRATION)) void runCalibration();
          }}
        >
          캘리브레이션 다시 실행
        </button>
      </>
    );
  } else {
    status = (
      <>
        <span role="status" className="segmentation-robot-body__state">
          <LuCircleDashed aria-hidden />
          {mine.some((item) => item.status === "succeeded")
            ? "이 각도의 캘리브레이션이 없습니다. 실행하면 로봇 객체가 새 캘리브레이션으로 바뀝니다."
            : "캘리브레이션이 없습니다. 한 번 실행하면(GPU 약 4분) 모든 카메라에 로봇 객체가 만들어집니다."}
        </span>
        <button
          type="button"
          className="workbench-button workbench-button--primary"
          disabled={!configured || !profile || !profileId || !loaded}
          onClick={() => void runCalibration()}
        >
          캘리브레이션 실행
        </button>
      </>
    );
  }

  return (
    <section className="segmentation-robot-body" aria-label="로봇 몸체 마스크">
      {/* Row 1: the switch and how the calibration stands. */}
      <div className="segmentation-robot-body__row">
        <label className="segmentation-checkbox">
          <input
            type="checkbox"
            checked={enabled}
            disabled={!profile || !profileId}
            onChange={(event) => toggle(event.target.checked)}
          />{" "}
          로봇 몸체 마스크 포함
        </label>
        {enabled && profile && (
          <div className="segmentation-robot-body__status">{status}</div>
        )}
      </div>
      {/* Row 2: which robot, and the pose behind a disclosure. */}
      <div className="segmentation-robot-body__row">
        <span className="segmentation-note">
          {profile?.label ?? "로봇 프로필 불러오는 중…"} · 관절 상태 기반 · 모든
          카메라
        </span>
        {profiles.length > 1 && (
          <label className="segmentation-note">
            로봇 프로필{" "}
            <select
              className="workbench-input"
              value={profile?.id ?? ""}
              onChange={(event) =>
                setRobotProfileId(event.target.value || null)
              }
            >
              {profiles.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {enabled && profile && (
          <details className="segmentation-robot-body__advanced">
            <summary>고급: 관절 각도 · 카메라 역할</summary>
            <div className="segmentation-robot-body__angles">
              <span>몸통(°)</span>
              {angleInput(torso, "torso_deg", "torso")}
              <span>머리(°)</span>
              {angleInput(head, "head_deg", "head")}
              <button
                type="button"
                className="workbench-button"
                disabled={!!runningJob}
                onClick={() =>
                  onChange({
                    ...settings,
                    torso_deg: [...profile.default_torso_deg],
                    head_deg: [...profile.default_head_deg],
                  })
                }
              >
                기본값(READY)
              </button>
            </div>
            <p className="segmentation-note">
              카메라:{" "}
              {Object.entries(roles)
                .map(([key, role]) => `${key} → ${ROBOT_ROLE_LABELS[role]}`)
                .join(" · ")}
              {skipped.length
                ? ` · 제외: ${skipped.join(", ")} (이름에 front/left/right가 없음)`
                : ""}
            </p>
          </details>
        )}
      </div>
      {enabled && profile && runningJob && (
        <JobProgress
          job={runningJob}
          compact
          currentProfileId={profileId ?? undefined}
          onJobUpdate={setJob}
        />
      )}
      {pending && !paused && (
        <p className="segmentation-notice" role="status">
          <LuInfo aria-hidden />
          <span>
            {robotReleaseWords(pending.targets, pending.released).notice}{" "}
          </span>
          <button
            type="button"
            className="workbench-button"
            onClick={() => void applyPending()}
          >
            {robotReleaseWords(pending.targets, pending.released).button}
          </button>
        </p>
      )}
      {message && (
        <p className="workbench-live-message" role="alert">
          {message}
        </p>
      )}
    </section>
  );
}
