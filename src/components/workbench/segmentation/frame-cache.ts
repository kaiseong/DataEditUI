/** Editor frames kept as object URLs while one episode camera is open. */
export const FRAME_CACHE_LIMIT = 48;
/** A frame not yet kept is requested once the frame number stops changing. */
export const FRAME_FETCH_DELAY_MS = 120;

/**
 * Recently shown editor frames (frame address → object URL), least recently
 * used first. Evicting revokes the URL, except the ones still on screen.
 */
export class FrameCache {
  private readonly entries = new Map<string, string>();

  constructor(
    private readonly limit: number,
    private readonly revoke: (url: string) => void,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /** The kept URL, now the most recently used. */
  get(key: string): string | undefined {
    const url = this.entries.get(key);
    if (url !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, url);
    }
    return url;
  }

  /** Keep `url` for `key`; the oldest others beyond the limit are revoked. */
  put(key: string, url: string, onScreen: readonly string[] = []): void {
    const previous = this.entries.get(key);
    if (
      previous !== undefined &&
      previous !== url &&
      !onScreen.includes(previous)
    )
      this.revoke(previous);
    this.entries.delete(key);
    this.entries.set(key, url);
    const keep = new Set([url, ...onScreen]);
    for (const [oldest, value] of this.entries) {
      if (this.entries.size <= this.limit) break;
      if (keep.has(value)) continue;
      this.entries.delete(oldest);
      this.revoke(value);
    }
  }

  /** Revoke everything (another video, or the editor closed). */
  clear(): void {
    for (const url of this.entries.values()) this.revoke(url);
    this.entries.clear();
  }
}
