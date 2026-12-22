/**
 * Gives a player's network streams back now. Chrome keeps the open-ended
 * range request of a paused or removed <video> for 15 s or more, and those
 * streams hold the connection the next episode needs.
 */
export function unloadVideo(video: HTMLVideoElement): void {
  // load() also puts playbackRate back to 1 (the default rate): a camera that
  // loads again on the same element must still play at the chosen speed.
  const rate = video.playbackRate;
  video.pause();
  video.removeAttribute("src");
  video.load();
  if (video.playbackRate !== rate) video.playbackRate = rate;
}

/** HTMLMediaElement.NETWORK_EMPTY: nothing loaded, or already unloaded. */
const NETWORK_EMPTY = 0;

/**
 * For a camera still on the page whose <source> React has just taken out (the
 * viewer is leaving the episode): gives its stream back. Its box stays as it
 * is: an unloaded <video> has no picture size, and the player draws each one at
 * the shape it is laid out at (`aspect-ratio`) in a well of its width, not at
 * the 300x150 that would pull the page below it up. (Its two sizes held in
 * pixels would outlast the layout: the 「불러오는 중」 notice lowers the box
 * beside the 3D view, and the held videos would overflow it.) A camera with
 * nothing loaded is left as it is.
 */
export function unloadShownVideo(video: HTMLVideoElement): void {
  if (video.networkState === NETWORK_EMPTY) return;
  unloadVideo(video);
}

/**
 * For an element React has let go of. Runs after the commit and leaves an
 * element that is still on the page alone: in development Strict Mode
 * detaches and re-attaches the refs of mounted elements.
 */
export function releaseDetachedVideo(video: HTMLVideoElement): void {
  queueMicrotask(() => {
    if (video.isConnected) return;
    for (const source of Array.from(video.querySelectorAll("source")))
      source.remove();
    unloadVideo(video);
  });
}

/** Chrome keeps media time in whole microseconds: a time read back differs
 * from the one set by up to 1 µs. Half a millisecond is far below a frame. */
export const SAME_MOMENT_SECONDS = 0.0005;

/**
 * Whether the viewer is leaving the episode on screen: the address already
 * names another one, whose data and videos need the connection the players
 * hold. Back on the shown episode before the next one loaded, it is not, and
 * the players load again.
 */
export function leavingShownEpisode(
  requestedEpisodeId: number,
  shownEpisodeId: number,
): boolean {
  return requestedEpisodeId !== shownEpisodeId;
}
