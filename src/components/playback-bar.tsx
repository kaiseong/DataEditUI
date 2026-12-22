import React from "react";
import { useTime } from "../context/time-context";
import { PLAYBACK_RATES, formatPlaybackRate } from "@/lib/playback-rate";
import {
  LuPlay,
  LuPause,
  LuSkipBack,
  LuSkipForward,
  LuRotateCcw,
  LuArrowDown,
  LuArrowUp,
} from "react-icons/lu";

const PlaybackBar: React.FC = () => {
  const {
    duration,
    isPlaying,
    setIsPlaying,
    currentTime,
    seek,
    playbackRate,
    setPlaybackRate,
  } = useTime();

  const sliderActiveRef = React.useRef(false);
  const wasPlayingRef = React.useRef(false);
  const sliderValueRef = React.useRef(currentTime);
  const [sliderValue, setSliderValue] = React.useState(currentTime);

  // Only update sliderValue from context if not dragging
  React.useEffect(() => {
    if (!sliderActiveRef.current) {
      sliderValueRef.current = currentTime;
      setSliderValue(currentTime);
    }
  }, [currentTime]);

  const handleSliderChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const t = Number(e.target.value);
    sliderValueRef.current = t;
    setSliderValue(t);
    // Seek videos immediately while dragging (no debounce)
    seek(t);
  };

  const handleSliderMouseDown = () => {
    sliderActiveRef.current = true;
    wasPlayingRef.current = isPlaying;
    setIsPlaying(false);
  };

  const handleSliderMouseUp = () => {
    sliderActiveRef.current = false;
    // Final seek to exact slider position
    seek(sliderValueRef.current);
    if (wasPlayingRef.current) {
      setIsPlaying(true);
    }
  };

  return (
    // A solid dock across the main column (episode-viewer.css): frames
    // scroll under it, so it is never glass.
    <div className="episode-dock mt-auto flex items-center gap-3 px-4 py-2">
      <button
        type="button"
        title="5초 뒤로"
        aria-label="5초 뒤로"
        onClick={() => seek(Math.max(0, currentTime - 5))}
        className="hidden md:flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:text-slate-100 hover:bg-[var(--nav-hover)] transition-colors"
      >
        <LuSkipBack size={16} />
      </button>
      <button
        type="button"
        className="icon-button workbench-button--primary"
        title={isPlaying ? "일시정지 (Space)" : "재생 (Space)"}
        aria-label={isPlaying ? "일시정지" : "재생"}
        onClick={() => setIsPlaying(!isPlaying)}
      >
        {isPlaying ? <LuPause size={16} /> : <LuPlay size={16} />}
      </button>
      <button
        type="button"
        title="5초 앞으로"
        aria-label="5초 앞으로"
        onClick={() => seek(Math.min(duration, currentTime + 5))}
        className="hidden md:flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:text-slate-100 hover:bg-[var(--nav-hover)] transition-colors"
      >
        <LuSkipForward size={16} />
      </button>
      <button
        type="button"
        title="처음으로 되감기"
        aria-label="처음으로 되감기"
        onClick={() => seek(0)}
        className="hidden md:flex h-8 w-8 items-center justify-center rounded-md text-slate-400 hover:text-slate-100 hover:bg-[var(--nav-hover)] transition-colors"
      >
        <LuRotateCcw size={16} />
      </button>
      <input
        type="range"
        min={0}
        max={duration}
        step={0.01}
        value={sliderValue}
        onChange={handleSliderChange}
        onMouseDown={handleSliderMouseDown}
        onMouseUp={handleSliderMouseUp}
        onTouchStart={handleSliderMouseDown}
        onTouchEnd={handleSliderMouseUp}
        className="episode-seek min-w-0 flex-1 mx-1 cursor-pointer focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-offset-4 focus-visible:outline-[color:var(--accent)]"
        style={
          {
            "--seek": `${duration > 0 ? (sliderValue / duration) * 100 : 0}%`,
          } as React.CSSProperties
        }
        aria-label="재생 위치"
      />
      <span className="w-16 text-right tabular text-xs text-slate-400 shrink-0">
        {Math.floor(sliderValue)} / {Math.floor(duration)}
      </span>
      <select
        aria-label="재생 배속"
        title="재생 배속 (0.25×–3×)"
        value={playbackRate}
        onChange={(event) => setPlaybackRate(Number(event.target.value))}
        className="workbench-input shrink-0 tabular"
      >
        {PLAYBACK_RATES.map((rate) => (
          <option key={rate} value={rate}>
            {formatPlaybackRate(rate)}
          </option>
        ))}
      </select>

      <div className="hidden lg:flex flex-col gap-y-0.5 ml-4 text-xs leading-4 text-slate-500 select-none">
        <p className="inline-flex items-center gap-1.5">
          <kbd className="px-1 rounded-md border border-[var(--border-strong)] bg-[var(--surface-1)] text-slate-300">
            Space
          </kbd>
          <span>재생/일시정지</span>
        </p>
        <p className="inline-flex items-center gap-1.5">
          <span className="inline-flex items-center gap-0.5 text-slate-300">
            <LuArrowUp size={12} />
            <LuArrowDown size={12} />
          </span>
          <span>이전/다음 에피소드</span>
        </p>
        <p className="inline-flex items-center gap-1.5">
          <kbd className="px-1 rounded-md border border-[var(--border-strong)] bg-[var(--surface-1)] text-slate-300">
            F
          </kbd>
          <span>검토 표시(Flag)</span>
        </p>
      </div>
    </div>
  );
};

export default PlaybackBar;
