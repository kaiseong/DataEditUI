"use client";

/** A list or batch the screen could not read, and how to ask again. */
export type ReadFailure = {
  key: string;
  /** What could not be read, as the sentence's subject. */
  what: string;
  reason: string;
  retry: () => void;
};

/**
 * Lists the screen could not read on opening (templates, batches) or a
 * batch it could not open, each with 「다시 시도」: without them the step
 * header and step 1 would read as if there were none.
 */
export function WorkflowReadFailures({
  failures,
  busy,
}: {
  failures: ReadFailure[];
  busy: boolean;
}) {
  if (failures.length === 0) return null;
  return (
    <div role="alert" className="segmentation-edit-notice" data-tone="warn">
      {failures.map((failure) => (
        <div key={failure.key} className="segmentation-edit-notice__actions">
          <span>
            {failure.what}을 불러오지 못했습니다: {failure.reason}
          </span>
          <button
            type="button"
            className="workbench-button"
            disabled={busy}
            onClick={failure.retry}
          >
            다시 시도
          </button>
        </div>
      ))}
    </div>
  );
}
