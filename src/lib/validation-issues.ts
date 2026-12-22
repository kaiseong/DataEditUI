import type { ValidationResult } from "./workbench-api";

type Issue = ValidationResult["issues"][number];

/** What a check code means and what to do about it. */
const ISSUE_TEXT: Record<string, { label: string; action?: string }> = {
  metadata_schema_invalid: {
    label: "메타데이터(info.json·episodes·tasks) 형식 오류",
    action:
      "meta 폴더의 형식이 LeRobot 규격과 다릅니다. 손으로 고친 메타데이터가 있으면 만든 도구로 다시 만드세요.",
  },
  metadata_load_failed: {
    label: "메타데이터를 읽지 못함",
    action: "파일 손상이나 저장소 연결을 확인한 뒤 다시 검사하세요.",
  },
  metadata_changed: {
    label: "검사 시작 전에 데이터셋 내용이 바뀜",
    action:
      "다른 작업이 이 데이터셋을 쓰고 있는지 확인하고, 끝난 뒤 다시 검사하세요.",
  },
  content_changed: {
    label: "검사 중 데이터셋 내용이 바뀌었거나 확인하지 못함",
    action:
      "다른 작업이 이 데이터셋을 쓰고 있는지 확인하고, 끝난 뒤 다시 검사하세요.",
  },
  empty_episode: {
    label: "프레임이 없는 에피소드",
    action: "선별 화면에서 이 에피소드를 빼고 새 작업본을 만드세요.",
  },
  episode_read_failed: {
    label: "에피소드 데이터를 읽지 못함",
    action: "데이터(parquet) 파일이 손상되었는지 확인하세요.",
  },
  frame_total_mismatch: {
    label: "전체 프레임 수가 meta/info.json과 다름",
    action:
      "메타데이터와 데이터 파일이 서로 다른 시점의 것일 수 있습니다. 데이터셋을 다시 만드세요.",
  },
  episode_metadata_mismatch: {
    label: "에피소드 길이가 메타데이터와 다름",
    action:
      "메타데이터와 데이터 파일이 서로 다른 시점의 것일 수 있습니다. 데이터셋을 다시 만드세요.",
  },
  abnormal_episode_length: {
    label: "다른 에피소드보다 훨씬 긴 에피소드",
    action:
      "녹화 종료를 놓쳤을 수 있습니다. 뷰어에서 확인하고 필요하면 Trim하거나 빼세요.",
  },
  task_reference_invalid: {
    label: "Task 참조가 잘못됨",
    action:
      "tasks 메타데이터와 프레임의 task_index가 맞지 않습니다. 데이터셋을 다시 만드세요.",
  },
  missing_required_column: { label: "필수 열(timestamp·index 등)이 없음" },
  numeric_data_invalid: { label: "정수여야 하는 열에 다른 값이 있음" },
  episode_index_mismatch: {
    label: "episode_index가 에피소드 번호와 다름",
    action:
      "데이터 파일이 다른 에피소드의 것이거나 번호가 어긋났습니다. 이 데이터셋을 만든 도구로 다시 만드세요.",
  },
  frame_index_mismatch: {
    label: "frame_index가 0부터 1씩 늘지 않음",
    action:
      "프레임이 빠졌거나 순서가 바뀌었을 수 있습니다. 뷰어에서 해당 에피소드를 확인하고 필요하면 다시 만드세요.",
  },
  global_index_mismatch: {
    label: "전체 index가 에피소드 순서와 맞지 않음",
    action:
      "에피소드를 빼거나 합친 뒤 index를 다시 매기지 않은 데이터일 수 있습니다. 데이터셋을 다시 만드세요.",
  },
  invalid_episode_offsets: { label: "에피소드 행 위치가 데이터와 맞지 않음" },
  timestamp_non_finite: { label: "timestamp에 NaN·무한대가 있음" },
  timestamp_regression: {
    label: "timestamp가 줄어들거나 중복됨",
    action: "뷰어에서 해당 에피소드의 시간 흐름을 확인하세요.",
  },
  timestamp_alignment: {
    label: "timestamp가 frame_index / fps와 맞지 않음",
    action:
      "녹화 중 프레임 누락이나 시간 기록 오류일 수 있습니다. 뷰어에서 해당 구간을 확인하세요.",
  },
  feature_shape_mismatch: { label: "배열 크기(shape)가 선언과 다름" },
  feature_dtype_mismatch: { label: "저장 타입(dtype)이 선언과 다름" },
  feature_type_unsupported: { label: "이 검사가 읽지 못하는 feature 형식" },
  feature_non_finite: {
    label: "센서·action 값에 NaN·무한대가 있음",
    action:
      "해당 행의 센서 기록을 확인하세요. 학습 전에 그 에피소드를 빼거나 다시 녹화하세요.",
  },
  constant_sensor: {
    label: "값이 변하지 않는 센서 차원",
    action:
      "센서가 연결되지 않았거나 움직이지 않는 관절일 수 있습니다. 의도한 값인지 확인하세요.",
  },
  action_jump: {
    label: "action 값이 크게 튐 (일반 기준, 로봇별 한계 아님)",
    action: "뷰어에서 해당 에피소드의 action 그래프를 확인하세요.",
  },
  video_decoder_unavailable: { label: "영상 디코더를 쓸 수 없음" },
  video_source_invalid: { label: "영상 파일이 없거나 안전하지 않은 경로" },
  video_decode_failed: {
    label: "영상을 디코딩하지 못함",
    action:
      "영상 파일이 손상되었을 수 있습니다. 뷰어에서 재생되는지 확인하세요.",
  },
  video_shape_metadata_invalid: { label: "영상 크기 메타데이터가 잘못됨" },
  video_shape_mismatch: { label: "영상 해상도가 메타데이터와 다름" },
  video_fps_mismatch: { label: "영상 FPS가 데이터셋 FPS와 다름" },
  video_pts_missing: { label: "시간 정보(PTS)가 없는 영상 프레임" },
  video_pts_mismatch: { label: "영상 시간 정보(PTS)가 FPS와 맞지 않음" },
  video_segment_metadata_invalid: {
    label: "영상 구간 정보가 에피소드와 맞지 않음",
  },
  video_segment_pts_mismatch: {
    label: "영상 구간 시간이 메타데이터와 맞지 않음",
  },
  video_frame_mismatch: {
    label: "영상 프레임 수가 에피소드 데이터와 다름",
    action:
      "영상 일부가 빠졌거나 데이터와 어긋났을 수 있습니다. 뷰어에서 끝부분을 확인하세요.",
  },
  video_data_timestamp_mismatch: {
    label: "데이터 timestamp와 영상 구간이 맞지 않음",
  },
  stats_load_failed: {
    label: "통계(stats) 파일을 읽지 못함",
    action: "meta 폴더의 통계 파일을 확인하거나 통계를 다시 계산하세요.",
  },
  stats_feature_missing: { label: "feature 통계가 없음" },
  stats_field_missing: { label: "필수 통계 항목(mean·std 등)이 없음" },
  stats_shape_mismatch: { label: "통계 크기가 feature 선언과 다름" },
  stats_value_invalid: { label: "통계 값이 잘못됨 (음수 std, min > max 등)" },
  stats_value_mismatch: {
    label: "저장된 통계가 데이터에서 다시 계산한 값과 다름",
    action:
      "데이터를 바꾼 뒤 통계를 다시 계산하지 않았을 수 있습니다. 통계를 다시 계산하거나 데이터셋을 다시 만드세요.",
  },
  stats_count_invalid: { label: "통계 표본 수가 잘못됨" },
  stats_count_mismatch: {
    label: "영상 통계 표본 수가 다시 계산한 값과 다름",
  },
  stats_source_invalid: { label: "통계를 다시 계산할 수 없는 feature" },
  stats_source_non_finite: { label: "통계 원본 값에 NaN·무한대가 있음" },
  stats_recompute_incomplete: {
    label: "모든 에피소드를 읽지 못해 통계를 확인하지 못함",
  },
  stats_feature_unavailable: {
    label: "통계 확인에 필요한 feature 데이터가 없음",
  },
  visual_stats_not_recomputed: {
    label: "영상 통계를 디코딩한 영상으로 다시 계산하지 못함",
  },
  stats_unverified_visual: {
    label: "영상 통계를 확인하지 못해 내보내기가 막힘",
  },
  official_statistics_provenance_invalid: {
    label: "공식 통계의 생성 기록이 잘못됨",
  },
  official_visual_stats_difference: {
    label: "공식 영상 통계가 디코딩한 영상과 다름",
  },
  official_bookkeeping_stats_difference: {
    label: "공식 통계가 출력 번호 정리 뒤 달라짐",
  },
  relative_stats_mismatch: { label: "Relative Action 통계가 다르거나 없음" },
  relative_profile_invalid: { label: "Relative Action 출력 설정이 잘못됨" },
  stats_deferred: {
    label: "분포 통계를 다시 계산하지 않은 출력",
    action: "학습 전에 최종 데이터로 norm_stats를 계산하세요.",
  },
  stats_deferred_invalid: {
    label: "분포 통계 미재계산 표시가 메타데이터와 맞지 않음",
  },
};

