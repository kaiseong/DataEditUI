/**
 * How long after a save opened the next, empty object a press of 저장 on it
 * is taken for the second press of the same click (a double click is under
 * half a second).
 */
export const SAVE_REPEAT_MS = 1000;

/**
 * Whether a press of 저장 is the queued second press of the save that has just
 * opened this object: the object is new, untouched (nothing to save), and was
 * opened by that save less than SAVE_REPEAT_MS ago. Such a press is ignored
 * instead of refusing the empty object over the save's notice; a later press,
 * or one on an edited object, is handled as usual.
 */
export function isRepeatedSavePress({
  isNew,
  dirty,
  openedBySaveAt,
  now,
}: {
  isNew: boolean;
  dirty: boolean;
  /** When a save opened the object now open (null: not opened by a save). */
  openedBySaveAt: number | null;
  now: number;
}): boolean {
  return (
    isNew &&
    !dirty &&
    openedBySaveAt !== null &&
    now - openedBySaveAt >= 0 &&
    now - openedBySaveAt < SAVE_REPEAT_MS
  );
}
