/** Episode numbers in the viewer: the address and ranges typed for Flags. */

/** `…/episode_12` → 12; null when the address names no episode. */
export function episodeFromPathname(pathname: string | null): number | null {
  const match = /\/episode_(\d+)\/?$/.exec(pathname ?? "");
  return match ? Number(match[1]) : null;
}

/** A plain left click; modified clicks keep the link's own behaviour. */
export function isPlainLeftClick(
  event: Pick<
    MouseEvent,
    "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey"
  >,
): boolean {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

/**
 * One typed part: "12" → [12, 12], "100-299" or "100~299" → [100, 299] (both
 * ends included); null when the part is neither.
 */
export function episodeRangePart(part: string): [number, number] | null {
  const match = /^(\d+)(?:[-~](\d+))?$/.exec(part);
  if (!match) return null;
  const start = Number(match[1]);
  return [start, match[2] === undefined ? start : Number(match[2])];
}

/**
 * Episode numbers from "0-99, 150, 200~210" (commas, spaces or new lines
 * between parts), sorted and without repeats, or why they cannot be used.
 */
export function parseEpisodeRanges(
  text: string,
  totalEpisodes: number,
): { episodes: number[] } | { error: string } {
  const parts = text.split(/[\s,]+/).filter(Boolean);
  if (!parts.length) return { error: "번호나 범위를 입력하세요." };
  const episodes = new Set<number>();
  for (const part of parts) {
    const range = episodeRangePart(part);
    if (!range) {
      return { error: `‘${part}’은(는) 번호나 범위(예: 10-20)가 아닙니다.` };
    }
    const [start, end] = range;
    if (end < start) {
      return { error: `‘${part}’의 끝 번호가 시작 번호보다 작습니다.` };
    }
    if (end >= totalEpisodes) {
      return {
        error: `에피소드 번호는 0–${totalEpisodes - 1} 사이여야 합니다 (‘${part}’).`,
      };
    }
    for (let episode = start; episode <= end; episode += 1) {
      episodes.add(episode);
    }
  }
  return { episodes: [...episodes].sort((a, b) => a - b) };
}

/**
 * Where ↑ (-1) or ↓ (+1) goes from `current`: the next number within the
 * dataset's episodes or, with `flagged` (ascending) while the list shows
 * Flagged episodes only, the next Flagged episode of the dataset; null past
 * either end.
 */
export function adjacentEpisode(
  current: number,
  direction: -1 | 1,
  episodes: readonly number[],
  flagged: readonly number[] | null,
): number | null {
  if (!episodes.length) return null;
  const first = episodes[0];
  const last = episodes[episodes.length - 1];
  if (flagged) {
    const inDataset = flagged.filter(
      (episode) => episode >= first && episode <= last,
    );
    const ordered = direction === 1 ? inDataset : inDataset.reverse();
    return (
      ordered.find((episode) =>
        direction === 1 ? episode > current : episode < current,
      ) ?? null
    );
  }
  const next = current + direction;
  return next >= first && next <= last ? next : null;
}

/** The episode a number typed in the episode list opens, or why it cannot. */
export function episodeJumpTarget(
  text: string,
  episodes: readonly number[],
): { episode: number } | { error: string } {
  const typed = text.trim();
  if (!/^\d+$/.test(typed))
    return { error: "에피소드 번호(0 이상의 정수)를 입력하세요." };
  const episode = Number(typed);
  if (!episodes.includes(episode))
    return {
      error: episodes.length
        ? `에피소드 번호는 ${episodes[0]}–${episodes[episodes.length - 1]} 사이여야 합니다.`
        : "이 데이터셋에는 에피소드가 없습니다.",
    };
  return { episode };
}
