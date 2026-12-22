"use client";

import { type RefObject, useLayoutEffect } from "react";

/**
 * Step 1, side by side (window 1340px or wider): the settings sheet is drawn at
 * the top of the 400px object column and the camera tabs share the frame
 * controls' row, while both stay where they are in the DOM (single instances,
 * outside the camera editors, so the unsaved-edit guard and the tab focus work
 * the same in both layouts). The stylesheet needs their sizes for that: the
 * settings' height (the object column starts under it) and the tab list's width
 * and height (the frame controls keep clear of it). They are published on the
 * step as --seg-setup-h, --seg-tabs-w and --seg-tabs-h; the stacked layout does
 * not read them.
 */
export function useSideLayoutSizes(
  step: RefObject<HTMLElement | null>,
  /** Changes when the settings or the tabs are mounted again. */
  mounted: unknown,
) {
  useLayoutEffect(() => {
    const host = step.current;
    if (!host || typeof ResizeObserver === "undefined") return;
    const setup = host.querySelector<HTMLElement>(
      ":scope > .segmentation-setup",
    );
    const tabs = host.querySelector<HTMLElement>(
      ".segmentation-camera-tablist",
    );
    const publish = () => {
      // Hidden (another step is shown): keep the last sizes.
      if (setup?.offsetHeight)
        host.style.setProperty("--seg-setup-h", `${setup.offsetHeight}px`);
      if (tabs?.offsetHeight) {
        host.style.setProperty("--seg-tabs-w", `${tabs.offsetWidth}px`);
        host.style.setProperty("--seg-tabs-h", `${tabs.offsetHeight}px`);
      }
    };
    publish();
    const observer = new ResizeObserver(publish);
    if (setup) observer.observe(setup);
    if (tabs) observer.observe(tabs);
    return () => observer.disconnect();
  }, [step, mounted]);
}
