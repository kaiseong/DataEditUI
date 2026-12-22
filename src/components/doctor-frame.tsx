"use client";

import { useState } from "react";

/**
 * The external lerobot-doctor Space in a frame. Until its page arrives the
 * frame stays hidden and its box shows the theme surface with a notice, not
 * a blank white board: the frame's first blank page has the light scheme,
 * and under the dark theme browsers can paint such a page opaque white
 * whatever background the frame itself has (CSS color-scheme mismatch
 * between a frame and its page); hiding the frame works either way. Once
 * loaded, the Space's page decides its own look. Give it a key per address
 * so a new dataset starts as loading again.
 */
export function DoctorFrame({ src }: { src: string }) {
  const [loaded, setLoaded] = useState(false);
  return (
    <div className="relative flex-1 min-h-0 overflow-hidden rounded-md border border-slate-700 bg-[var(--surface-0)]">
      <iframe
        src={src}
        title="lerobot-doctor"
        onLoad={() => setLoaded(true)}
        className={loaded ? "h-full w-full" : "invisible h-full w-full"}
        sandbox="allow-scripts allow-same-origin allow-popups allow-forms"
      />
      {!loaded && (
        <p
          role="status"
          className="pointer-events-none absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-[var(--text-muted)]"
        >
          lerobot-doctor를 불러오는 중… 외부 Hugging Face Space라 처음 열 때
          오래 걸리거나 열리지 않을 수 있습니다. 위의 &lsquo;새 탭에서
          열기&rsquo;로도 열 수 있습니다.
        </p>
      )}
    </div>
  );
}
