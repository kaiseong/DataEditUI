import { describe, expect, test } from "bun:test";
import ts from "typescript";
import { CHART_SERIES_COLORS } from "@/utils/constants";

// Both themes draw from the same rules: the light theme only redefines the
// colour tokens (theme.css), and the Tailwind palette names are re-pointed to
// the tokens once (@theme inline in globals.css). These guards keep it so.
// Most checks also run on a sample that must fail.
const GLOBALS = await Bun.file("src/app/globals.css").text();
const THEME = await Bun.file("src/app/theme.css").text();

/** `--name: value;` declarations of the first `<selector> {` block. */
function tokens(css: string, selector: string): Map<string, string> {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`${selector} block not found`);
  const body = css.slice(start, css.indexOf("}", start));
  return new Map(
    [...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((match) => [
      match[1],
      match[2].trim(),
    ]),
  );
}

const DARK = tokens(GLOBALS, ":root");
const LIGHT_OVERRIDES = tokens(THEME, 'html[data-theme="light"]');
const LIGHT = new Map([...DARK, ...LIGHT_OVERRIDES]);
/** Tokens that are the same in both themes on purpose. */
const THEME_INDEPENDENT = new Set([
  "--radius",
  "--seg-protect",
  "--seg-replace",
  "--well",
  "--brand-red",
]);
/** What text, status colours and chart lines sit on. */
const SURFACES = [
  "--bg",
  "--surface-0",
  "--surface-1",
  "--surface-2",
  "--field",
  "--btn",
  "--glass-solid",
];
/** Text also sits on a hovered button. */
const TEXT_SURFACES = [...SURFACES, "--btn-hover"];

/** An opaque `#rrggbb` as its 0–255 channels. */
function channels(hex: string): [number, number, number] {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!match) throw new Error(`not an opaque hex colour: ${hex}`);
  const [r, g, b] = [0, 2, 4].map((at) =>
    parseInt(match[1].slice(at, at + 2), 16),
  );
  return [r, g, b];
}

type Rgb = [number, number, number];

function luminance(color: string | Rgb): number {
  const [r, g, b] = (typeof color === "string" ? channels(color) : color).map(
    (value) => {
      const channel = value / 255;
      return channel <= 0.03928
        ? channel / 12.92
        : ((channel + 0.055) / 1.055) ** 2.4;
    },
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string | Rgb, b: string | Rgb): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
}

/** The channels and alpha of `rgba(r, g, b, a)` / `rgb(r g b / a%)`. */
function rgba(translucent: string): [number, number, number, number] {
  const parts = translucent.match(/[\d.]+%?/g);
  if (!parts || parts.length !== 4)
    throw new Error(`not an rgb() colour with alpha: ${translucent}`);
  const alpha = parts[3].endsWith("%")
    ? parseFloat(parts[3]) / 100
    : parseFloat(parts[3]);
  return [
    parseFloat(parts[0]),
    parseFloat(parts[1]),
    parseFloat(parts[2]),
    alpha,
  ];
}

/** A translucent `rgba(r, g, b, a)` / `rgb(r g b / a%)` laid over an opaque colour. */
function over(translucent: string, base: string | Rgb): Rgb {
  const [r, g, b, alpha] = rgba(translucent);
  const below = typeof base === "string" ? channels(base) : base;
  return [r, g, b].map(
    (value, at) => alpha * value + (1 - alpha) * below[at],
  ) as Rgb;
}

/** A selector list split at its top-level commas, whitespace collapsed. */
function selectorList(list: string): string[] {
  const selectors: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < list.length; at++) {
    if (list[at] === "(") depth++;
    else if (list[at] === ")") depth--;
    else if (list[at] === "," && depth === 0) {
      selectors.push(list.slice(start, at));
      start = at + 1;
    }
  }
  selectors.push(list.slice(start));
  return selectors.map((selector) =>
    selector
      .replace(/\s+/g, " ")
      .replace(/\(\s+/g, "(")
      .replace(/\s+\)/g, ")")
      .trim(),
  );
}

/** Rules of a stylesheet as [selectors, declarations], comments removed. */
function rules(css: string): [string[], string][] {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => [
    selectorList(match[1]),
    match[2],
  ]);
}

/** The `property` of the first rule whose selector list names `selector`. */
function declared(css: string, selector: string, property: string) {
  const rule = rules(css).find(([selectors]) => selectors.includes(selector));
  if (!rule) throw new Error(`${selector} not found`);
  return new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`).exec(rule[1])?.[1];
}

/** The `property` of the last rule naming `selector` that declares it (what
 * the cascade draws among rules of one specificity), whitespace collapsed. */
function drawn(css: string, selector: string, property: string) {
  const pattern = new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`);
  return rules(css)
    .filter(([selectors]) => selectors.includes(selector))
    .map(([, body]) => pattern.exec(body)?.[1])
    .filter((value): value is string => value !== undefined)
    .map((value) =>
      value.replace(/\s+/g, " ").replace(/\(\s/g, "(").replace(/\s\)/g, ")"),
    )
    .at(-1);
}

/** `color-mix(in srgb, a <percent>%, b)` of two opaque hex colours. */
function mix(a: string, percent: number, b: string): Rgb {
  const [first, second] = [channels(a), channels(b)];
  return [0, 1, 2].map(
    (at) => (percent / 100) * first[at] + (1 - percent / 100) * second[at],
  ) as Rgb;
}

/** `name on surface` pairs of `names` × `surfaces` under 4.5:1 (or `limit`). */
function weakPairs(
  values: Map<string, string>,
  names: string[],
  surfaces: string[],
  limit = 4.5,
): string[] {
  return names.flatMap((name) =>
    surfaces
      .filter(
        (surface) => contrast(values.get(name)!, values.get(surface)!) < limit,
      )
      .map((surface) => `${name} on ${surface}`),
  );
}

