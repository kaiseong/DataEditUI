import { HF_REPO_NAME_RULE, OUTPUT_NAME_RULE } from "./name-rules";

/**
 * Korean sentences for refused requests: FastAPI's 422 items (English
 * pydantic text), answers without a JSON detail (proxy errors) and requests
 * that never reached the server.
 */

/** Request fields people type, by their API name. */
const FIELD_LABELS: Record<string, string> = {
  output_name: "출력 이름",
  repo_name: "저장소 이름",
  visibility: "공개 범위",
  host: "PC 주소",
  port: "포트",
  username: "PC 계정",
  password: "비밀번호",
  destination: "저장 위치",
  robot_type: "로봇 종류",
  dataset_ids: "데이터셋 선택",
  name: "이름",
  expected_name: "확인용 이름",
  mode: "검사 방식",
};

/** The rule a pattern-checked field follows. */
const FIELD_RULES: Record<string, string> = {
  output_name: OUTPUT_NAME_RULE,
  repo_name: HF_REPO_NAME_RULE,
  username:
    "영문이나 _로 시작하고 영문·숫자와 _ . - 만, 64자 이하로 입력하세요.",
};

/** The values of fixed choices people pick, by field: the screen's words. */
const FIELD_CHOICES: Record<string, Record<string, string>> = {
  visibility: { private: "비공개", public: "공개" },
  mode: { quick: "빠른 검사", full: "전체 검사", export_gate: "내보내기 검사" },
};

/**
 * pydantic's expected values ("'private' or 'public'") with the screen's
 * words for a field's known choices; other values stay as sent.
 */
function expectedChoices(key: string | null, expected: unknown): string {
  if (typeof expected !== "string") return "허용된 값";
  const words = (key && FIELD_CHOICES[key]) || {};
  return expected
    .replace(/'([^']*)'/g, (quoted, value: string) =>
      words[value] ? `${words[value]}(${value})` : quoted,
    )
    .replace(/ or /g, " 또는 ");
}

/** Server validator sentences (models.py), said in Korean. */
const VALUE_ERRORS: Record<string, string> = {
  "invalid output name": `출력 이름 규칙: ${OUTPUT_NAME_RULE}.`,
  "invalid Hugging Face dataset name": `저장소 이름 규칙: ${HF_REPO_NAME_RULE}.`,
  "merge sources cannot contain duplicates":
    "같은 데이터셋을 두 번 고를 수 없습니다.",
  "invalid robot type": "로봇 종류가 비어 있거나 쓸 수 없는 문자가 있습니다.",
  "target must be a valid IP address":
    "PC 주소는 IP 주소(예: 192.168.0.51)로 입력하세요.",
  "target must be a private network address":
    "PC 주소는 사내망 IP(10.x.x.x, 172.16–31.x.x, 192.168.x.x)여야 합니다.",
  "destination must be inside the user's home directory":
    "저장 위치는 ~/ 로 시작해야 합니다(PC 계정의 홈 폴더 안).",
  "invalid destination":
    "저장 위치에 빈 폴더 이름, '.', '..' 또는 255자보다 긴 폴더 이름이 있습니다.",
  "profile name cannot be empty": "사용자 이름을 입력하세요.",
  "profile name must be at most 80 characters":
    "사용자 이름은 80자 이하로 입력하세요.",
  "profile name cannot contain control characters":
    "사용자 이름에 제어 문자를 쓸 수 없습니다.",
  "recipe name cannot be empty": "Recipe 이름을 입력하세요.",
  "recipe name must be at most 100 characters":
    "Recipe 이름은 100자 이하로 입력하세요.",
  "dataset name cannot be empty": "데이터셋 이름을 입력하세요.",
  "dataset name must be at most 120 characters":
    "데이터셋 이름은 120자 이하로 입력하세요.",
};

type ValidationItem = {
  type?: unknown;
  loc?: unknown;
  msg?: unknown;
  ctx?: unknown;
};

