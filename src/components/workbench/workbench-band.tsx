"use client";

import { usePathname } from "next/navigation";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { LuArrowRight, LuClock } from "react-icons/lu";
import {
  activeJobsSnapshot,
  serverActiveJobsSnapshot,
  subscribeActiveJobs,
} from "@/lib/job-activity-store";
import {
  formatRemaining,
  jobLabel,
  runningEstimate,
} from "@/lib/job-presentation";
import { keepTitleBadge } from "@/lib/job-notifications";
import {
  activeNavKey,
  bandHeading,
  documentTitle,
} from "@/lib/workbench-navigation";
import type { Job } from "@/lib/workbench-api";
import { useOptionalDatasetContext } from "./dataset-context";

/**
 * True on the page for an unknown address: its path names no rail
 * item, even when it starts like one (/jobs/abc).
 */
export const UnknownAddressContext = createContext(false);

/** What the band's wait entry follows: a dataset's own job, or one job. */
export type BandWait =
  | { readonly datasetId: string }
  | { readonly jobId: string };

export type BandWaitEntry = {
  /** `jobLabel · N%` (or the label alone without an estimate) */
  readonly label: string;
  /** Whole-job percent, when the job reports one. */
  readonly percent: number | null;
  /** `약 M 남음`, `실행 중` or `대기 중 · N번째` (the server's queue place) */
  readonly detail: string;
};

/**
 * The dataset a job reads: `payload.dataset_id`, or `payload.spec.dataset_id`
 * for segmentation previews and batches (as job-progress.tsx reads it).
 */
export function jobInputDataset(job: Pick<Job, "payload">): string | null {
  const own = job.payload?.dataset_id;
  if (typeof own === "string" && own) return own;
  const spec = job.payload?.spec as { dataset_id?: unknown } | undefined;
  return typeof spec?.dataset_id === "string" && spec.dataset_id
    ? spec.dataset_id
    : null;
}

/**
 * The band's wait entry: the first running (else the first queued) active job
 * whose input is exactly this dataset, or the one job asked for. No match, no
 * entry: the rail's chip already says what the team is doing.
 */
export function bandWaitEntry(
  jobs: readonly Job[],
  wait: BandWait,
  now: number,
): BandWaitEntry | null {
  const mine = jobs.filter((job) =>
    "jobId" in wait
      ? job.id === wait.jobId
      : wait.datasetId !== "" && jobInputDataset(job) === wait.datasetId,
  );
  const job =
    mine.find((item) => item.status === "running") ??
    mine.find((item) => item.status === "queued");
  if (!job) return null;
  return waitEntry(job, now);
}

/** One job's wait text: the band's entry, and the rail chip's second line. */
export function waitEntry(job: Job, now: number): BandWaitEntry {
  const label = jobLabel(job);
  if (job.status === "queued")
    return {
      label,
      percent: null,
      detail:
        job.queue_position == null
          ? "대기 중"
          : `대기 중 · ${job.queue_position}번째`,
    };
  const estimate = runningEstimate(job, now);
  return {
    label: estimate ? `${label} · ${estimate.percent}%` : label,
    percent: estimate?.percent ?? null,
    detail:
      estimate?.remainingSeconds == null
        ? "실행 중"
        : `약 ${formatRemaining(estimate.remainingSeconds)} 남음`,
  };
}

/* The band's action host: a child component moves its own control here
   (createPortal), so each control exists once on the page. One band per
   page, so one host. */
let host: HTMLElement | null = null;
const hostListeners = new Set<() => void>();
function setHost(element: HTMLElement | null) {
  if (element === host) return;
  host = element;
  for (const listener of hostListeners) listener();
}
/** The host's ref: the band that leaves clears it only if it is still its own. */
function bindHost(element: HTMLDivElement | null) {
  if (!element) return;
  setHost(element);
  return () => {
    if (host === element) setHost(null);
  };
}
function subscribeHost(listener: () => void) {
  hostListeners.add(listener);
  return () => {
    hostListeners.delete(listener);
  };
}

/** Where a page's child puts a control that belongs in the band (or null). */
export function useBandHost(): HTMLElement | null {
  return useSyncExternalStore(
    subscribeHost,
    () => host,
    () => null,
  );
}

/** Media a frosted band must never blur. */
const MEDIA = "[data-media-well], video, canvas, img";
/** Media this small (icons, avatars) is no frame. */
const MEDIA_MIN = 32;

type Attributes = Pick<Element, "setAttribute" | "removeAttribute">;
type MediaEntry = Pick<
  IntersectionObserverEntry,
  "target" | "isIntersecting" | "boundingClientRect"
>;

/**
 * The observer callback: `data-over-media="true"` while any media box
 * intersects the band's box, absent otherwise.
 */
export function trackMedia(band: Attributes, under: Set<Element>) {
  return (entries: readonly MediaEntry[]) => {
    for (const entry of entries) {
      const { width, height } = entry.boundingClientRect;
      if (entry.isIntersecting && width > MEDIA_MIN && height > MEDIA_MIN)
        under.add(entry.target);
      else under.delete(entry.target);
    }
    if (under.size) band.setAttribute("data-over-media", "true");
    else band.removeAttribute("data-over-media");
  };
}