describe("theme tokens", () => {
  test("every colour token has a light-theme value", () => {
    const missing = [...DARK.keys()].filter(
      (name) => !THEME_INDEPENDENT.has(name) && !LIGHT_OVERRIDES.has(name),
    );
    expect(missing).toEqual([]);
  });

  test("the theme-independent list is exact: dark tokens the light theme leaves alone", () => {
    // An entry that is not defined or that the light theme redefines fails
    const surplus = (names: Iterable<string>) =>
      [...names].filter((name) => !DARK.has(name) || LIGHT_OVERRIDES.has(name));
    expect(surplus(["--radius", "--gone", "--bg"])).toEqual(["--gone", "--bg"]);
    expect(surplus(THEME_INDEPENDENT)).toEqual([]);
  });

  test("segmentation kind colours are defined once for both themes", () => {
    expect(DARK.get("--seg-protect")).toBeDefined();
    expect(DARK.get("--seg-replace")).toBeDefined();
    expect(LIGHT_OVERRIDES.has("--seg-protect")).toBe(false);
    expect(LIGHT_OVERRIDES.has("--seg-replace")).toBe(false);
  });

  test("the contrast checks fail a weak pair", () => {
    // sample: a dim grey on a dark sheet
    const sample = new Map([
      ["--text-faint", "#5b6274"],
      ["--surface-0", "#1b1e2d"],
    ]);
    expect(weakPairs(sample, ["--text-faint"], ["--surface-0"])).toEqual([
      "--text-faint on --surface-0",
    ]);
  });

  for (const [theme, values] of [
    ["dark", DARK],
    ["light", LIGHT],
  ] as const) {
    test(`${theme}: text and status colours read on every surface (4.5:1)`, () => {
      expect(
        weakPairs(
          values,
          [
            "--text-primary",
            "--text-muted",
            "--text-faint",
            "--accent",
            "--ok",
            "--warn",
            "--danger",
            "--info",
            "--flag",
          ],
          TEXT_SURFACES,
        ),
      ).toEqual([]);
    });

    test(`${theme}: input and select edges stand out from every surface (3:1)`, () => {
      expect(weakPairs(values, ["--border-input"], SURFACES, 3)).toEqual([]);
    });

    test(`${theme}: ink on its fill reads (4.5:1)`, () => {
      const pairs = [
        ["--on-primary", "--primary"],
        ["--on-primary", "--primary-hover"],
        ["--ok", "--ok-soft"],
        ["--warn", "--warn-soft"],
        ["--danger", "--danger-soft"],
        ["--info", "--info-soft"],
        ["--accent", "--tag"],
        ["--mark-ink", "--mark"],
      ];
      expect(
        pairs.flatMap(([ink, fill]) =>
          weakPairs(values, [ink], [fill]).length ? [`${ink} on ${fill}`] : [],
        ),
      ).toEqual([]);
    });
  }
});

/** The pane colour of `--glass` with `--glass-filter` over a flat backdrop:
 * saturate, contrast and brightness in sRGB, each clamped (blur does nothing
 * on a flat colour), then the translucent glass colour on top. */
function glassPane(glass: string, filter: string, backdrop: Rgb): Rgb {
  const amount = (name: string) =>
    Number(new RegExp(`${name}\\(([\\d.]+)\\)`).exec(filter)?.[1] ?? 1);
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  const s = amount("saturate");
  const [r, g, b] = backdrop.map((value) => value / 255);
  let pane = [
    (0.213 + 0.787 * s) * r + (0.715 - 0.715 * s) * g + (0.072 - 0.072 * s) * b,
    (0.213 - 0.213 * s) * r + (0.715 + 0.285 * s) * g + (0.072 - 0.072 * s) * b,
    (0.213 - 0.213 * s) * r + (0.715 - 0.715 * s) * g + (0.072 + 0.928 * s) * b,
  ].map(clamp);
  pane = pane.map((value) => clamp((value - 0.5) * amount("contrast") + 0.5));
  pane = pane.map((value) => clamp(value * amount("brightness")));
  return over(glass, pane.map((value) => value * 255) as Rgb);
}

/** Black, white, mid grey and the six primaries and secondaries. */
const BACKDROPS: Record<string, Rgb> = {
  black: [0, 0, 0],
  white: [255, 255, 255],
  grey: [128, 128, 128],
  red: [255, 0, 0],
  green: [0, 255, 0],
  blue: [0, 0, 255],
  cyan: [0, 255, 255],
  magenta: [255, 0, 255],
  yellow: [255, 255, 0],
};

/** `ink over backdrop` pairs below the ink's limit on the frosted pane. */
function weakOnGlass(values: Map<string, string>): string[] {
  const limits: [string, number][] = [
    ["--on-glass", 4.5],
    ["--on-glass-2", 4.5],
    ["--numeral", 3],
  ];
  return limits.flatMap(([ink, limit]) =>
    Object.entries(BACKDROPS)
      .filter(
        ([, backdrop]) =>
          contrast(
            values.get(ink)!,
            glassPane(
              values.get("--glass")!,
              values.get("--glass-filter")!,
              backdrop,
            ),
          ) < limit,
      )
      .map(([name]) => `${ink} over ${name}`),
  );
}

describe("text on glass", () => {
  test("the glass check fails a pane that lets the backdrop through", () => {
    const sample = new Map([...DARK, ["--glass", "rgba(44, 49, 82, 0.2)"]]);
    expect(weakOnGlass(sample)).toContain("--on-glass-2 over white");
  });

  for (const [theme, values] of [
    ["dark", DARK],
    ["light", LIGHT],
  ] as const) {
    test(`${theme}: rail and band inks read over any backdrop`, () => {
      expect(weakOnGlass(values)).toEqual([]);
    });

    test(`${theme}: the same inks read on the solid pane (4.5:1)`, () => {
      expect(
        weakPairs(
          values,
          ["--on-glass", "--on-glass-2", "--numeral"],
          ["--glass-solid"],
        ),
      ).toEqual([]);
    });
  }
});

