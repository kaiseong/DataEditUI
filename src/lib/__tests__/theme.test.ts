import { expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import {
  GLASS_STORAGE_KEY,
  glassFromSearch,
  glassMode,
  probeGlass,
  resolvedTheme,
  themePreference,
  THEME_BOOTSTRAP,
  THEME_STORAGE_KEY,
} from "../theme";

test("theme preferences follow the PC unless light or dark was chosen", () => {
  for (const value of [null, undefined, "", "unexpected", {}, "system"]) {
    expect(themePreference(value)).toBe("system");
  }
  expect(themePreference("light")).toBe("light");
  expect(themePreference("dark")).toBe("dark");
});

test("explicit themes override system preference", () => {
  for (const systemDark of [true, false]) {
    expect(resolvedTheme("dark", systemDark)).toBe("dark");
    expect(resolvedTheme("light", systemDark)).toBe("light");
  }
  expect(resolvedTheme("system", true)).toBe("dark");
  expect(resolvedTheme("system", false)).toBe("light");
});

/** Runs the bootstrap in a sandbox and returns what it wrote. */
function bootstrap({
  saved = {},
  search = "",
  systemDark = false,
  blocked = false,
}: {
  saved?: Record<string, string | null>;
  search?: string;
  systemDark?: boolean;
  blocked?: boolean;
}) {
  const dataset: Record<string, string> = {};
  const written: Record<string, string> = {};
  runInNewContext(THEME_BOOTSTRAP, {
    document: { documentElement: { dataset } },
    location: { search },
    URLSearchParams,
    localStorage: {
      getItem: (key: string) => {
        if (blocked) throw new Error("storage blocked");
        expect([THEME_STORAGE_KEY, GLASS_STORAGE_KEY]).toContain(key);
        return saved[key] ?? null;
      },
      setItem: (key: string, value: string) => {
        if (blocked) throw new Error("storage blocked");
        written[key] = value;
      },
    },
    matchMedia: () => ({ matches: systemDark }),
  });
  return { dataset, written };
}

test("first-paint bootstrap agrees with preference resolution", () => {
  for (const saved of [null, "invalid", "dark", "light", "system"]) {
    for (const systemDark of [false, true]) {
      const { dataset } = bootstrap({
        saved: { [THEME_STORAGE_KEY]: saved },
        systemDark,
      });
      const preference = themePreference(saved);
      expect(dataset.themePreference).toBe(preference);
      expect(dataset.theme).toBe(resolvedTheme(preference, systemDark));
    }
  }
});

test("unavailable browser storage does not prevent the default first paint", () => {
  expect(bootstrap({ blocked: true, systemDark: true }).dataset).toEqual({
    themePreference: "system",
    theme: "dark",
    glass: "on",
  });
  expect(bootstrap({ blocked: true }).dataset.theme).toBe("light");
  // the address still switches glass off for this page
  expect(bootstrap({ blocked: true, search: "?glass=off" }).dataset.glass).toBe(
    "off",
  );
});

test("glass: the address wins and is remembered, else the stored probe result", () => {
  for (const stored of [null, "on", "off", "nonsense"]) {
    const { dataset, written } = bootstrap({
      saved: { [GLASS_STORAGE_KEY]: stored },
    });
    expect(dataset.glass).toBe(glassMode(stored));
    expect(written).toEqual({});
  }
  for (const [search, glass] of [
    ["?glass=off", "off"],
    ["?dataset=x&glass=on", "on"],
  ] as const) {
    const { dataset, written } = bootstrap({
      saved: { [GLASS_STORAGE_KEY]: glass === "on" ? "off" : "on" },
      search,
    });
    expect(dataset.glass).toBe(glass);
    expect(written).toEqual({ [GLASS_STORAGE_KEY]: glass });
  }
  // an unknown value in the address changes nothing
  expect(
    bootstrap({ saved: { [GLASS_STORAGE_KEY]: "off" }, search: "?glass=maybe" })
      .dataset.glass,
  ).toBe("off");
  expect(glassFromSearch("?glass=off")).toBe("off");
  expect(glassFromSearch("?glass=on&x=1")).toBe("on");
  expect(glassFromSearch("?glass=")).toBeNull();
  expect(glassFromSearch("")).toBeNull();
});

/** A canvas whose WebGL context reports `renderer` (null: no extension). */
function canvas(context: "none" | "throws" | { renderer: string | null }) {
  return {
    getContext: () => {
      if (context === "none") return null;
      if (context === "throws") throw new Error("WebGL blocked");
      return {
        getExtension: (name: string) =>
          name === "WEBGL_debug_renderer_info"
            ? context.renderer === null
              ? null
              : { UNMASKED_RENDERER_WEBGL: 37446 }
            : { loseContext: () => {} },
        getParameter: (parameter: number) =>
          parameter === 37446 ? context.renderer : null,
      };
    },
  };
}

test("glass probe: no WebGL means off, no renderer string means on", () => {
  expect(probeGlass(canvas("none"))).toBe("off");
  expect(probeGlass(canvas("throws"))).toBe("off");
  expect(probeGlass(canvas({ renderer: null }))).toBe("on");
  for (const renderer of [
    "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)",
    "llvmpipe (LLVM 15.0.7, 256 bits)",
    "ANGLE (Microsoft, Microsoft Basic Render Driver Direct3D11 vs_5_0 ps_5_0)",
  ]) {
    expect({ renderer, glass: probeGlass(canvas({ renderer })) }).toEqual({
      renderer,
      glass: "off",
    });
  }
  for (const renderer of [
    "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    "ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    "",
  ]) {
    expect({ renderer, glass: probeGlass(canvas({ renderer })) }).toEqual({
      renderer,
      glass: "on",
    });
  }
});
