export const PROFILE_STORAGE_KEY = "datasetui.v1.profile-id";
/** Session flag: the "who is working?" dialog was already shown once in this tab. */
export const PROFILE_PROMPT_SESSION_KEY = "datasetui.v1.profile-prompted";

export function storedProfileId(): string | null {
  try {
    return window.localStorage.getItem(PROFILE_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * What this tab does when another tab stores a profile (a `storage` event):
 * a tab without a profile adopts it; a tab working as someone else keeps its
 * user, since it may hold unsaved edits, and shows a notice; a tab already
 * on that profile, or a cleared key, has nothing to do.
 */
export function profileChangeFromOtherTab(
  currentId: string | null,
  storedId: string | null,
): "adopt" | "notice" | "none" {
  if (!storedId || storedId === currentId) return "none";
  return currentId ? "notice" : "adopt";
}

/**
 * The viewer's line when another tab stores a profile. The viewer has no
 * user switch: it saves Flags and language annotations as the user stored
 * when it opened the dataset until the page is reloaded, so it never adopts
 * a change on its own.
 */
export function viewerProfileNotice(
  openedWith: string | null,
  storedId: string | null,
): string | null {
  switch (profileChangeFromOtherTab(openedWith, storedId)) {
    case "notice":
      return "다른 탭에서 사용자를 바꿨습니다. 이 탭은 새로고침할 때까지 처음 사용자로 Flag와 언어 주석을 저장합니다.";
    case "adopt":
      return "다른 탭에서 사용자를 골랐습니다. 새로고침하면 이 탭에서도 Flag와 언어 주석을 저장합니다.";
    default:
      return null;
  }
}

type SessionStore = Pick<Storage, "getItem" | "setItem">;

/**
 * Decide whether to open the profile dialog on its own when no profile is
 * selected. Only the first mount in a tab prompts; later mounts (for example
 * coming back from the Viewer, which lives outside the workbench layout)
 * stay quiet and let the header button or a profile-requiring action open it.
 */
export function shouldAutoPromptForProfile(
  hasProfile: boolean,
  store: SessionStore | null = sessionStore(),
): boolean {
  if (hasProfile) return false;
  if (!store) return true;
  try {
    if (store.getItem(PROFILE_PROMPT_SESSION_KEY)) return false;
    store.setItem(PROFILE_PROMPT_SESSION_KEY, "1");
  } catch {
    /* Storage can be disabled by browser policy; prompt anyway. */
  }
  return true;
}

function sessionStore(): SessionStore | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/**
 * The server's order of users: its name key (NFKC, case folded)
 * compared code point by code point, then the creation time. A list changed
 * on this screen (a user added, renamed or restored) keeps the order a
 * reload shows.
 */
export function sortProfilesLikeServer<
  T extends { name: string; created_at: string },
>(profiles: readonly T[]): T[] {
  const key = (name: string) => name.normalize("NFKC").toLowerCase();
  const compare = (a: string, b: string) => {
    const left = [...a];
    const right = [...b];
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
      const difference =
        (left[index].codePointAt(0) ?? 0) - (right[index].codePointAt(0) ?? 0);
      if (difference) return difference;
    }
    return left.length - right.length;
  };
  return [...profiles].sort(
    (a, b) =>
      compare(key(a.name), key(b.name)) || compare(a.created_at, b.created_at),
  );
}