/** The `@theme inline` block of globals.css as `--color-*` name → value. */
function bridge(css: string): Map<string, string> {
  const start = css.indexOf("@theme inline {");
  if (start < 0) throw new Error("@theme inline block not found");
  return new Map(
    [
      ...css
        .slice(start, css.indexOf("}", start))
        .matchAll(/(--color-[\w-]+):\s*([^;]+);/g),
    ].map((match) => [match[1], match[2].trim()]),
  );
}

const BRIDGE = bridge(GLOBALS);

/** A Tailwind palette colour class: its whole name and its family-shade. */
const PALETTE_CLASS =
  /(?<![\w:/[-])((?:[\w-]+:)*(?:text|bg|border(?:-[trblxy])?|ring|divide|outline|fill|stroke|from|via|to|accent|caret|decoration|shadow|placeholder)-(white|black|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})(?:\/\d+)?)(?![\w/-])/g;

/** Palette classes left on Tailwind's own colours, by file: media, dark in
 * both themes on purpose (the frame and video wells, the point marks over a
 * frame). */
const MEDIA: Record<string, string[]> = {
  "src/components/simple-videos-player.tsx": ["bg-black"],
  "src/components/workbench/segmentation/episode-videos.tsx": ["bg-black"],
  "src/components/workbench/segmentation/frame-canvas.tsx": [
    "border-slate-950",
  ],
};

/** `path: class` of palette classes that neither the bridge re-points nor
 * the media list allows for that file. */
function unbridged(
  files: [string, string][],
  bridged: Map<string, string>,
  media: Record<string, string[]>,
): string[] {
  const found = new Set<string>();
  for (const [path, source] of files) {
    for (const [, name, shade] of source.matchAll(PALETTE_CLASS)) {
      if (bridged.has(`--color-${shade}`)) continue;
      if (media[path]?.includes(name.replace(/^(?:[\w-]+:)+/, ""))) continue;
      found.add(`${path}: ${name}`);
    }
  }
  return [...found];
}

/** `path: class` of media-list entries their file does not use (the
 * list is exact). */
function surplusMedia(
  files: [string, string][],
  media: Record<string, string[]>,
): string[] {
  return Object.entries(media).flatMap(([path, names]) => {
    const source = files.find(([file]) => file === path)?.[1] ?? "";
    const used = new Set(
      [...source.matchAll(PALETTE_CLASS)].map(([, name]) =>
        name.replace(/^(?:[\w-]+:)+/, ""),
      ),
    );
    return names
      .filter((name) => !used.has(name))
      .map((name) => `${path}: ${name}`);
  });
}

/** The palette names of the media list (`bg-black` → `--color-black`). */
const MEDIA_SHADES = [
  ...new Set(
    Object.values(MEDIA)
      .flat()
      .flatMap((name) =>
        [...` ${name} `.matchAll(PALETTE_CLASS)].map(
          ([, , shade]) => `--color-${shade}`,
        ),
      ),
  ),
].sort();

/** `path: class` of media-list classes used in a file not listed for them. */
function strayMedia(
  files: [string, string][],
  media: Record<string, string[]>,
): string[] {
  const listed = new Set(Object.values(media).flat());
  const found = new Set<string>();
  for (const [path, source] of files) {
    for (const [, name] of source.matchAll(PALETTE_CLASS)) {
      const base = name.replace(/^(?:[\w-]+:)+/, "");
      if (listed.has(base) && !media[path]?.includes(base))
        found.add(`${path}: ${name}`);
    }
  }
  return [...found];
}

describe("Tailwind palette bridge", () => {
  test("the palette checks fail an unknown shade and a stray media class", () => {
    const sample: [string, string][] = [
      [
        "src/components/x.tsx",
        'className="text-violet-300 bg-black hover:text-slate-400"',
      ],
    ];
    expect(unbridged(sample, BRIDGE, MEDIA)).toEqual([
      "src/components/x.tsx: text-violet-300",
      "src/components/x.tsx: bg-black",
    ]);
    expect(strayMedia(sample, MEDIA)).toEqual([
      "src/components/x.tsx: bg-black",
    ]);
    expect(
      unbridged(sample, new Map([["--color-violet-300", "var(--accent)"]]), {
        "src/components/x.tsx": ["bg-black"],
      }),
    ).toEqual(["src/components/x.tsx: hover:text-slate-400"]);
  });

  test("every palette colour class in the app is re-pointed to a token or is media", async () => {
    // .ts files too: a class named in a .ts constant is built and rendered.
    // Use a token utility (text-ink-2, bg-[var(--surface-1)]) for new code.
    expect(unbridged(await sources(), BRIDGE, MEDIA)).toEqual([]);
  });

  test("a media class appears only in the files listed for it", async () => {
    expect(strayMedia(await sources(), MEDIA)).toEqual([]);
  });

  test("the media list is exact: each entry is used in its file", async () => {
    expect(
      surplusMedia([["src/components/x.tsx", 'className="bg-black"']], {
        "src/components/x.tsx": ["bg-black", "text-violet-300"],
        "src/components/gone.tsx": ["bg-black"],
      }),
    ).toEqual([
      "src/components/x.tsx: text-violet-300",
      "src/components/gone.tsx: bg-black",
    ]);
    expect(surplusMedia(await sources(), MEDIA)).toEqual([]);
  });

  test("the bridge is exact: every re-pointed palette name is used", async () => {
    // A re-pointed family-shade that no class uses is surplus; the
    // token utilities (ink, line, primary …) stay for new code. Uses are
    // read from .ts files too: Tailwind builds a class named in any source.
    const palette = /^--color-(?:white|black|[a-z]+-\d{2,3})$/;
    const unused = (bridged: Iterable<string>, files: [string, string][]) => {
      const used = new Set(
        files.flatMap(([, source]) =>
          [...source.matchAll(PALETTE_CLASS)].map(
            ([, , shade]) => `--color-${shade}`,
          ),
        ),
      );
      return [...bridged].filter(
        (name) => palette.test(name) && !used.has(name),
      );
    };
    expect(
      unused(
        ["--color-ink", "--color-slate-400", "--color-violet-300"],
        [["src/components/x.tsx", 'className="hover:text-slate-400"']],
      ),
    ).toEqual(["--color-violet-300"]);
    expect(unused(BRIDGE.keys(), await sources())).toEqual([]);
  });

  test("the bridge points every palette name at a defined token", () => {
    const defined = new Set([
      ...DARK_ALL.keys(),
      ...tokens(GLOBALS.slice(GLOBALS.indexOf(":root {") + 1), ":root").keys(),
    ]);
    const broken = [...BRIDGE]
      .filter(([, value]) => {
        const name = /^var\((--[\w-]+)\)$/.exec(value)?.[1];
        return !name || !defined.has(name);
      })
      .map(([name, value]) => `${name}: ${value}`);
    expect(broken).toEqual([]);
    // the media list's names stay Tailwind's (read from the list)
    expect(MEDIA_SHADES).toEqual(["--color-black", "--color-slate-950"]);
    for (const name of MEDIA_SHADES) expect(BRIDGE.has(name)).toBe(false);
  });
});

