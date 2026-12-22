"use client";

export default function Loading() {
  return (
    <div
      className="absolute inset-0 flex flex-col items-center justify-center bg-[var(--bg)] z-10 text-slate-200"
      tabIndex={-1}
      aria-modal="true"
      role="dialog"
    >
      <svg
        className="animate-spin mb-5 text-cyan-300"
        width="42"
        height="42"
        viewBox="0 0 24 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <circle
          className="opacity-15"
          cx="12"
          cy="12"
          r="10"
          stroke="currentColor"
          strokeWidth="3"
        />
        <path
          className="opacity-80"
          fill="currentColor"
          d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
        />
      </svg>
      <h1 className="text-sm font-medium text-slate-300">불러오는 중</h1>
      <p className="text-xs text-slate-500 mt-1">
        데이터와 영상을 준비하고 있습니다
      </p>
    </div>
  );
}
