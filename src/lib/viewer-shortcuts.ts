/** Keyboard shortcuts of the episode viewer that are not tied to playback. */

/**
 * `F` toggles the review flag of the current episode. The physical key is
 * checked first so the shortcut also works while a Korean IME is active
 * (`key` is then "ㄹ"). Browser shortcuts (Ctrl/Cmd/Alt+F) and key repeat
 * are left alone.
 */
export function isFlagShortcut(
  event: Pick<
    KeyboardEvent,
    "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "repeat"
  >,
): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) {
    return false;
  }
  return event.code === "KeyF" || event.key === "f" || event.key === "F";
}
