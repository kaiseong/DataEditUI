"use client";

import Link from "next/link";

/**
 * A viewer page that cannot be shown. Theme tokens only, so the card and
 * its message read in both themes (light: a white card, dark red title).
 */
export function ViewerError({
  title,
  message,
  onRetry,
}: {
  title: string;
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div className="flex h-screen items-center justify-center bg-[var(--bg)] px-4">
      <div
        role="alert"
        className="max-w-xl rounded-lg border bg-[var(--surface-0)] p-6"
        style={{
          borderColor: "color-mix(in srgb, var(--danger) 45%, transparent)",
        }}
      >
        <h2 className="mb-3 text-xl font-medium text-[var(--danger)]">
          {title}
        </h2>
        <p className="whitespace-pre-wrap font-mono text-sm text-[var(--text-primary)]">
          {message}
        </p>
        {/* A way back from any address that does not open. */}
        <div className="mt-4 flex flex-wrap gap-2">
          {onRetry && (
            <button
              type="button"
              className="workbench-button"
              onClick={onRetry}
            >
              다시 시도
            </button>
          )}
          <Link className="workbench-button" href="/library">
            라이브러리로 가기
          </Link>
        </div>
      </div>
    </div>
  );
}