const THEME_ROOT = tokens(THEME, ":root");
const DARK_ALL = new Map([...DARK, ...THEME_ROOT]);
const LIGHT_ALL = new Map([...DARK_ALL, ...LIGHT_OVERRIDES]);
const CHART_SERIES = CHART_SERIES_COLORS.map(
  (color) => /^var\((--[\w-]+)\)$/.exec(color)?.[1] ?? color,
);

describe("chart series colours", () => {
  test("the charts draw their series with theme tokens, in a fixed order", () => {
    expect(CHART_SERIES).toEqual(
      Array.from({ length: 12 }, (_, at) => `--chart-series-${at + 1}`),
    );
    for (const name of CHART_SERIES) {
      expect({ name, dark: THEME_ROOT.has(name) }).toEqual({
        name,
        dark: true,
      });
      expect({ name, light: LIGHT_OVERRIDES.has(name) }).toEqual({
        name,
        light: true,
      });
    }
  });

  for (const [theme, values] of [
    ["dark", DARK_ALL],
    ["light", LIGHT_ALL],
  ] as const) {
    test(`${theme}: every series line stands out from every surface (3:1)`, () => {
      expect(weakPairs(values, CHART_SERIES, SURFACES, 3)).toEqual([]);
    });
  }
});

describe("scrollbar", () => {
  for (const [theme, values] of [
    ["dark", DARK],
    ["light", LIGHT],
  ] as const) {
    test(`${theme}: the thumb shows on every surface and more on hover`, () => {
      for (const surface of SURFACES) {
        const base = values.get(surface)!;
        const thumb = contrast(
          over(values.get("--scrollbar-thumb")!, base),
          base,
        );
        const hover = contrast(
          over(values.get("--scrollbar-thumb-hover")!, base),
          base,
        );
        // 6% white on the dark page would be about 1.1:1, next to invisible.
        expect({ surface, thumb: thumb >= 1.6, hover: hover > thumb }).toEqual({
          surface,
          thumb: true,
          hover: true,
        });
      }
    });
  }

  test("both themes draw the thumb from the tokens, Firefox included", () => {
    expect(declared(GLOBALS, "*::-webkit-scrollbar-thumb", "background")).toBe(
      "var(--scrollbar-thumb)",
    );
    expect(
      declared(GLOBALS, "*::-webkit-scrollbar-thumb:hover", "background-color"),
    ).toBe("var(--scrollbar-thumb-hover)");
    expect(GLOBALS.replace(/\s+/g, " ")).toContain(
      "@supports not selector(::-webkit-scrollbar) { html { scrollbar-color: var(--scrollbar-thumb) transparent; } }",
    );
    expect(THEME).not.toContain("::-webkit-scrollbar");
  });
});

const WORKBENCH_CSS = [
  GLOBALS,
  ...(await Promise.all(
    [...new Bun.Glob("src/components/workbench/*.css").scanSync(".")].map(
      (path) => Bun.file(path).text(),
    ),
  )),
].join("\n");

/** `selectors: colour` of placeholder rules not in the faint ink. */
function loudPlaceholders(css: string): string[] {
  return rules(css)
    .filter(([selectors]) =>
      selectors.some((selector) => selector.includes("::placeholder")),
    )
    .map(([selectors, body]) => [
      selectors.join(", "),
      /color:\s*([^;]+);/.exec(body)?.[1],
    ])
    .filter(([, colour]) => colour !== "var(--text-faint)")
    .map(([selectors, colour]) => `${selectors}: ${colour}`);
}

describe("dark text colours", () => {
  test("input placeholders are the faint ink (4.5:1 on every surface)", () => {
    expect(
      loudPlaceholders(".a::placeholder { color: var(--text-muted); }"),
    ).toEqual([".a::placeholder: var(--text-muted)"]);
    expect(
      rules(WORKBENCH_CSS).filter(([selectors]) =>
        selectors.some((selector) => selector.includes("::placeholder")),
      ).length,
    ).toBeGreaterThanOrEqual(3);
    expect(loudPlaceholders(WORKBENCH_CSS)).toEqual([]);
  });

  test("merge notes and camera tab captions are muted; a left-out dataset warns", () => {
    expect(declared(WORKBENCH_CSS, ".merge-checks__note", "color")).toBe(
      "var(--text-muted)",
    );
    expect(declared(WORKBENCH_CSS, ".merge-checks__note--warn", "color")).toBe(
      "var(--warn)",
    );
    expect(
      declared(WORKBENCH_CSS, ".segmentation-camera-tab small", "color"),
    ).toBe("var(--text-muted)");
  });

  test("library path hints and output card notes are muted", () => {
    // Small text a user reads: the faint grey is about 3.2:1 on the dark page.
    for (const selector of [
      ".workbench-shell .dataset-row__path-hint",
      ".segmentation-output-card > label > small",
    ]) {
      expect({
        selector,
        color: drawn(WORKBENCH_CSS, selector, "color"),
      }).toEqual({ selector, color: "var(--text-muted)" });
    }
  });

  test("HF chips, the unsupported badge and the job icon use theme tokens", () => {
    expect(declared(GLOBALS, ".hf-status", "color")).toBe("var(--text-muted)");
    for (const state of [
      ".hf-status--queued",
      ".hf-status--downloading",
      ".hf-status--update_available",
    ]) {
      expect({ state, color: declared(GLOBALS, state, "color") }).toEqual({
        state,
        color: "var(--accent)",
      });
    }
    expect(declared(GLOBALS, ".readiness-badge--unsupported", "color")).toBe(
      "var(--text-muted)",
    );
    // The job row's badge.
    expect(declared(GLOBALS, ".job-row__state", "color")).toBe(
      "var(--text-muted)",
    );
  });
});

