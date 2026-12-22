import { datasetOverviewPath } from "./dataset-navigation";
import { jobLabel } from "./job-presentation";
import { formatRegisteredDate } from "./library-presentation";
import { withLibraryLocation } from "./library-location";
import type { DatasetSummary, DerivedDataset } from "./workbench-api";

/**
 * One dataset made from this one: its name, the overview link (none
 * while it is in the trash, which the overview cannot open) and what made it.
 */
export function derivedDatasetLine(item: DerivedDataset): {
  name: string;
  href: string | null;
  detail: string;
} {
  const { dataset } = item;
  const detail = [
    jobLabel({ kind: item.kind }),
    formatRegisteredDate(item.finished_at),
    dataset.storage_area === "raw" ? "원본" : "작업본",
    ...(dataset.total_episodes == null
      ? []
      : [`${dataset.total_episodes.toLocaleString("ko-KR")} EP`]),
    ...(item.trashed
      ? ["휴지통에 있음"]
      : dataset.available
        ? []
        : ["폴더를 찾을 수 없음"]),
  ];
  return {
    name: dataset.name,
    href: item.trashed ? null : datasetOverviewPath(dataset.id),
    detail: detail.join(" · "),
  };
}

/**
 * Why a dataset's overview cannot open it, what to do about it, and the
 * library filtered to it. Null when it opens.
 */
export function notReadyGuidance(
  dataset: Pick<
    DatasetSummary,
    "available" | "readiness" | "codebase_version" | "name" | "storage_area"
  >,
): { title: string; action: string; libraryHref: string } | null {
  if (dataset.available && dataset.readiness === "ready") return null;
  const libraryHref = withLibraryLocation("/library", {
    source: "nas",
    query: dataset.name,
    area: dataset.storage_area,
    readiness: dataset.available ? dataset.readiness : "missing",
    page: 0,
  });
  if (!dataset.available)
    return {
      title: "폴더를 찾을 수 없습니다",
      action:
        "마지막 새로 확인에서 이 데이터셋의 폴더를 찾지 못했습니다. 폴더가 옮겨졌거나 지워졌는지 확인하고, 원래 경로로 되돌린 뒤 라이브러리에서 새로 확인하세요.",
      libraryHref,
    };
  switch (dataset.readiness) {
    case "incomplete":
      return {
        title: "필요한 파일이 없거나 끝이 잘렸습니다",
        action:
          "data 폴더가 없거나 끝이 잘린 파일이 있습니다. 복사가 아직 끝나지 않았거나 중간에 끊겼을 수 있습니다. 복사가 끝난 뒤 라이브러리에서 새로 확인하세요.",
        libraryHref,
      };
    case "unsupported":
      return {
        title: "지원하지 않는 데이터셋 버전입니다",
        action: `codebase_version ${dataset.codebase_version ?? "(없음)"}은(는) 열 수 없습니다. v2.0, v2.1, v3.0 데이터셋만 열 수 있으니 지원하는 버전으로 변환한 뒤 다시 등록하세요.`,
        libraryHref,
      };
    default:
      return {
        title: "메타정보나 파일 구조를 읽을 수 없습니다",
        action:
          "meta/info.json이 손상됐거나 형식이 맞지 않거나, 폴더에 심볼릭 링크·읽을 수 없는 파일이 있습니다. 아래 원인을 보고 고친 뒤 라이브러리에서 새로 확인하세요.",
        libraryHref,
      };
  }
}