/** The field an item is about: its last named location part. */
function fieldKey(loc: unknown): string | null {
  if (!Array.isArray(loc)) return null;
  const named = loc.filter(
    (part): part is string =>
      typeof part === "string" && !["body", "query", "path"].includes(part),
  );
  return named.at(-1) ?? null;
}

/** One FastAPI 422 item as a Korean sentence; null when it is not one. */
export function validationItemMessage(item: unknown): string | null {
  if (!item || typeof item !== "object") return null;
  const { type, loc, msg, ctx } = item as ValidationItem;
  if (typeof msg !== "string") return null;
  const key = fieldKey(loc);
  const field = key ? (FIELD_LABELS[key] ?? key) : null;
  const at = field ? `${field}: ` : "";
  const limits = (ctx && typeof ctx === "object" ? ctx : {}) as Record<
    string,
    unknown
  >;
  switch (type) {
    case "missing":
      return field ? `${field}을(를) 입력하세요.` : "필요한 값이 빠졌습니다.";
    case "string_too_short":
      return `${at}${limits.min_length}자 이상 입력하세요.`;
    case "string_too_long":
      return `${at}${limits.max_length}자 이하로 입력하세요.`;
    case "string_pattern_mismatch":
      return `${at}${(key && FIELD_RULES[key]) || "쓸 수 없는 문자가 있거나 형식이 맞지 않습니다."}`;
    case "too_short":
      return `${at}${limits.min_length}개 이상 고르세요.`;
    case "too_long":
      return `${at}${limits.max_length}개 이하로 고르세요.`;
    case "int_parsing":
    case "int_type":
    case "int_from_float":
      return `${at}정수를 입력하세요.`;
    case "greater_than_equal":
      return `${at}${limits.ge} 이상이어야 합니다.`;
    case "less_than_equal":
      return `${at}${limits.le} 이하여야 합니다.`;
    case "greater_than":
      return `${at}${limits.gt}보다 커야 합니다.`;
    case "less_than":
      return `${at}${limits.lt}보다 작아야 합니다.`;
    case "literal_error":
    case "enum":
      return `${at}${expectedChoices(key, limits.expected)} 중 하나여야 합니다.`;
    case "value_error": {
      // A validator's own sentence says what is wrong: only a field's Korean
      // name goes in front of it, not an API name such as "prompts".
      const sentence = msg.replace(/^(?:Value|Assertion) error, /, "");
      const label = key ? FIELD_LABELS[key] : undefined;
      return (
        VALUE_ERRORS[sentence] ?? (label ? `${label}: ${sentence}` : sentence)
      );
    }
    default:
      return `${at}값이 올바르지 않습니다 (${msg}).`;
  }
}

/** A 422 detail list as one message; null when nothing in it is readable. */
export function validationMessage(detail: unknown[]): string | null {
  const sentences = [
    ...new Set(
      detail
        .map(validationItemMessage)
        .filter((text): text is string => Boolean(text)),
    ),
  ];
  return sentences.length
    ? `입력을 확인하세요 · ${sentences.join(" / ")}`
    : null;
}

/** What to say for an answer that carries no server sentence. */
export function statusMessage(status: number): string {
  if (status === 401 || status === 403)
    return `이 요청을 할 권한이 없습니다 (${status}). 관리자에게 확인하세요.`;
  if (status === 404)
    return "요청한 대상을 찾지 못했습니다 (404). 목록을 새로 고친 뒤 다시 시도하세요.";
  if (status === 408 || status === 504)
    return `서버 응답이 늦어 요청을 마치지 못했습니다 (${status}). 잠시 후 다시 시도하세요. 작업 요청이었다면 작업 기록에서 접수 여부를 먼저 확인하세요.`;
  if (status === 413) return "보낸 내용이 너무 큽니다 (413).";
  if (status === 429)
    return "요청이 너무 잦습니다 (429). 잠시 후 다시 시도하세요.";
  if (status === 502 || status === 503)
    return `서버에 잠시 연결할 수 없습니다 (${status}). 잠시 후 다시 시도하세요.`;
  if (status >= 500)
    return `서버에서 요청을 처리하지 못했습니다 (${status}). 잠시 후 다시 시도하고, 반복되면 관리자에게 알려 주세요.`;
  return `요청을 완료하지 못했습니다 (${status}).`;
}