const SEVERITY_LABELS: Record<string, string> = { FAIL: "실패", WARN: "경고" };

export type IssueGroup = {
  key: string;
  severity: string;
  severityLabel: string;
  code: string;
  label: string;
  action: string | null;
  count: number;
  /** Distinct episodes, ascending. */
  episodes: number[];
  /** Distinct server messages, first ones only. */
  messages: string[];
  moreMessages: number;
};

/**
 * Issues folded by kind: failures first, then the most frequent. One group
 * per severity and code, with its episodes and a few distinct messages.
 */
export function groupValidationIssues(
  issues: readonly Issue[],
  messageLimit = 3,
): IssueGroup[] {
  const groups = new Map<
    string,
    { issue: Issue; count: number; episodes: Set<number>; messages: string[] }
  >();
  for (const issue of issues) {
    const key = `${issue.severity}:${issue.code}`;
    const group = groups.get(key) ?? {
      issue,
      count: 0,
      episodes: new Set<number>(),
      messages: [],
    };
    group.count += 1;
    if (typeof issue.episode_index === "number")
      group.episodes.add(issue.episode_index);
    if (issue.message && !group.messages.includes(issue.message))
      group.messages.push(issue.message);
    groups.set(key, group);
  }
  return [...groups.entries()]
    .map(([key, group]) => {
      const text = ISSUE_TEXT[group.issue.code];
      return {
        key,
        severity: group.issue.severity,
        severityLabel:
          SEVERITY_LABELS[group.issue.severity] ?? group.issue.severity,
        code: group.issue.code,
        label: text?.label ?? group.issue.code,
        action: text?.action ?? null,
        count: group.count,
        episodes: [...group.episodes].sort((a, b) => a - b),
        messages: group.messages.slice(0, messageLimit),
        moreMessages: Math.max(0, group.messages.length - messageLimit),
      };
    })
    .sort(
      (a, b) =>
        Number(b.severity === "FAIL") - Number(a.severity === "FAIL") ||
        b.count - a.count,
    );
}
