import type { Dispatch, SetStateAction } from "react";
import { isTerminalJob } from "@/lib/job-status";
import { pageVisible } from "@/lib/use-polling";
import type { SegmentationSampleResult } from "@/lib/segmentation-api";
import {
  getJob,
  koreanFailureCause,
  publicJobError,
  WorkbenchApiError,
  type Job,
} from "@/lib/workbench-api";

/** Active drawing tool on the frame canvas. */
export type Tool = "positive" | "negative" | "box" | "brush";

/** Which object-guidance tab is open. */
export type EditorPanel = "instruction" | "labeling";

export const MAX_BACKGROUND_BYTES = 10 * 1024 * 1024;
export const BACKGROUND_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);
export { OUTPUT_NAME_PATTERN, outputNameProblem } from "@/lib/name-rules";

/**
 * Why a sample, apply, export or calibration job failed: the robot
 * body and segmentation checks' own Korean sentence as it is, otherwise the
 * guidance for the code (the server's English text stays in the job record),
 * then the first 8 characters of the job ID, which the job record finds.
 */
export function failedJobText(job: Job): string {
  const cause =
    job.error_code === "curation_failed"
      ? koreanFailureCause(job.error_message)
      : null;
  return `${cause ?? publicJobError(job.error_code, job.error_message, job.status)} (작업 ID ${job.id.slice(0, 8)})`;
}

export function jobMessage(job: Job | null): string {
  if (!job) return "";
  if (job.status === "failed") return `실패: ${failedJobText(job)}`;
  if (job.status === "succeeded") return "완료";
  if (job.status === "cancelled") return "취소됨";
  if (job.status === "interrupted") return "중단됨";
  if (job.cancellation_requested) return "취소 요청됨";
  return job.status === "queued" ? "대기 중" : "처리 중";
}

/**
 * Frame steps from the keyboard: ←/→ one frame, with Shift ten. Keys pressed
 * in a field, list or slider keep their own meaning.
 */
export function frameStepShortcut(event: {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  target: EventTarget | null;
}): number | null {
  if (event.ctrlKey || event.metaKey || event.altKey) return null;
  const element = event.target as {
    tagName?: string;
    isContentEditable?: boolean;
  } | null;
  if (
    element?.isContentEditable ||
    ["INPUT", "SELECT", "TEXTAREA"].includes(element?.tagName ?? "")
  )
    return null;
  const step = event.shiftKey ? 10 : 1;
  if (event.key === "ArrowLeft") return -step;
  if (event.key === "ArrowRight") return step;
  return null;
}

/**
 * The tab a key moves to in a tab list: ←/→ wrap around, Home/End go
 * to the ends; null for other keys.
 */
export function tabKeyTarget(
  key: string,
  index: number,
  count: number,
): number | null {
  if (count <= 0) return null;
  if (key === "ArrowRight") return (index + 1) % count;
  if (key === "ArrowLeft") return (index - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

/** Why a workspace save was refused, when it was a conflict to resolve. */
export type WorkspaceConflict = "revision" | "metadata";

export function workspaceConflict(message: string): WorkspaceConflict | null {
  if (message.includes("다른 화면에서 객체가 변경되었습니다"))
    return "revision";
  if (message.includes("원본 메타정보가 변경되었습니다")) return "metadata";
  return null;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function readRawBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("배경 이미지를 읽지 못했습니다."));
    reader.onload = () => {
      const value = String(reader.result ?? "");
      resolve(value.slice(value.indexOf(",") + 1));
    };
    reader.readAsDataURL(file);
  });
}

/** Failed status checks in a row that are tried again before giving up. */
export const JOB_POLL_RETRIES = 5;
/** Longest wait between two tries after failures. */
const JOB_POLL_RETRY_MAX_MS = 10_000;

/**
 * A status check worth trying again: no answer (network) or a server or
 * proxy error. A refusal (4xx, e.g. an unknown job) is final.
 */