export const NETWORK_ERROR_MESSAGE =
  "서버에 연결하지 못했습니다. 네트워크 연결을 확인하고 다시 시도하세요.";

/**
 * HTTP reason phrases: FastAPI's and Starlette's default detail ("Internal
 * Server Error" for an unhandled error, HTTPException without a detail) and
 * a proxy's status line. They say no more than the status itself.
 */
const REASON_PHRASES = new Set([
  "bad request",
  "unauthorized",
  "forbidden",
  "not found",
  "method not allowed",
  "request timeout",
  "conflict",
  "payload too large",
  "content too large",
  "unprocessable entity",
  "unprocessable content",
  "too many requests",
  "internal server error",
  "not implemented",
  "bad gateway",
  "service unavailable",
  "gateway timeout",
]);

/**
 * A server text nobody can act on: empty, an HTTP reason phrase or an
 * HTML error page. The screen says the status in Korean instead.
 */
export function isUnreadableDetail(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith("<")) return true;
  const phrase = trimmed
    .replace(/^\d{3}\s*/, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
  return REASON_PHRASES.has(phrase);
}

/**
 * One sentence per refusal, the same as the server's (backend
 * datasetui/api/messages.py), for an answer whose detail is in English. A test
 * on each side pins the strings word for word.
 */
export const REFUSAL_MESSAGES = {
  dataset_not_found:
    "데이터셋을 찾을 수 없습니다. 지워졌거나 주소가 바뀌었을 수 있으니 라이브러리에서 다시 고르세요.",
  profile_not_found:
    "사용자를 찾을 수 없습니다. 보관되었거나 지워졌을 수 있으니 사용자 화면에서 다시 고르세요.",
  profile_name_exists:
    "같은 이름의 사용자가 이미 있습니다(보관된 사용자 포함). 다른 이름을 쓰거나, 보관된 사용자라면 사용자 화면에서 되살리세요.",
  flag_conflict:
    "다른 창이나 다른 사용자가 검토 표시(Flag)를 먼저 바꿨습니다. 화면을 새로 고쳐 최신 표시를 불러온 뒤 다시 바꾸세요.",
  queue_unavailable:
    "작업 대기열에 연결할 수 없어 작업을 시작하지 못했습니다. 잠시 후 다시 시도하세요. 반복되면 관리자에게 알려 주세요.",
  idempotency_conflict:
    "같은 요청이 다른 내용으로 이미 접수되어 있습니다. 화면을 새로 고친 뒤 다시 시도하세요.",
  dataset_or_profile_not_found:
    "데이터셋 또는 사용자를 찾을 수 없습니다. 라이브러리와 사용자 화면을 새로 고친 뒤 다시 고르세요.",
  recipe_not_found:
    "Recipe를 찾을 수 없습니다. 숨겨졌거나 다른 사용자의 Recipe일 수 있으니 「다시 불러오기」로 목록을 새로 읽은 뒤 다시 고르세요.",
  recipe_revision_changed:
    "Recipe를 저장한 뒤 원본 데이터셋이 바뀌었거나 지금 쓸 수 없습니다. 「다시 불러오기」로 상태를 새로 읽으세요. 원본이 바뀌었다면 이 Recipe는 「이전 리비전 Recipe」로 옮겨지니, 거기서 「불러오기」로 열어 현재 원본에 맞춰 새로 저장한 뒤 실행하세요.",
  merge_sources_not_ready:
    "합칠 원본 중 준비되지 않았거나 읽을 수 없는 데이터셋이 있습니다. 라이브러리에서 원본 상태를 확인한 뒤 다시 요청하세요.",
  dataset_not_ready:
    "데이터셋이 아직 준비되지 않았거나 지금 읽을 수 없습니다. 라이브러리에서 상태를 확인한 뒤 다시 시도하세요.",
} as const;

/** A local dataset id the server does not know. */
export const UNKNOWN_DATASET_MESSAGE = REFUSAL_MESSAGES.dataset_not_found;

