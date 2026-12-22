import React, {
  createContext,
  useContext,
  useRef,
  useState,
  useCallback,
  useEffect,
  useMemo,
} from "react";
import {
  DEFAULT_PLAYBACK_RATE,
  normalizePlaybackRate,
  storePlaybackRate,
  storedPlaybackRate,
} from "@/lib/playback-rate";

// No frames when a timestamp is missing, out of order or outside the episode.
// Frames are not made up from duration * FPS: the duration may include padding.
export function validFrameTimeline(
  timestamps: readonly number[],
  duration: number,
): readonly number[] {
  return timestamps.every(
    (t, i) =>
      Number.isFinite(t) &&
      t >= 0 &&
      t <= duration &&
      (i === 0 || t > timestamps[i - 1]),
  )
    ? timestamps
    : [];
}

// `external` (default) — user-initiated seek (slider drag, chart click,
//                        loop boundary reset). Bumps `externalSeekVersion`
//                        so sync effects know to drive every video to the
//                        new position.
// `video`              — the primary video reporting its own currentTime
//                        via timeupdate. Does NOT bump the version; the
//                        sync effect should treat the change as a status
//                        report, not a command.
type TimeUpdateSource = "external" | "video";

type TimeContextType = {
  currentTime: number;
  seek: (t: number, source?: TimeUpdateSource) => void;
  // Monotonically increasing counter that bumps on every `external` seek.
  // Sync effects compare the current value against a stored ref to detect
  // user-initiated seeks without relying on heuristics like "did the time
  // jump by more than 0.3s".
  externalSeekVersion: number;
  subscribe: (cb: (t: number) => void) => () => void;
  isPlaying: boolean;
  setIsPlaying: React.Dispatch<React.SetStateAction<boolean>>;
  duration: number;
  setDuration: React.Dispatch<React.SetStateAction<number>>;
  // Playback speed shared by every video (0.25–3, step 0.25), remembered per browser.
  playbackRate: number;
  setPlaybackRate: (rate: number) => void;
};

const TimeContext = createContext<TimeContextType | undefined>(undefined);
type TimeActions = Pick<TimeContextType, "seek" | "setIsPlaying">;
const TimeActionsContext = createContext<TimeActions | undefined>(undefined);
// The episode's source frame times, in order; empty when they are not known.
const FrameTimelineContext = createContext<readonly number[] | undefined>(
  undefined,
);

export function useTimeActions() {
  const ctx = useContext(TimeActionsContext);
  if (!ctx)
    throw new Error("useTimeActions must be used within a TimeProvider");
  return ctx;
}

export function useFrameTimeline() {
  const ctx = useContext(FrameTimelineContext);
  if (!ctx)
    throw new Error("useFrameTimeline must be used within a TimeProvider");
  return ctx;
}

export const useTime = () => {
  const ctx = useContext(TimeContext);
  if (!ctx) throw new Error("useTime must be used within a TimeProvider");
  return ctx;
};

const TIME_RENDER_THROTTLE_MS = 80;
const NO_FRAMES: readonly number[] = [];

export const TimeProvider: React.FC<{
  children: React.ReactNode;
  duration: number;
  frameTimestamps?: readonly number[];
}> = ({ children, duration: initialDuration, frameTimestamps = NO_FRAMES }) => {
  const [currentTime, setCurrentTimeState] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [duration, setDuration] = useState(initialDuration);
  const [externalSeekVersion, setExternalSeekVersion] = useState(0);
  // Start at 1× on the server and first client render, then adopt the stored
  // choice, so hydration never sees two different values.
  const [playbackRate, setPlaybackRateState] = useState(DEFAULT_PLAYBACK_RATE);
  useEffect(() => {
    setPlaybackRateState(storedPlaybackRate());
  }, []);
  const setPlaybackRate = useCallback((rate: number) => {
    const next = normalizePlaybackRate(rate);
    setPlaybackRateState(next);
    storePlaybackRate(next);
  }, []);
  const timeline = useMemo(
    () => validFrameTimeline(frameTimestamps, duration),
    [frameTimestamps, duration],
  );
  const listeners = useRef<Set<(t: number) => void>>(new Set());

  // Keep the authoritative time in a ref so subscribers and sync effects
  // always see the latest value without waiting for a React render cycle.
  const timeRef = useRef(0);
  const rafId = useRef<number | null>(null);
  const lastRenderTime = useRef(0);

  const updateTime = useCallback(
    (t: number, source: TimeUpdateSource = "external") => {
      if (!Number.isFinite(t)) return;
      const boundedTime = Math.min(Math.max(0, t), duration);
      timeRef.current = boundedTime;
      listeners.current.forEach((fn) => fn(boundedTime));

      if (source === "external") {
        lastRenderTime.current = performance.now();
        setCurrentTimeState(boundedTime);
        setExternalSeekVersion((v) => v + 1);
        return;
      }

      // Throttle React state updates — during playback, timeupdate fires ~4×/sec
      // per video. Coalescing into rAF + a minimum interval avoids cascading
      // re-renders across PlaybackBar, charts, etc.
      if (rafId.current === null) {
        rafId.current = requestAnimationFrame(() => {
          rafId.current = null;
          const now = performance.now();
          if (now - lastRenderTime.current >= TIME_RENDER_THROTTLE_MS) {
            lastRenderTime.current = now;
            setCurrentTimeState(timeRef.current);
          }
        });
      }
    },
    [duration],
  );

  const actions = useMemo(
    () => ({ seek: updateTime, setIsPlaying }),
    [updateTime],
  );
  // Flush any pending rAF on unmount
  useEffect(() => {
    return () => {
      if (rafId.current !== null) cancelAnimationFrame(rafId.current);
    };
  }, []);

  // When playback stops, flush the exact final time so the UI matches
  useEffect(() => {
    if (!isPlaying) {
      setCurrentTimeState(timeRef.current);
    }
  }, [isPlaying]);

  const subscribe = useCallback((cb: (t: number) => void) => {
    listeners.current.add(cb);
    return () => listeners.current.delete(cb);
  }, []);

  return (
    <TimeActionsContext.Provider value={actions}>
      <FrameTimelineContext.Provider value={timeline}>
        <TimeContext.Provider
          value={{
            currentTime,
            seek: updateTime,
            externalSeekVersion,
            subscribe,
            isPlaying,
            setIsPlaying,
            duration,
            setDuration,
            playbackRate,
            setPlaybackRate,
          }}
        >
          {children}
        </TimeContext.Provider>
      </FrameTimelineContext.Provider>
    </TimeActionsContext.Provider>
  );
};
