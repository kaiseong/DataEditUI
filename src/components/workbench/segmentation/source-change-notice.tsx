"use client";

import type {
  SegmentationBatchItem,
  SegmentationSourceChange,
} from "@/lib/segmentation-api";
import {
  sourceChangeFiles,
  sourceChangeLines,
} from "@/lib/segmentation-review";

/**
 * What a job found when it hashed the batch's source: when, which of
 * the batch's videos read a changed file, and the files. It does not lock
 * export, since the files may have been put back and the export job hashes
 * the source again. `exportLocked`: the registry locks it too, and the
 * card's own warning already says what to do.
 */
export function SourceChangeNotice({
  change,
  items,
  exportLocked,
}: {
  change: SegmentationSourceChange;
  items: readonly SegmentationBatchItem[];
  exportLocked: boolean;
}) {
  const files = sourceChangeFiles(change);
  const total =
    (change.changed_count ?? 0) +
    (change.removed_count ?? 0) +
    (change.added_count ?? 0);
  return (
    <div
      className="segmentation-warning segmentation-source-change"
      role="status"
    >
      {sourceChangeLines(change, items).map((line) => (
        <p key={line}>{line}</p>
      ))}
      {!exportLocked && (
        <p>
          이 묶음의 승인은 이전 파일에 대한 것이라 새 묶음으로 옮길 수 없습니다.
          같은 범위로 새 묶음을 만들어 다시 검토하세요. 원본 파일을 되돌렸다면
          이 묶음으로 그대로 만들 수 있습니다(만들기 전에 원본 전체를 다시
          확인합니다).
        </p>
      )}
      {files.length > 0 && (
        <details>
          <summary>
            바뀐 파일 보기 (
            {files.length < total ? `${files.length} / ${total}` : total}개)
          </summary>
          <ul>
            {files.map((file) => (
              <li key={`${file.kind}:${file.path}`}>
                {file.kind} · <code>{file.path}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