export function transientPollError(error: unknown): boolean {
  return !(
    error instanceof WorkbenchApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

/**
 * Follow a job until it reaches a terminal status.
 *
 * `onUpdate` receives the initial job and every refreshed one. Polling stops
 * (returning null) as soon as `isCurrent` reports that the request was
 * superseded or the editor unmounted; no update is applied after that.
 * A failed status check is tried again up to `retries` times in a row, each
 * time waiting twice as long; `onRetry` hears the count, and 0 once a check
 * works again or the wait ends while failing (superseded or given up). The
 * job id never changes: the server job runs on meanwhile. A hidden tab asks
 * nothing: the next check waits until `whenVisible` (the tab shown again),
 * unless `pauseHidden` is false.
 */
export async function waitForJob(
  initial: Job,
  {
    onUpdate,
    isCurrent,
    fetchJob = getJob,
    sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
    intervalMs = 1200,
    retries = JOB_POLL_RETRIES,
    onRetry,
    pauseHidden = true,
    whenVisible = pageVisible,
  }: {
    onUpdate?: (job: Job) => void;
    isCurrent: () => boolean;
    fetchJob?: (id: string) => Promise<Job>;
    sleep?: (ms: number) => Promise<unknown>;
    intervalMs?: number;
    retries?: number;
    onRetry?: (failures: number) => void;
    /**
     * False keeps asking while the tab is hidden (as often as the browser
     * lets it): for a wait whose end sends a server follow-up, which a tab
     * closed before it showed again would never send.
     */
    pauseHidden?: boolean;
    whenVisible?: () => Promise<unknown>;
  },
): Promise<Job | null> {
  let job = initial;
  onUpdate?.(job);
  let failures = 0;
  try {
    while (!isTerminalJob(job.status)) {
      await sleep(
        failures
          ? Math.min(JOB_POLL_RETRY_MAX_MS, intervalMs * 2 ** failures)
          : intervalMs,
      );
      if (pauseHidden) await whenVisible();
      if (!isCurrent()) return null;
      let next: Job;
      try {
        next = await fetchJob(job.id);
      } catch (error) {
        if (!isCurrent()) return null;
        if (failures >= retries || !transientPollError(error)) throw error;
        failures += 1;
        onRetry?.(failures);
        continue;
      }
      if (!isCurrent()) return null;
      if (failures) {
        failures = 0;
        onRetry?.(0);
      }
      job = next;
      onUpdate?.(job);
    }
    return job;
  } finally {
    // A "trying again" notice never outlives the wait.
    if (failures) onRetry?.(0);
  }
}

const POLL_RETRY_TEXT = "작업 상태를 확인하지 못해 다시 연결하는 중";

/**
 * `onRetry` for waitForJob that shows "trying again" in a message slot and,
 * once a check works or the wait ends, puts back what the slot said before
 * (a message shown meanwhile stays).
 */
export function pollRetryNotice(
  say: Dispatch<SetStateAction<string | null>>,
): (failures: number) => void {
  // What the slot said when the notice came. Updaters may run twice (React
  // strict mode): both runs see the same message and keep the same one.
  let covered: string | null = null;
  return (failures) =>
    say((current) => {
      const shown = !!current?.startsWith(POLL_RETRY_TEXT);
      if (!failures) return shown ? covered : current;
      if (!shown) covered = current;
      return `${POLL_RETRY_TEXT}… (${failures}/${JOB_POLL_RETRIES}) 작업은 서버에서 계속됩니다.`;
    });
}

/**
 * Shows `text` on the status line as a failure: the line reads as an
 * alert while it shows that text, whatever words it uses.
 */
export function showFailure(
  text: string,
  setMessage: Dispatch<SetStateAction<string | null>>,
  setFailure: Dispatch<SetStateAction<string | null>>,
): void {
  setFailure(text);
  setMessage(text);
}

/** Finished candidate samples kept in memory (they never change), by id. */
const SAMPLE_RESULTS_KEPT = 64;
const sampleResults = new Map<string, SegmentationSampleResult>();

export function keepSampleResult(result: SegmentationSampleResult): void {
  sampleResults.delete(result.sample_id);
  sampleResults.set(result.sample_id, result);
  for (const id of sampleResults.keys()) {
    if (sampleResults.size <= SAMPLE_RESULTS_KEPT) break;
    sampleResults.delete(id);
  }
}

/** A finished sample seen before in this page, without asking the server. */
export function keptSampleResult(
  sampleId: string,
): SegmentationSampleResult | undefined {
  return sampleResults.get(sampleId);
}

/**
 * Episode frame shown at `time` in a constant-rate result video of
 * `frameCount` frames (its duration is frameCount / fps).
 */
export function videoFrameAt(
  time: number,
  duration: number,
  frameCount: number,
): number {
  if (!(frameCount > 0) || !(duration > 0) || !(time >= 0)) return 0;
  const frame = Math.floor((time * frameCount) / duration + 1e-6);
  return Math.min(frameCount - 1, Math.max(0, frame));
}

/** Playback time that shows episode frame `frame` (the middle of the frame). */
export function videoFrameTime(
  frame: number,
  duration: number,
  frameCount: number,
): number {
  if (!(frameCount > 0) || !(duration > 0)) return 0;
  const shown = Math.min(frameCount - 1, Math.max(0, Math.round(frame)));
  return ((shown + 0.5) * duration) / frameCount;
}

/**
 * Pause a result video on episode frame `frame` (a review signal's frame);
 * a video whose length is not known yet goes there once it is.
 */
export function seekVideoToFrame(
  video: Pick<
    HTMLMediaElement,
    "duration" | "currentTime" | "pause" | "addEventListener"
  >,
  frame: number,
  frameCount: number,
): void {
  video.pause();
  const go = () => {
    video.currentTime = videoFrameTime(frame, video.duration, frameCount);
  };
  if (video.duration > 0) go();
  else video.addEventListener("loadedmetadata", go, { once: true });
}

/** What linking needs of a video element. */
export type LinkedVideo = Pick<
  HTMLMediaElement,
  | "paused"
  | "currentTime"
  | "playbackRate"
  | "play"
  | "pause"
  | "addEventListener"
  | "removeEventListener"
>;

/** Put `other` on `source`'s time unless it is there already. */
function alignVideo(source: LinkedVideo, other: LinkedVideo): void {
  if (Math.abs(other.currentTime - source.currentTime) > 1e-3)
    other.currentTime = source.currentTime;
}

/**
 * Play two result videos together: play, pause, a new position and the speed
 * of either one go to the other; playing or pausing one also puts the other
 * on the same time, so both show the same frame. Linking puts the second
 * where the first is (time, speed, playing or paused): they may have moved
 * apart unlinked. Returns the function that unlinks them.
 */
export function linkVideos(
  first: LinkedVideo,
  second: LinkedVideo,
): () => void {
  alignVideo(first, second);
  if (second.playbackRate !== first.playbackRate)
    second.playbackRate = first.playbackRate;
  if (first.paused && !second.paused) second.pause();
  else if (!first.paused && second.paused)
    void second.play().catch(() => undefined);
  const follow = (source: LinkedVideo, other: LinkedVideo) => {
    const align = () => alignVideo(source, other);
    return (event: Event) => {
      if (event.type === "play") {
        // Started here: the other starts from the same frame.
        if (other.paused) {
          align();
          void other.play().catch(() => undefined);
        }
      } else if (event.type === "pause") {
        align();
        if (!other.paused) other.pause();
      } else if (event.type === "seeking") {
        align();
      } else if (other.playbackRate !== source.playbackRate) {
        other.playbackRate = source.playbackRate;
      }
    };
  };
  const events = ["play", "pause", "seeking", "ratechange"] as const;
  const fromFirst = follow(first, second);
  const fromSecond = follow(second, first);
  for (const name of events) {
    first.addEventListener(name, fromFirst);
    second.addEventListener(name, fromSecond);
  }
  return () => {
    for (const name of events) {
      first.removeEventListener(name, fromFirst);
      second.removeEventListener(name, fromSecond);
    }
  };
}

/** Review overlay written next to a preview (boxes and SAM scores per frame). */
export type ReviewOverlay = {
  frame_count: number;
  tracks: Array<{
    candidate_id: string;
    object_id: number | null;
    target: "protect" | "replace" | null;
    anchored?: boolean;
    boxes: Array<[number, number, number, number] | null>;
    scores: Array<number | null>;
  }>;
};

export type OverlayLabel = {
  box: [number, number, number, number];
  text: string;
  target: "protect" | "replace" | null;
};

/** "이름(번호)" for an object with a name, "객체 N" otherwise. */
export function objectLabel(
  objectId: number | null | undefined,
  names: Record<number, string> = {},
): string {
  if (objectId == null) return "객체";
  const name = names[objectId]?.trim();
  return name && name !== `객체 ${objectId}`
    ? `${name}(${objectId})`
    : `객체 ${objectId}`;
}

/**
 * The object a candidate belongs to and its SAM track: "plug(6) · 후보 3".
 * Candidate ids are "<object>-<track>"; `objectId` wins when it is known.
 */
export function candidateLabel(
  candidateId: string | null | undefined,
  names: Record<number, string> = {},
  objectId?: number | null,
): string {
  const parts = /^(\d+)-(\d+)$/.exec(candidateId ?? "");
  if (!parts) return candidateId ? `후보 ${candidateId}` : "후보";
  return `${objectLabel(objectId ?? Number(parts[1]), names)} · 후보 ${parts[2]}`;
}

/** A candidate's SAM track alone, "후보 3", where its object is named nearby. */
export function candidateTrackLabel(candidateId: string): string {
  const parts = /^(\d+)-(\d+)$/.exec(candidateId);
  return `후보 ${parts ? parts[2] : candidateId}`;
}

const SHOWN_INSTRUCTION = 24;

/**
 * Names to show for objects (display only, never saved): the object's own
 * name, else its Instruction words in quotes, so an unnamed object still
 * says what it is.
 */
export function objectDisplayNames(
  objects: Array<{
    object_id: number;
    name?: string | null;
    prompts?: Array<{ text?: string | null }>;
  }>,
): Record<number, string> {
  const names: Record<number, string> = {};
  for (const item of objects) {
    const name = item.name?.trim();
    if (name && name !== `객체 ${item.object_id}`) {
      names[item.object_id] = name;
      continue;
    }
    const text = item.prompts?.find((prompt) => prompt.text?.trim())?.text;
    if (text) names[item.object_id] = `“${shortText(text.trim())}”`;
  }
  return names;
}

function shortText(text: string): string {
  const chars = Array.from(text);
  return chars.length > SHOWN_INSTRUCTION
    ? `${chars.slice(0, SHOWN_INSTRUCTION - 1).join("")}…`
    : text;
}

/** Boxes and "name score" labels of the tracks visible on `frame`. */
export function overlayLabels(
  overlay: ReviewOverlay | null,
  frame: number,
  names: Record<number, string> = {},
): OverlayLabel[] {
  if (!overlay) return [];
  return overlay.tracks.flatMap((track) => {
    const box = track.boxes[frame];
    if (!box) return [];
    const name =
      track.object_id != null
        ? (names[track.object_id] ?? `객체 ${track.object_id}`)
        : track.candidate_id;
    const score = track.scores[frame];
    const value =
      score != null ? score.toFixed(2) : track.anchored ? "확정" : "-";
    return [{ box, text: `${name} ${value}`, target: track.target }];
  });
}
