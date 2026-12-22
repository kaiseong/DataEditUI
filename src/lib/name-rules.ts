/**
 * The server's rules for the names people type, checked while typing
 * so the reason shows next to the field instead of a refused request.
 */

/** New dataset names: merges, NAS exports, v2.1 conversions and outputs. */
export const OUTPUT_NAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9])?$/;

/** Hugging Face dataset repositories: the same, but may also end with "_". */
export const HF_REPO_NAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,94}[A-Za-z0-9_])?$/;

export const OUTPUT_NAME_RULE =
  "영문·숫자와 . _ - 만, 영문·숫자로 시작·끝, 96자 이하, '..' 불가";
export const HF_REPO_NAME_RULE =
  "영문·숫자와 . _ - 만, 영문·숫자로 시작, 영문·숫자·_로 끝, 96자 이하, '..' 불가";

function nameProblem(
  name: string,
  pattern: RegExp,
  ending: { test: RegExp; text: string },
): string | null {
  const value = name.trim();
  const refused = [...new Set(value.replace(/[A-Za-z0-9._-]/g, ""))];
  if (refused.length)
    return `쓸 수 없는 글자: ${refused.map((char) => (char === " " ? "공백" : char)).join(" ")} · 영문·숫자와 . _ - 만 쓸 수 있습니다.`;
  if (value.length > 96)
    return `96자 이하로 줄이세요 (지금 ${value.length}자).`;
  if (!/^[A-Za-z0-9]/.test(value) || !ending.test.test(value))
    return ending.text;
  if (value.includes("..")) return "..은 쓸 수 없습니다.";
  return pattern.test(value) ? null : "이름 규칙을 확인하세요.";
}

/** outputNameProblem for an empty name: the sentence already names the field. */
export const OUTPUT_NAME_MISSING = "새 데이터셋 이름을 입력하세요.";

/** Why a new dataset name is refused (the server's rule), or null. */
export function outputNameProblem(name: string): string | null {
  if (!name.trim()) return OUTPUT_NAME_MISSING;
  return nameProblem(name, OUTPUT_NAME_PATTERN, {
    test: /[A-Za-z0-9]$/,
    text: "영문이나 숫자로 시작하고 끝나야 합니다.",
  });
}

/** Why a Hugging Face repository name is refused, or null. */
export function hfRepoNameProblem(name: string): string | null {
  if (!name.trim()) return "저장소 이름을 입력하세요.";
  return nameProblem(name, HF_REPO_NAME_PATTERN, {
    test: /[A-Za-z0-9_]$/,
    text: "영문이나 숫자로 시작하고, 영문·숫자나 _로 끝나야 합니다.",
  });
}

/**
 * A name both rules accept, made from `name` (a dataset's own name) plus
 * `suffix`: other characters become "_", ".." becomes "." and the ends are
 * cut back to letters or digits. Empty when nothing usable is left.
 */
export function suggestedOutputName(name: string, suffix = ""): string {
  const base = name
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 96 - suffix.length)
    .replace(/[^A-Za-z0-9]+$/, "");
  return base ? `${base}${suffix}` : "";
}