describe("danger confirm buttons", () => {
  // 취소하기 (job cancel) and 휴지통으로 이동 (dataset trash) sit on a red-tinted
  // panel. A translucent fill stacked on that tint takes the light theme's red
  // text under 4.5:1, so both use an opaque fill: --danger at 10% (hover 16%)
  // on --surface-0, written out as a token pair for each theme.
  for (const selector of [
    ".job-cancel-control__confirm-button",
    ".dataset-delete-disclosure__confirm",
  ]) {
    test(`${selector}: the red text reads on its opaque fill (4.5:1)`, () => {
      const unimportant = (value: string | undefined) =>
        value?.replace(/\s*!important$/, "");
      expect(unimportant(drawn(GLOBALS, selector, "color"))).toBe(
        "var(--danger)",
      );
      // Tokens instead of color-mix(), so the fill reads as a role in both themes
      expect(unimportant(drawn(GLOBALS, selector, "background"))).toBe(
        "var(--danger-answer)",
      );
      expect(
        unimportant(
          drawn(GLOBALS, `${selector}:hover:not(:disabled)`, "background"),
        ),
      ).toBe("var(--danger-answer-hover)");
      // theme.css leaves them to the tokens
      expect(THEME).not.toContain(selector);
      for (const [theme, values] of [
        ["dark", DARK],
        ["light", LIGHT],
      ] as const) {
        for (const [token, percent] of [
          ["--danger-answer", 10],
          ["--danger-answer-hover", 16],
        ] as const) {
          const mixed = mix(
            values.get("--danger")!,
            percent,
            values.get("--surface-0")!,
          );
          const fill = channels(values.get(token)!);
          const ratio = contrast(values.get("--danger")!, fill);
          expect({
            theme,
            token,
            mixed: fill.every(
              (value, at) => Math.abs(value - mixed[at]) <= 0.5,
            ),
            ok: ratio >= 4.5,
          }).toEqual({ theme, token, mixed: true, ok: true });
        }
      }
    });
  }
});

/** `selectors { property: value }` of colour declarations written out. */
function literalTextColours(css: string): string[] {
  return rules(css).flatMap(([selectors, body]) =>
    [...body.matchAll(/(?:^|[;\s])(color|accent-color):\s*([^;]+);/g)]
      .filter(([, , value]) => !value.includes("var(--"))
      .map(
        ([, property, value]) =>
          `${selectors.join(", ")} { ${property}: ${value.trim()} }`,
      ),
  );
}

describe("globals.css text colours", () => {
  test("come from tokens, so the light theme follows without a class list", () => {
    expect(literalTextColours(".a { color: #06121a; }")).toEqual([
      ".a { color: #06121a }",
    ]);
    expect(literalTextColours(GLOBALS)).toEqual([]);
  });
});

/** globals.css and the workbench components' stylesheets, by path. */
const WORKBENCH_STYLESHEETS = await Promise.all(
  [
    "src/app/globals.css",
    ...[
      ...new Bun.Glob("src/components/workbench/**/*.css").scanSync("."),
    ].sort(),
  ].map(async (path) => [path, await Bun.file(path).text()] as const),
);