/**
 * The Korean sentence for an English detail, or null to show the detail as
 * sent. "Dataset not found" from a /api/v1/datasets/ request is a local id;
 * the same text from /api/v1/hf/ is a Hugging Face name and stays.
 */
export function knownDetailMessage(
  path: string,
  status: number,
  detail: string,
): string | null {
  if (
    status === 404 &&
    detail.trim() === "Dataset not found" &&
    path.startsWith("/api/v1/datasets/")
  )
    return UNKNOWN_DATASET_MESSAGE;
  const text = detail.trim();
  if (path.startsWith("/api/v1/profiles")) {
    if (status === 409 && text === "A profile with this name already exists")
      return DUPLICATE_PROFILE_MESSAGE;
    if (status === 404 && text === "Profile not found")
      return REFUSAL_MESSAGES.profile_not_found;
  }
  // Episode Flags saved against an older revision (another tab or person
  // changed them first).
  if (
    status === 409 &&
    /^\/api\/v1\/datasets\/[^/]+\/flags/.test(path) &&
    text.startsWith("Flags changed")
  )
    return REFUSAL_MESSAGES.flag_conflict;
  // Hugging Face could not be reached from the server: its English
  // sentence ("… temporarily unavailable") in Korean.
  if (
    path.startsWith("/api/v1/hf/") &&
    (status === 502 || status === 503) &&
    /^Hugging Face\b/.test(text)
  )
    return "Hugging Face에 연결하지 못했습니다. Hugging Face나 서버 네트워크의 일시적인 문제일 수 있으니 잠시 후 다시 시도하세요.";
  return jobRefusalMessage(path, status, text);
}

/**
 * The refusals of a job request: 새 데이터셋 만들기, 합치기, 검사 시작,
 * v2.1 변환 and the three deliveries, said in Korean with what to do next.
 */
function jobRefusalMessage(
  path: string,
  status: number,
  text: string,
): string | null {
  if (status === 503 && text === "Job queue unavailable")
    return REFUSAL_MESSAGES.queue_unavailable;
  if (
    status === 409 &&
    text === "idempotency key is already bound to a different request"
  )
    return REFUSAL_MESSAGES.idempotency_conflict;
  if (status === 404 && text === "Profile not found")
    return REFUSAL_MESSAGES.profile_not_found;
  if (status === 404 && text === "Dataset or profile not found")
    return REFUSAL_MESSAGES.dataset_or_profile_not_found;
  const run = /^\/api\/v1\/recipes\/[^/]+\/runs$/.test(path);
  if (run && status === 404 && text === "Recipe not found")
    return REFUSAL_MESSAGES.recipe_not_found;
  if (
    run &&
    status === 409 &&
    text === "The recipe belongs to a different dataset revision"
  )
    return REFUSAL_MESSAGES.recipe_revision_changed;
  if (status === 409 && text === "Every merge source must be ready")
    return REFUSAL_MESSAGES.merge_sources_not_ready;
  if (status === 409 && text === "Dataset is not ready")
    return REFUSAL_MESSAGES.dataset_not_ready;
  return null;
}

/** A user name already taken, by a shown or an archived user. */
export const DUPLICATE_PROFILE_MESSAGE = REFUSAL_MESSAGES.profile_name_exists;

/**
 * A request the server did not answer within its time limit. A write
 * may still have been carried out: look before repeating it.
 */
export function timeoutMessage(seconds: number, write: boolean): string {
  // A limit longer than the defaults (an approval's ten minutes) in minutes.
  const limit =
    seconds > 120 && seconds % 60 === 0 ? `${seconds / 60}분` : `${seconds}초`;
  return write
    ? `서버가 ${limit} 안에 응답하지 않았습니다. 요청이 서버에서 이미 처리되었을 수 있으니, 목록이나 작업 기록에서 결과를 확인한 뒤 다시 시도하세요.`
    : `서버가 ${limit} 안에 응답하지 않았습니다. 잠시 뒤 다시 시도하세요.`;
}