/** Watches the media in `main` against the band's own box while it sticks. */
function useMediaGuard(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const band = ref.current;
    if (!band || typeof IntersectionObserver === "undefined") return;
    const main = band.closest("main") ?? document.body;
    const under = new Set<Element>();
    const callback = trackMedia(band, under);
    let observer: IntersectionObserver | null = null;
    let frame = 0;
    let box = "";

    const watchNew = () => {
      for (const element of under)
        if (!element.isConnected) under.delete(element);
      if (!under.size) band.removeAttribute("data-over-media");
      if (observer)
        for (const element of main.querySelectorAll(MEDIA))
          observer.observe(element);
    };
    const build = () => {
      frame = 0;
      // In flow (narrow windows, the short /augment band), nothing passes
      // under the band.
      if (getComputedStyle(band).position !== "sticky") {
        observer?.disconnect();
        observer = null;
        box = "";
        under.clear();
        band.removeAttribute("data-over-media");
        return;
      }
      const rect = band.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      const height = document.documentElement.clientHeight;
      const next = [
        -rect.top,
        -(width - rect.right),
        -(height - rect.bottom),
        -rect.left,
      ]
        .map((value) => `${Math.round(value)}px`)
        .join(" ");
      if (next === box && observer) return watchNew();
      box = next;
      observer?.disconnect();
      under.clear();
      observer = new IntersectionObserver(callback, { rootMargin: next });
      watchNew();
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(build);
    };
    build();
    const resized = new ResizeObserver(schedule);
    resized.observe(band);
    const added = new MutationObserver(schedule);
    added.observe(main, { childList: true, subtree: true });
    // --notice-h is written on the shell's style: the sticky band moves.
    const shell = band.closest(".workbench-shell");
    if (shell)
      added.observe(shell, { attributes: true, attributeFilter: ["style"] });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      resized.disconnect();
      added.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [ref]);
}

function BandWaitView({ wait }: { wait: BandWait }) {
  const jobs = useSyncExternalStore(
    subscribeActiveJobs,
    activeJobsSnapshot,
    serverActiveJobsSnapshot,
  );
  // Re-read on every poll (a new snapshot); no live region (the chip is one).
  const entry = jobs.length ? bandWaitEntry(jobs, wait, Date.now()) : null;
  if (!entry) return null;
  return (
    <div className="workbench-band__wait">
      <LuClock aria-hidden />
      <div>
        <span>{entry.label}</span>
        <strong>{entry.detail}</strong>
      </div>
    </div>
  );
}

/** The arrow cell of a forward move (a band `next` that goes somewhere). */
export function BandArrow() {
  return (
    <span className="workbench-band__go" aria-hidden>
      <LuArrowRight />
    </span>
  );
}

/**
 * The page band: a frosted pane that sticks above the
 * sheets. Step numeral and the rail's label on dataset steps, the page name
 * on shared pages; the dataset line; the wait entry; page tools and at most
 * one forward move. Never a commit and never a floating child (no Hint): the
 * band clips its frost.
 */
export function WorkbenchBand({
  title,
  name,
  line,
  wait,
  tools,
  next,
}: {
  /** The page's own title where the route has no rail label (/viewer). */
  title?: string;
  /** The working dataset's name, first on the second line. */
  name?: string | null;
  /** The rest of the second line. */
  line?: ReactNode;
  wait?: BandWait | null;
  /** Page-wide secondary controls (the page's own elements). */
  tools?: ReactNode;
  /** One forward move: a link or a step change, never a submit. */
  next?: ReactNode;
}) {
  // null outside the app router (unit renders)
  const unknownAddress = useContext(UnknownAddressContext);
  const routePath = usePathname() ?? "";
  const pathname = unknownAddress ? "" : routePath;
  const heading = bandHeading(pathname);
  const text = heading.title ?? title;
  const ref = useRef<HTMLElement>(null);
  useMediaGuard(ref);
  // The tab and the history name the page and its dataset. The
  // root layout's <title> is written again after the first render: the
  // page's name is put back whenever the title changes to something else.
  const context = useOptionalDatasetContext();
  const datasetName = context?.datasetId ? context.dataset?.name : null;
  useEffect(() => {
    const wanted = documentTitle(text, datasetName);
    const apply = () => {
      const next = keepTitleBadge(document.title, wanted);
      if (document.title !== next) document.title = next;
    };
    apply();
    const changed = new MutationObserver(apply);
    changed.observe(document.head, {
      subtree: true,
      childList: true,
      characterData: true,
    });
    return () => changed.disconnect();
  }, [text, datasetName]);
  return (
    <header
      ref={ref}
      className="workbench-page__heading"
      data-route={activeNavKey(pathname) ?? undefined}
    >
      <i className="workbench-page__frost" aria-hidden />
      <div className="workbench-band__id">
        {heading.step !== null && (
          <span className="workbench-band__numeral" aria-hidden>
            {heading.step}
          </span>
        )}
        <div className="workbench-band__title">
          {text && <h1>{text}</h1>}
          {(name || line) && (
            <p className="workbench-band__line">
              {name && <strong title={name}>{name}</strong>}
              {line && <span>{line}</span>}
            </p>
          )}
        </div>
      </div>
      <div className="workbench-band__ahead">
        {wait && <BandWaitView wait={wait} />}
        {tools && <div className="workbench-band__tools">{tools}</div>}
        <div className="workbench-band__host" ref={bindHost} />
        {next}
      </div>
    </header>
  );
}
