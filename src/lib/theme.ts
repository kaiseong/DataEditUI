export type ThemePreference = "dark" | "light" | "system";
export type GlassMode = "on" | "off";
export const THEME_STORAGE_KEY = "datasetui.v1.theme";
export const GLASS_STORAGE_KEY = "datasetui.v1.glass";

/** Anything but an explicit choice follows the PC. */
export function themePreference(value: unknown): ThemePreference {
  return value === "light" || value === "dark" ? value : "system";
}

export function resolvedTheme(
  preference: ThemePreference,
  systemDark: boolean,
) {
  return preference === "system" ? (systemDark ? "dark" : "light") : preference;
}

export function glassMode(value: unknown): GlassMode {
  return value === "off" ? "off" : "on";
}

/** `?glass=off` / `?glass=on` in a page address, else null. */
export function glassFromSearch(search: string): GlassMode | null {
  const value = new URLSearchParams(search).get("glass");
  return value === "off" || value === "on" ? value : null;
}

/** Renderers that draw the page in software: blur is slow there. */
const SOFTWARE_RENDERER =
  /swiftshader|llvmpipe|softpipe|microsoft basic render driver/i;

type GlassProbeCanvas = {
  getContext(kind: string): unknown;
};

type ProbeContext = {
  getExtension(name: string): unknown;
  getParameter(parameter: number): unknown;
};

/**
 * Glass for this browser, from its WebGL renderer: no WebGL context at all
 * means off; a context without a renderer string means on; a software
 * rasteriser means off.
 */
export function probeGlass(canvas: GlassProbeCanvas): GlassMode {
  let context: ProbeContext | null = null;
  try {
    context = (canvas.getContext("webgl") ??
      canvas.getContext("experimental-webgl")) as ProbeContext | null;
  } catch {
    context = null;
  }
  if (!context) return "off";
  let renderer: unknown = null;
  try {
    const info = context.getExtension("WEBGL_debug_renderer_info") as {
      UNMASKED_RENDERER_WEBGL: number;
    } | null;
    if (info) renderer = context.getParameter(info.UNMASKED_RENDERER_WEBGL);
  } catch {
    renderer = null;
  }
  try {
    (
      context.getExtension("WEBGL_lose_context") as {
        loseContext(): void;
      } | null
    )?.loseContext();
  } catch {
    // Releasing the probe context early is only a courtesy.
  }
  return typeof renderer === "string" && SOFTWARE_RENDERER.test(renderer)
    ? "off"
    : "on";
}

// Runs before body paint: theme from the stored choice (else the PC), glass
// from the address (?glass=off|on, remembered), else the stored probe result.
// No user-provided value is interpolated into the script.
export const THEME_BOOTSTRAP = `(()=>{const r=document.documentElement;let p="system",g=null;try{const v=localStorage.getItem("${THEME_STORAGE_KEY}");if(v==="light"||v==="dark")p=v}catch{}try{const q=new URLSearchParams(location.search).get("glass");if(q==="off"||q==="on"){g=q;try{localStorage.setItem("${GLASS_STORAGE_KEY}",q)}catch{}}}catch{}if(g===null){try{g=localStorage.getItem("${GLASS_STORAGE_KEY}")}catch{}}r.dataset.themePreference=p;r.dataset.theme=p==="system"?(matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"):p;r.dataset.glass=g==="off"?"off":"on"})()`;
