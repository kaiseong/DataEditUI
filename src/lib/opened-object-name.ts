/**
 * The name of the object the editor opens (object 1 of a result opened for
 * review). Three sources may fill the name field: the default "객체 1", a name
 * carried from the episode the batch's template was made on, and this video's
 * own saved name. Their answers arrive in either order. A carried name left
 * over the saved one would read as an edit nobody made: leaving would ask about
 * it, and 「저장하고 계속」 would store it.
 *
 * Rules: this video's saved name is the last word; a carried name fills the
 * field only while the saved name has not arrived; a name the person typed is
 * never replaced.
 */
export interface OpenedObjectName {
  /** What the name field holds. */
  current: string;
  /** The name the editor itself last put there. */
  given: string;
  /** This video's own saved name has been given. */
  ownGiven: boolean;
}

export function openedObjectName(name: string): OpenedObjectName {
  return { current: name, given: name, ownGiven: false };
}

/**
 * The state after a name arrived (`own`: this video's saved name; otherwise a
 * carried one), or null when it changes nothing.
 */
export function giveOpenedObjectName(
  state: OpenedObjectName,
  name: string,
  own: boolean,
): OpenedObjectName | null {
  if (!own && state.ownGiven) return null;
  // The field no longer holds what the editor put there: the person typed.
  if (state.current !== state.given) return null;
  return { current: name, given: name, ownGiven: state.ownGiven || own };
}
