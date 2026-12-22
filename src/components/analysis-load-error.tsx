"use client";

/**
 * A dataset analysis whose files could not be read: shown instead of the
 * "none" wording, so a slow or failing NAS read is not taken for no data.
 */
export function AnalysisLoadError({
  label,
  message,
  onRetry,
}: {
  label: string;
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm"
      style={{
        color: "var(--danger)",
        borderColor: "color-mix(in srgb, var(--danger) 40%, transparent)",
        // Opaque: over the viewer's wash a see-through tint left the red
        // text at 3.1–3.7:1 in light.
        background: "color-mix(in srgb, var(--danger) 8%, var(--surface-0))",
      }}
    >
      <span className="min-w-0">
        {label}을(를) 불러오지 못했습니다. 데이터가 없는 것이 아니라 읽기에
        실패했습니다.
        <small className="mt-1 block break-all text-xs">{message}</small>
      </span>
      {onRetry && (
        <button
          type="button"
          onClick={onRetry}
          className="workbench-button workbench-button--danger shrink-0"
        >
          다시 시도
        </button>
      )}
    </div>
  );
}

/** The reason a load failed, as the error box shows it. */
export function loadErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