/** A colour written out instead of taken from a token. */
const LITERAL_COLOUR =
  /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(|\b(?:white|black)\b/i;

/** `path: selector { property: value }` of every declaration whose property
 * matches and whose value writes a colour out. */
function literalColours(
  property: RegExp,
  stylesheets: readonly (readonly [string, string])[] = WORKBENCH_STYLESHEETS,
): string[] {
  return stylesheets.flatMap(([path, css]) =>
    rules(css).flatMap(([selectors, body]) =>
      [...body.matchAll(/(?:^|[;\s])([\w-]+):\s*([^;]+);/g)]
        .filter(
          ([, name, value]) =>
            property.test(name) && LITERAL_COLOUR.test(value),
        )
        .map(
          ([, name, value]) =>
            `${path}: ${selectors.join(", ")} { ${name}: ${value.replace(/\s+/g, " ").trim()} }`,
        ),
    ),
  );
}

/** Entries of `found` that `allowed` does not list, and entries of `allowed`
 * that are not found (the lists are exact). */
function unlisted(found: string[], allowed: string[]): string[] {
  return [
    ...found.filter((entry) => !allowed.includes(entry)),
    ...allowed
      .filter((entry) => !found.includes(entry))
      .map((entry) => `listed, not found: ${entry}`),
  ];
}

/** The point markers over frames: data, white and black in both themes. */
const POINT_FILLS = [
  "src/components/workbench/segmentation-workflow.css: .segmentation-point { border: 2px solid #020617 }",
  "src/components/workbench/segmentation-workflow.css: .segmentation-point { background: #ffffff }",
  'src/components/workbench/segmentation-workflow.css: .segmentation-point[data-label="exclude"] { border-color: #ffffff }',
  'src/components/workbench/segmentation-workflow.css: .segmentation-point[data-label="exclude"] { background: #020617 }',
];

describe("workbench stylesheet colours", () => {
  test("the exact checks fail an entry nobody listed and one that is not found", () => {
    expect(
      unlisted(
        literalColours(/^background/, [
          ["sample.css", ".a { background: #55c8f4; }"],
        ]),
        ["sample.css: .b { background: #ffffff }"],
      ),
    ).toEqual([
      "sample.css: .a { background: #55c8f4 }",
      "listed, not found: sample.css: .b { background: #ffffff }",
    ]);
  });

  test("backgrounds, borders and outlines come from tokens", () => {
    // The one exception: the point markers drawn over frames.
    expect(
      unlisted(literalColours(/^(?:background|border|outline)/), POINT_FILLS),
    ).toEqual([]);
  });

  test("the components' text colours come from tokens too", () => {
    // globals.css has its own test above. The one exception: the point
    // markers drawn over frames.
    const components = WORKBENCH_STYLESHEETS.filter(
      ([path]) => path !== "src/app/globals.css",
    );
    expect(
      unlisted(
        literalColours(/^(?:color|accent-color|fill|stroke)$/, components),
        [
          "src/components/workbench/segmentation-workflow.css: .segmentation-point { color: #020617 }",
          'src/components/workbench/segmentation-workflow.css: .segmentation-point[data-label="exclude"] { color: #ffffff }',
        ],
      ),
    ).toEqual([]);
  });

  test("card outlines: --border-strong when dark, the separation line when light", () => {
    expect(DARK.get("--border-card")).toBe(DARK.get("--border-strong"));
    expect(LIGHT.get("--border-card")).toBe(LIGHT.get("--border-subtle"));
  });

  test("the light theme repaints no card, panel or dialog", () => {
    const repainted = rules(THEME)
      .filter(
        ([, body]) =>
          /(?:^|[;\s])background:\s*var\(--surface-0\);/.test(body) &&
          /(?:^|[;\s])border-color:/.test(body),
      )
      .flatMap(([selectors]) => selectors);
    expect(repainted).toEqual([]);
  });
});

describe("workbench text size", () => {
  test("nothing is set below 12 px", () => {
    // 8–11 px times, states and notes are hard to read; rem is 16 px.
    const small = WORKBENCH_STYLESHEETS.flatMap(([path, css]) =>
      rules(css).flatMap(([selectors, body]) =>
        [...body.matchAll(/(?:^|[;\s])font-size:\s*([^;]+);/g)]
          .filter(([, value]) =>
            [...value.matchAll(/(\d+(?:\.\d+)?)(px|rem)\b/g)].some(
              ([, size, unit]) => Number(size) * (unit === "rem" ? 16 : 1) < 12,
            ),
          )
          .map(
            ([, value]) =>
              `${path}: ${selectors.join(", ")} { font-size: ${value.trim()} }`,
          ),
      ),
    );
    expect(small).toEqual([]);
  });

  test("the NAS/Hugging Face tabs read like the rest of the page heading", () => {
    // No fallback: --workbench-body is defined at :root
    expect(declared(GLOBALS, ".library-source-tabs button", "font-size")).toBe(
      "var(--workbench-body)",
    );
  });
});

describe("page layout", () => {
  const WORKFLOW = WORKBENCH_STYLESHEETS.find(([path]) =>
    path.endsWith("/workbench-workflow.css"),
  )![1];

  test(".workbench-page rules live in one stylesheet", () => {
    const owners = WORKBENCH_STYLESHEETS.filter(([, css]) =>
      rules(css).some(([selectors]) =>
        selectors.some((selector) => selector.includes(".workbench-page")),
      ),
    ).map(([path]) => path);
    expect(owners).toEqual(["src/components/workbench/workbench-workflow.css"]);
  });

  test("no shell-scoped copy out-ranks the 720 px rules (16 px gutters)", () => {
    expect(
      rules(WORKFLOW)
        .flatMap(([selectors]) => selectors)
        .filter((selector) =>
          selector.includes(".workbench-shell .workbench-page"),
        ),
    ).toEqual([]);
    expect(WORKFLOW.replace(/\s+/g, " ")).toContain(
      "@media (max-width: 720px) { .workbench-page { width: calc(100% - 32px); padding: 16px 0 48px; }",
    );
  });
});

/** Selectors under `html[data-theme=…]` whose subject (last compound) is a
 * bare element, in rules that set anything but `color-scheme`. */
function bareThemeSubjects(css: string): string[] {
  return rules(css).flatMap(([selectors, body]) => {
    const properties = [...body.matchAll(/(?:^|[;\s])([\w-]+):/g)].map(
      ([, name]) => name,
    );
    if (properties.every((name) => name === "color-scheme")) return [];
    return selectors.filter((selector) => {
      if (!/html\[data-theme=/.test(selector)) return false;
      const subject = selector
        .replace(/^:where\((.*)\)$/, "$1")
        .split(/\s*[\s>+~]\s*(?![^()]*\))/)
        .at(-1)!;
      // a type, or :is()/:where() of types only, with no class or attribute
      return (
        !/[.[#]/.test(subject.replace(/:not\([^()]*\)/g, "")) &&
        !/^html\[/.test(subject)
      );
    });
  });
}

describe("both themes draw from the same rules", () => {
  test("the bare-element check fails a light-only element default", () => {
    expect(
      bareThemeSubjects(
        'html[data-theme="light"] :where(.workbench-shell) :is(h1, h2) { color: var(--text-primary); } html[data-theme="light"] .workbench-shell, html[data-theme="light"] .x :is(input, select) { color-scheme: light; } html[data-theme="light"] .a { color: red; }',
      ),
    ).toEqual([
      'html[data-theme="light"] :where(.workbench-shell) :is(h1, h2)',
    ]);
  });

  test("no theme rule colours a bare element", () => {
    expect([
      ...bareThemeSubjects(THEME),
      ...bareThemeSubjects(GLOBALS),
    ]).toEqual([]);
  });

  test("an alert's red is a default of both themes: warnings keep their own tone", () => {
    const selectors = [...rules(GLOBALS), ...rules(THEME)]
      .flatMap(([list]) => list)
      .filter((selector) => selector.includes('[role="alert"]'));
    // the one default, without specificity; component alert rules keep theirs
    expect(
      selectors.filter((selector) => selector.startsWith(":where(")),
    ).toEqual([':where([role="alert"])']);
    expect(
      selectors.filter((selector) => selector.includes("data-theme")),
    ).toEqual([]);
    expect(THEME).not.toContain('role="alert"');
    expect(declared(GLOBALS, ':where([role="alert"])', "color")).toBe(
      "var(--danger)",
    );
  });

  test("profile avatars use the accent on its soft fill, in both themes", () => {
    for (const avatar of [".profile-choice__avatar", ".profile-card__avatar"]) {
      expect({ avatar, color: drawn(GLOBALS, avatar, "color") }).toEqual({
        avatar,
        color: "var(--accent)",
      });
      expect({ avatar, fill: drawn(GLOBALS, avatar, "background") }).toEqual({
        avatar,
        fill: "var(--accent-soft)",
      });
    }
    expect(THEME).not.toContain("avatar");
    for (const values of [DARK, LIGHT]) {
      const fill = over(
        values.get("--accent-soft")!,
        values.get("--surface-0")!,
      );
      expect(contrast(values.get("--accent")!, fill)).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });
});

async function sources(): Promise<[string, string][]> {
  // dot: true, or a source under a folder such as app/.well-known hides
  const paths = ["src/**/*.ts", "src/**/*.tsx"].flatMap((pattern) => [
    ...new Bun.Glob(pattern).scanSync({ cwd: ".", dot: true }),
  ]);
  return Promise.all(
    paths
      .filter((path) => !path.includes("__tests__"))
      .map(
        async (path) => [path, await Bun.file(path).text()] as [string, string],
      ),
  );
}

/** Hue (degrees) and HSL saturation of an opaque hex colour. */
function hueSaturation(hex: string): [number, number] {
  const [r, g, b] = channels(hex).map((value) => value / 255);
  const high = Math.max(r, g, b);
  const low = Math.min(r, g, b);
  const delta = high - low;
  if (delta === 0) return [0, 0];
  const lightness = (high + low) / 2;
  const saturation = delta / (1 - Math.abs(2 * lightness - 1));
  const hue =
    high === r
      ? ((g - b) / delta) % 6
      : high === g
        ? (b - r) / delta + 2
        : (r - g) / delta + 4;
  return [(hue * 60 + 360) % 360, saturation];
}

/** Tokens whose colour is an orange: hue 15–35°, saturation 0.6 or more. */
function orangeTokens(values: Map<string, string>): string[] {
  return [...values]
    .filter(([, value]) => /^#[0-9a-f]{6}$/i.test(value))
    .filter(([, value]) => {
      const [hue, saturation] = hueSaturation(value);
      return hue >= 15 && hue <= 35 && saturation >= 0.6;
    })
    .map(([name]) => name)
    .sort();
}

/** A colour with two opacity modifiers (bg-white/5/80): Tailwind drops it. */
const DOUBLE_OPACITY =
  /(?<![\w-])(?:[a-z-]+:)*(?:bg|text|border(?:-[trblxy])?|ring|outline|divide|from|via|to|fill|stroke|shadow|decoration|accent|caret)-(?:white|black|[a-z]+-\d{2,3}|\[[^\]\s]+\])\/\d+(?:\.\d+)?\/\d+(?:\.\d+)?(?![\w/])/g;

describe("Tailwind colour classes", () => {
  test("no colour class carries two opacities", async () => {
    expect(
      "a bg-white/5/80 hover:bg-white/5 border-white/10/60".match(
        DOUBLE_OPACITY,
      ),
    ).toEqual(["bg-white/5/80", "border-white/10/60"]);
    const broken: string[] = [];
    for (const [path, source] of await sources()) {
      for (const [name] of source.matchAll(DOUBLE_OPACITY))
        broken.push(`${path}: ${name}`);
    }
    expect(broken).toEqual([]);
  });

  test("orange is the Flag's (chart series 1 excepted): tokens only, no palette class", async () => {
    const orange: string[] = [];
    for (const [path, source] of await sources()) {
      for (const [name] of source.matchAll(
        /(?<![\w-])(?:[a-z-]+:)*(?:text|bg|border|fill|stroke|ring|outline|decoration|accent|from|via|to|shadow|divide)-orange-\d{2,3}(?:\/\d+)?/g,
      ))
        orange.push(`${path}: ${name}`);
    }
    expect(orange).toEqual([]);
    // sample: an orange accent is caught, the warning amber (41°) is not
    expect(
      orangeTokens(
        new Map([
          ["--accent", "#ea580c"],
          ["--warn", "#e2bc6a"],
          ["--danger", "#ff9a8f"],
        ]),
      ),
    ).toEqual(["--accent"]);
    // The exceptions, explained at the tokens: chart series 1; and the light
    // theme's series 10 (amber-700 #b45309, hue 26°), a data line named by
    // its legend.
    expect(orangeTokens(DARK_ALL)).toEqual(["--chart-series-1", "--flag"]);
    expect(orangeTokens(LIGHT_ALL)).toEqual([
      "--chart-series-1",
      "--chart-series-10",
      "--flag",
    ]);
    expect(GLOBALS).toContain("--color-flag: var(--flag);");
    expect(declared(GLOBALS, ".curation-ledger__flag strong", "color")).toBe(
      "var(--flag)",
    );
  });
});

/** A JSX element as the alert check below sees it. */
type JsxNode = { tag: string; classes: string[]; inlineColour: boolean };
/** A role="alert" element, the elements around it (nearest first) and the
 * component it is drawn in. */
type AlertNode = JsxNode & { at: string; chain: JsxNode[]; owner?: string };

/** Words of the string literals in an attribute value: class names, or both
 * sides of a conditional role. */
function literalWords(value: ts.Node | undefined): string[] {
  const words: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node))
      words.push(...node.text.split(/\s+/));
    ts.forEachChild(node, visit);
  };
  if (value) visit(value);
  return words.filter(Boolean);
}

function jsxAttribute(element: ts.JsxOpeningLikeElement, name: string) {
  return element.attributes.properties.find(
    (property): property is ts.JsxAttribute =>
      ts.isJsxAttribute(property) && property.name.getText() === name,
  )?.initializer;
}

const COMPONENT_NAME = /^[A-Z]/;

/** The alerts of a TSX file and the places it draws other components. */
function jsxAlerts(path: string, source: string) {
  const file = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const alerts: AlertNode[] = [];
  const uses: { name: string; owner?: string; chain: JsxNode[] }[] = [];
  const walk = (node: ts.Node, chain: JsxNode[], owner?: string) => {
    if (
      (ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      COMPONENT_NAME.test(node.name.text)
    ) {
      owner = node.name.text;
      chain = [];
    }
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const tag = opening.tagName.getText();
      if (COMPONENT_NAME.test(tag)) uses.push({ name: tag, owner, chain });
      else {
        const element: JsxNode = {
          tag,
          classes: literalWords(jsxAttribute(opening, "className")),
          inlineColour: /\bcolor\b/.test(
            jsxAttribute(opening, "style")?.getText() ?? "",
          ),
        };
        if (literalWords(jsxAttribute(opening, "role")).includes("alert")) {
          const { line } = file.getLineAndCharacterOfPosition(
            opening.getStart(),
          );
          alerts.push({ ...element, at: `${path}:${line + 1}`, chain, owner });
        }
        chain = [element, ...chain];
      }
    }
    ts.forEachChild(node, (child) => walk(child, chain, owner));
  };
  walk(file, []);
  return { alerts, uses };
}

/** A colour rule of the shape `[.container | :is(.a, .b)][ > ]compound`,
 * the compound being a tag and/or classes, maybe with [role="alert"]. */
type ColourRule = {
  selector: string;
  container?: string;
  child: boolean;
  tag?: string;
  classes: string[];
  colour: string;
  /** b·10 + c of the selector's (a, b, c) specificity */
  weight: number;
  order: number;
};

const RULE_SHAPE =
  /^(?:(?::is\(([^()]*)\)|\.([\w-]+))( > | ))?([a-z]+)?((?:\.[\w-]+)*)(\[role="alert"\])?$/;

function colourRules(css: string): ColourRule[] {
  return rules(css).flatMap(([selectors, body], order) => {
    const colour = /(?:^|[;\s])color:\s*([^;]+);/.exec(body)?.[1].trim();
    if (!colour) return [];
    return selectors.flatMap((selector) => {
      const shape = RULE_SHAPE.exec(selector);
      if (!shape || (!shape[4] && !shape[5])) return [];
      const classes = shape[5].split(".").filter(Boolean);
      const containers =
        shape[1]?.split(",").map((name) => name.trim()) ??
        (shape[2] ? [`.${shape[2]}`] : [undefined]);
      const weight =
        (containers[0] ? 10 : 0) +
        classes.length * 10 +
        (shape[6] ? 10 : 0) +
        (shape[4] ? 1 : 0);
      return containers
        .filter((name) => name === undefined || /^\.[\w-]+$/.test(name))
        .map((name) => ({
          selector,
          container: name?.slice(1),
          child: shape[3] === " > ",
          tag: shape[4],
          classes,
          colour,
          weight,
          order,
        }));
    });
  });
}

/** A colour an alert must not take: a note's muted grey, or a fixed colour
 * that ignores the theme (a pale #aebbd0 would be 1.9:1 on the light theme's
 * white card). */
function quietOrFixed(colour: string): boolean {
  return (
    /^var\(--text-(?:muted|faint)\)$/.test(colour) ||
    !/^(?:var\(|inherit$|currentcolor$)/i.test(colour)
  );
}

function applies(rule: ColourRule, alert: AlertNode): boolean {
  if (rule.tag && rule.tag !== alert.tag) return false;
  if (!rule.classes.every((name) => alert.classes.includes(name))) return false;
  if (!rule.container) return true;
  return (rule.child ? alert.chain.slice(0, 1) : alert.chain).some((node) =>
    node.classes.includes(rule.container!),
  );
}

describe("alerts", () => {
  test("an alert never takes the muted grey or a fixed colour of the notes around it", async () => {
    // The light theme's alert red has no specificity (warnings keep their
    // own tone), so a card or list that mutes its paragraphs, or a muted
    // class on the alert itself, needs an alert rule of its own.
    const alerts: AlertNode[] = [];
    const uses: ReturnType<typeof jsxAlerts>["uses"] = [];
    for (const [path, source] of await sources()) {
      if (!path.endsWith(".tsx")) continue;
      const found = jsxAlerts(path, source);
      alerts.push(...found.alerts);
      uses.push(...found.uses);
    }
    expect(alerts.length).toBeGreaterThan(40);
    // A component's alert also sits wherever the component is drawn.
    let drawnIn = [...alerts];
    for (let depth = 0; depth < 3; depth++) {
      drawnIn = drawnIn.flatMap((alert) =>
        uses
          .filter((use) => use.name === alert.owner)
          .map((use) => ({
            ...alert,
            chain: [...alert.chain, ...use.chain],
            owner: use.owner,
          })),
      );
      alerts.push(...drawnIn);
    }
    const css = colourRules(WORKBENCH_CSS);
    const muted = new Set<string>();
    for (const alert of alerts) {
      if (alert.inlineColour) continue;
      const drawn = css
        .filter((rule) => applies(rule, alert))
        .sort((a, b) => a.weight - b.weight || a.order - b.order)
        .at(-1);
      if (drawn && quietOrFixed(drawn.colour))
        muted.add(`${alert.at}: ${drawn.selector} { color: ${drawn.colour} }`);
    }
    expect([...muted]).toEqual([]);
  });
});
