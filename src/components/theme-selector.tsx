"use client";

import { useEffect, useSyncExternalStore } from "react";
import { LuSunMoon } from "react-icons/lu";
import {
  GLASS_STORAGE_KEY,
  probeGlass,
  resolvedTheme,
  themePreference,
  THEME_STORAGE_KEY,
  type ThemePreference,
} from "@/lib/theme";

const CHANGE_EVENT = "datasetui-theme-change";

function currentPreference() {
  return themePreference(document.documentElement.dataset.themePreference);
}

function applyTheme(preference: ThemePreference) {
  document.documentElement.dataset.themePreference = preference;
  document.documentElement.dataset.theme = resolvedTheme(
    preference,
    window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(callback: () => void) {
  window.addEventListener(CHANGE_EVENT, callback);
  return () => window.removeEventListener(CHANGE_EVENT, callback);
}

export function ThemeController() {
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const updateSystem = () => applyTheme(currentPreference());
    const updateStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY || event.key === null) {
        applyTheme(themePreference(event.newValue));
      }
    };
    updateSystem();
    // Once per browser, after first paint: glass off on a software renderer.
    // A stored value (the probe's, or ?glass=off|on) is never re-probed.
    let stored: string | null = null;
    try {
      stored = window.localStorage.getItem(GLASS_STORAGE_KEY);
    } catch {
      stored = null;
    }
    if (stored !== "on" && stored !== "off") {
      const glass = probeGlass(document.createElement("canvas"));
      document.documentElement.dataset.glass = glass;
      try {
        window.localStorage.setItem(GLASS_STORAGE_KEY, glass);
      } catch {
        // Without storage the probe runs again on the next page load.
      }
    }
    media.addEventListener("change", updateSystem);
    window.addEventListener("storage", updateStorage);
    return () => {
      media.removeEventListener("change", updateSystem);
      window.removeEventListener("storage", updateStorage);
    };
  }, []);
  return null;
}

export function ThemeSelector() {
  const preference = useSyncExternalStore(
    subscribe,
    currentPreference,
    () => "system" as const,
  );
  return (
    <label className="theme-selector">
      <LuSunMoon aria-hidden />
      <span className="sr-only">화면 테마</span>
      <select
        value={preference}
        onChange={(event) => {
          const next = themePreference(event.currentTarget.value);
          applyTheme(next);
          try {
            window.localStorage.setItem(THEME_STORAGE_KEY, next);
          } catch {
            // Theme selection still works when browser storage is unavailable.
          }
        }}
      >
        <option value="system">시스템</option>
        <option value="light">라이트</option>
        <option value="dark">다크</option>
      </select>
    </label>
  );
}
