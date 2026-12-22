import { describe, expect, test } from "bun:test";
import {
  PROFILE_PROMPT_SESSION_KEY,
  profileChangeFromOtherTab,
  shouldAutoPromptForProfile,
  viewerProfileNotice,
} from "../profile-selection";

function fakeSession() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    data,
  };
}

describe("profile auto prompt", () => {
  test("never prompts when a profile is already selected", () => {
    const store = fakeSession();
    expect(shouldAutoPromptForProfile(true, store)).toBe(false);
    expect(store.data.size).toBe(0);
  });

  test("prompts once per tab, then stays quiet on later layout mounts", () => {
    const store = fakeSession();
    expect(shouldAutoPromptForProfile(false, store)).toBe(true);
    expect(store.getItem(PROFILE_PROMPT_SESSION_KEY)).toBe("1");
    expect(shouldAutoPromptForProfile(false, store)).toBe(false);
    expect(shouldAutoPromptForProfile(false, store)).toBe(false);
  });

  test("prompts when session storage is unavailable or throws", () => {
    expect(shouldAutoPromptForProfile(false, null)).toBe(true);
    const broken = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => undefined,
    };
    expect(shouldAutoPromptForProfile(false, broken)).toBe(true);
  });
});

describe("profile chosen in another tab", () => {
  test("a tab without a user adopts it, a tab working as another user only hears about it", () => {
    expect(profileChangeFromOtherTab(null, "bada")).toBe("adopt");
    expect(profileChangeFromOtherTab("haneul", "bada")).toBe("notice");
  });

  test("the same user or a cleared key changes nothing", () => {
    expect(profileChangeFromOtherTab("haneul", "haneul")).toBe("none");
    expect(profileChangeFromOtherTab("haneul", null)).toBe("none");
    expect(profileChangeFromOtherTab(null, null)).toBe("none");
  });

  test("the viewer keeps its user and says how to take the new one", () => {
    expect(viewerProfileNotice("haneul", "bada")).toContain(
      "새로고침할 때까지 처음 사용자로",
    );
    expect(viewerProfileNotice(null, "bada")).toContain(
      "새로고침하면 이 탭에서도",
    );
    // Switched back, or the key cleared: nothing to say.
    expect(viewerProfileNotice("haneul", "haneul")).toBeNull();
    expect(viewerProfileNotice("haneul", null)).toBeNull();
  });
});
