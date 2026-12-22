import { describe, expect, test } from "bun:test";

// The style rules of the app: values come from the tokens, and a look that a
// recipe draws is not restated elsewhere. Each check runs on every stylesheet
// and TSX file of the app and on a sample that must fail. The exceptions are
// the exact lists in this file.

const STYLESHEETS = [
  "src/app/globals.css",
  "src/app/theme.css",
  "src/app/[org]/[dataset]/[episode]/episode-viewer.css",
  "src/components/annotations-skin.css",
  "src/components/workbench/workbench-workflow.css",
  "src/components/workbench/segmentation-workflow.css",
  "src/components/workbench/curation/curation.css",
];

async function read(paths: string[]): Promise<[string, string][]> {
  return Promise.all(
    paths.map(
      async (path) => [path, await Bun.file(path).text()] as [string, string],
    ),
  );
}

const CSS = await read(STYLESHEETS);
/** Paths under src, dot folders (app/.well-known) included. */
const scan = (pattern: string) => [
  ...new Bun.Glob(pattern).scanSync({ cwd: ".", dot: true }),
];
const TSX = await read(
  scan("src/**/*.tsx")
    .filter((path) => !path.includes("__tests__"))
    .sort(),
);
/** The app's TS and TSX sources, tests left out. */
const SOURCES = await read(
  ["src/**/*.ts", "src/**/*.tsx"]
    .flatMap(scan)
    .filter((path) => !path.includes("__tests__"))
    .sort(),
);

type Block = { at: string[]; selectors: string[]; body: string };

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
  return selectors
    .map((selector) =>
      selector
        .replace(/\s+/g, " ")
        .replace(/\(\s+/g, "(")
        .replace(/\s+\)/g, ")")
        .trim(),
    )
    .filter(Boolean);
}

/** Style rules with the at-rules around them, comments removed. */
function blocks(css: string): Block[] {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Block[] = [];
  const at: string[] = [];
  let prelude = "";
  for (let index = 0; index < plain.length; index++) {
    const char = plain[index];
    if (char === "{") {
      const head = prelude.trim();
      prelude = "";
      if (head.startsWith("@")) {
        at.push(head.replace(/\s+/g, " "));
        continue;
      }
      const end = plain.indexOf("}", index);
      out.push({
        at: [...at],
        selectors: selectorList(head),
        body: plain.slice(index + 1, end),
      });
      index = end;
    } else if (char === "}") {
      at.pop();
      prelude = "";
    } else if (char === ";" && !prelude.includes("(")) {
      prelude = "";
    } else prelude += char;
  }
  return out;
}

function declarations(body: string): [string, string][] {
  return [...body.matchAll(/(?:^|[;{\s])([\w-]+)\s*:\s*([^;]+)/g)].map(
    ([, name, value]) => [name, value.replace(/\s+/g, " ").trim()],
  );
}

type Finding = string;
type CssCheck = (path: string, block: Block) => Finding[];

function runCss(check: CssCheck, files: [string, string][] = CSS) {
  return files.flatMap(([path, css]) =>
    blocks(css).flatMap((block) => check(path, block)),
  );
}

const where = (path: string, block: Block) =>
  `${path}: ${block.selectors.join(", ")}`;

const LITERAL_COLOUR =
  /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab)\(|\b(?:white|black)\b/i;

const RADII = new Set([
  "var(--radius)",
  "var(--radius-sheet)",
  "var(--radius-pane)",
  "var(--radius-mark)",
  "50%",
  "0",
  "inherit",
]);

const radius: CssCheck = (path, block) =>
  declarations(block.body)
    .filter(([name]) => /^border(?:-[a-z]+)*-radius$/.test(name))
    .filter(([, value]) => !value.split(" ").every((part) => RADII.has(part)))
    .map(([name, value]) => `${where(path, block)} { ${name}: ${value} }`);

/** Each top-level layer of a value, parenthesised parts left out. */
function bareLayers(value: string): string[] {
  const layers = [""];
  let depth = 0;
  for (const char of value) {
    if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (depth === 0 && char === ",") layers.push("");
    else if (depth === 0) layers[layers.length - 1] += char;
  }
  return layers;
}

/** A layer with a blur: a glow or drop shadow other than --shadow-float. */
const blurred = (layer: string) => {
  const lengths = layer
    .trim()
    .split(/\s+/)
    .filter((part) => /^-?(?:\d+\.?\d*|\.\d+)(?:px|r?em)?$/.test(part));
  return lengths.length >= 3 && parseFloat(lengths[2]) !== 0;
};

const shadowColour: CssCheck = (path, block) =>
  declarations(block.body)
    .filter(([name]) => name === "box-shadow")
    .filter(
      ([, value]) =>
        LITERAL_COLOUR.test(value) || bareLayers(value).some(blurred),
    )
    .map(([, value]) => `${where(path, block)} { box-shadow: ${value} }`);

/** The four frosted leaves. */
const GLASS = [
  ".workbench-rail::before",
  ".workbench-page__frost",
  ".episode-workspace-tabs::before",
  ".episode-sidebar__pane::before",
];

const strayGlass: CssCheck = (path, block) =>
  declarations(block.body)
    .filter(([name]) => /^(?:-webkit-)?backdrop-filter$/.test(name))
    .filter(([, value]) => value !== "none")
    .filter(
      () =>
        !block.selectors.every((selector) =>
          GLASS.some((leaf) => selector.includes(leaf)),
        ),
    )
    .map(([name, value]) => `${where(path, block)} { ${name}: ${value} }`);

const stripes: CssCheck = (path, block) =>
  declarations(block.body)
    .filter(
      ([name, value]) =>
        (/^border-(?:left|right|inline-start|inline-end)(?:-width)?$/.test(
          name,
        ) &&
          /(?:^|\s)(?:[2-9]|\d{2,})(?:\.\d+)?px/.test(value)) ||
        (name === "box-shadow" &&
          /inset\s+-?(?:[2-9]|\d{2,})px\s+0\s+0/.test(value)),
    )
    .map(([name, value]) => `${where(path, block)} { ${name}: ${value} }`);

const COARSE = /pointer:\s*coarse/;

const forcedHeight: CssCheck = (path, block) =>
  block.at.some((rule) => COARSE.test(rule))
    ? []
    : declarations(block.body)
        .filter(
          ([name, value]) =>
            /^(?:min-|max-)?height$/.test(name) && /\b44px\b/.test(value),
        )
        .map(([name, value]) => `${where(path, block)} { ${name}: ${value} }`);

const SIZES = new Set([12, 14, 16, 20, 52]);

const fontSize: CssCheck = (path, block) =>
  declarations(block.body)
    .filter(([name]) => name === "font-size" || name === "font")
    .filter(([name, value]) => {
      if (name === "font" && value === "inherit") return false;
      if (name === "font-size" && value === "inherit") return false;
      if (/^var\(--workbench-[\w-]+(?:,\s*\d+px)?\)$/.test(value)) {
        const fallback = /,\s*(\d+)px/.exec(value)?.[1];
        return fallback !== undefined && !SIZES.has(Number(fallback));
      }
      const sizes = [...value.matchAll(/(\d+(?:\.\d+)?)(px|rem|em)\b/g)];
      if (name === "font-size" && sizes.length !== 1) return true;
      return sizes.some(
        ([, size, unit]) => !SIZES.has(Number(size) * (unit === "px" ? 1 : 16)),
      );
    })
    .map(([name, value]) => `${where(path, block)} { ${name}: ${value} }`);

/** The two families of the app are tokens; nothing names a family itself. */
const FAMILY = /^(?:inherit|var\(--font-(?:sans|mono)\)(?:,\s*monospace)?)$/;

const families: CssCheck = (path, block) =>
  declarations(block.body)
    .filter(([name, value]) => name === "font-family" && !FAMILY.test(value))
    .map(([name, value]) => `${where(path, block)} { ${name}: ${value} }`);

const disabledOpacity: CssCheck = (path, block) =>
  block.selectors.some((selector) => selector.includes(":disabled")) &&
  declarations(block.body).some(([name]) => name === "opacity")
    ? [`${where(path, block)} { opacity }`]
    : [];

const motionAndLayers: CssCheck = (path, block) =>
  declarations(block.body)
    .filter(
      ([name, value]) =>
        (/^transition(?:-duration|-delay)?$/.test(name) &&
          /(?:^|[\s,])(?!0m?s\b)\d+(?:\.\d+)?m?s\b/.test(value)) ||
        (name === "z-index" && /^\d+$/.test(value) && Number(value) > 9),
    )
    .map(([name, value]) => `${where(path, block)} { ${name}: ${value} }`);

/** The recipes section of globals.css, up to the next `/* ── ` header. */
const RECIPE_SECTION = /\/\* ── Recipes[\s\S]*?(?=\/\* ── )/;

/** `/* recipe: <group> *\/` rules: group → member selectors. */
function recipes(css: string): Map<string, Set<string>> {
  const groups = new Map<string, Set<string>>();
  for (const [, group, prelude] of css.matchAll(
    /\/\*\s*recipe:\s*([\w-]+)[^*]*\*\/\s*([^{}]+)\{/g,
  )) {
    const members = groups.get(group) ?? new Set<string>();
    for (const selector of selectorList(prelude)) {
      const inner = /^:where\((.*)\)$/.exec(selector)?.[1];
      for (const member of inner ? selectorList(inner) : [selector])
        members.add(member);
    }
    groups.set(group, members);
  }
  return groups;
}

const LOOK =
  /^(?:background(?:-[a-z]+)?|border(?:-[a-z]+)*|color|font(?:-[a-z]+)?|height|min-height|box-shadow)$/;

/** One selector per alternative of its :where()/:is() lists
 * (`:where(.a, .b):hover` → `.a:hover`, `.b:hover`). */
function expand(selector: string): string[] {
  const at = selector.search(/:(?:where|is)\(/);
  if (at < 0) return [selector];
  const open = selector.indexOf("(", at);
  let close = open;
  for (let depth = 0; close < selector.length; close++) {
    if (selector[close] === "(") depth++;
    else if (selector[close] === ")" && --depth === 0) break;
  }
  return selectorList(selector.slice(open + 1, close)).flatMap((inner) =>
    expand(selector.slice(0, at) + inner + selector.slice(close + 1)),
  );
}

/** Compounds and the combinators between them: `.a > .b c` →
 * [".a", ">", ".b", " ", "c"]. */
function compounds(selector: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (let at = 0; at < selector.length; at++) {
    const char = selector[at];
    if ("([".includes(char)) depth++;
    else if (")]".includes(char)) depth--;
    if (depth === 0 && /[\s>+~]/.test(char)) {
      let run = char;
      while (/[\s>+~]/.test(selector[at + 1] ?? "")) run += selector[++at];
      if (current) parts.push(current, run.trim() || " ");
      current = "";
    } else current += char;
  }
  return current ? [...parts, current] : parts;
}

/** A compound's simple selectors: type, .class, #id, [attr], :state(…), ::part. */
function simples(compound: string): string[] {
  const out: string[] = [];
  for (let at = 0; at < compound.length; ) {
    let end = at + 1;
    if (compound[at] === "[") end = compound.indexOf("]", at) + 1;
    else {
      if (compound.startsWith("::", at)) end = at + 2;
      while (end < compound.length && !".#[:(".includes(compound[end])) end++;
      if (compound[end] === "(")
        for (let depth = 0; end < compound.length; end++) {
          if (compound[end] === "(") depth++;
          else if (compound[end] === ")" && --depth === 0) {
            end++;
            break;
          }
        }
    }
    out.push(compound.slice(at, end));
    at = end;
  }
  return out;
}

/** Whether compound `wide` holds every simple selector of `narrow`. */
const holds = (wide: string, narrow: string) =>
  simples(narrow).every((part) => simples(wide).includes(part));

/** Whether `parts` (compounds and combinators, read from the right) can only
 * match elements that `own` matches: each compound of `own` is held by one of
 * `parts`, a child or sibling step by the same step, a descendant step by any
 * run of child and descendant steps. */
function narrower(parts: string[], own: string[]): boolean {
  if (!holds(parts.at(-1)!, own.at(-1)!)) return false;
  if (own.length === 1) return true;
  const step = own.at(-2)!;
  for (let at = parts.length - 2; at > 0; at -= 2) {
    const ok = step === " " ? /^[ >]$/.test(parts[at]) : parts[at] === step;
    if (!ok) return false;
    if (narrower(parts.slice(0, at), own.slice(0, -2))) return true;
    if (step !== " ") return false;
  }
  return false;
}

/** Whether `selector` styles the recipe member `member`'s own box: some
 * alternative of its :where()/:is() lists matches only members (more
 * classes, attributes or states such as :hover, :focus-visible, :disabled
 * or [aria-pressed] still style it). A pseudo-element (::before,
 * ::placeholder) is another box. */
function styles(selector: string, member: string): boolean {
  return expand(selector).some((alternative) => {
    const parts = compounds(alternative);
    return (
      !simples(parts.at(-1)!).some((part) => part.startsWith("::")) &&
      narrower(parts, compounds(member))
    );
  });
}

function membership(groups: Map<string, Set<string>>): CssCheck {
  const members = [...groups].flatMap(([group, set]) =>
    [...set].map((member) => [group, member] as const),
  );
  return (path, block) =>
    members.flatMap(([group, member]) =>
      block.selectors.some((selector) => styles(selector, member))
        ? declarations(block.body)
            .filter(
              ([name, value]) =>
                (LOOK.test(name) &&
                  !(
                    /^border(?:-[a-z]+)?-width$/.test(name) && value === "0"
                  )) ||
                (/^padding/.test(name) &&
                  !value
                    .split(" ")
                    .every(
                      (part) => part === "0" || part.startsWith("var(--"),
                    )),
            )
            .map(
              ([name, value]) =>
                `${where(path, block)} restates ${group} (${member}) { ${name}: ${value} }`,
            )
        : [],
    );
}

const GLOBALS = "src/app/globals.css";
const RECIPES = RECIPE_SECTION.exec(await Bun.file(GLOBALS).text())?.[0] ?? "";
const GROUPS = recipes(RECIPES);

/** The stylesheets with the recipes section itself left out. */
const OUTSIDE_RECIPES: [string, string][] = CSS.map(([path, css]) => [
  path,
  path === GLOBALS ? css.replace(RECIPE_SECTION, "") : css,
]);

/** Rules outside the recipes section that draw a state or a variant of a
 * member, each with the reason and the looks it restates. Each draws
 * something its recipe does not. The list is exact: a listed look that is not
 * restated fails, and so does a look that a listed rule adds. */
const VARIANTS: Record<string, [string, string[]]> = {
  "src/app/globals.css: .profile-card:hover:not(.profile-card--current)": [
    "a user sheet is a choice: hover fill",
    ["background: var(--surface-1)"],
  ],
  "src/app/globals.css: .dataset-trash-panel > summary:hover": [
    "the trash summary sits in the toolbar: hover fill",
    ["background: var(--nav-hover)"],
  ],
  "src/app/globals.css: .dataset-trash-panel summary": [
    "the trash summary's count ends on the toolbar's edge: 6px end padding, hung outside",
    ["padding: 0 6px 0 var(--space-1)"],
  ],
  "src/components/annotations-skin.css: .annotations-skin :is(.annotation-workbench, .quick-popup) :is(.workbench-button, .icon-button)":
    [
      "44 px on touch screens in the annotation panel",
      ["min-height: var(--control-h-touch)"],
    ],
  'src/components/workbench/workbench-workflow.css: :where(.workbench-shell, .profile-dialog, .job-notices) :is(input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, .workbench-button, .icon-button, .profile-trigger)':
    [
      "32 px controls, 44 px on touch screens",
      ["min-height: var(--control-h)", "min-height: var(--control-h-touch)"],
    ],
  "src/components/workbench/workbench-workflow.css: .workbench-shell :is(.workbench-live-message, .source-badge, .dataset-list__head, .dataset-row__detail dd, .dataset-row__actions p, .curation-mode-grid small, .curation-trim-toggle small, .delivery-card > p, .delivery-field > span, .job-row__state, .segmentation-note)":
    [
      "secondary size and line height of row texts, two of them badges",
      ["font-size: var(--workbench-secondary)"],
    ],
  "src/components/workbench/workbench-workflow.css: .job-notice[data-tone], .job-notices__more":
    [
      "a job notice and the line counting the ones not shown are floating toasts: sheet fill and float shadow",
      [
        "border-color: var(--border-card)",
        "background: var(--surface-0)",
        "color: var(--text-primary)",
        "box-shadow: var(--shadow-float)",
      ],
    ],
  'src/components/workbench/segmentation-workflow.css: .segmentation-output-card .workbench-input[aria-invalid="true"]':
    ["an invalid name field warns", ["border-color: var(--warn)"]],
  "src/components/workbench/segmentation-workflow.css: .segmentation-approve-row > .workbench-button[data-approved]:disabled":
    [
      "approved is said as a state, not a dimmed button",
      [
        "color: var(--ok)",
        "border-color: transparent",
        "background: var(--ok-soft)",
      ],
    ],
  "src/components/workbench/segmentation-workflow.css: .workbench-button.segmentation-object-chip":
    [
      "an object chip is a two-line button (height: the shared 32px control rule outweighs a min-height)",
      ["height: 48px", "padding: 4px 12px"],
    ],
  "src/components/workbench/segmentation-workflow.css: .segmentation-timeline__controls > .segmentation-timeline__step":
    ["the frame steps are tight buttons: 10px sides", ["padding: 0 10px"]],
  "src/components/workbench/segmentation-workflow.css: .segmentation-canvas-tools > button.segmentation-canvas-tools__fit":
    ["맞춤 is a tight button: 10px sides", ["padding: 0 10px"]],
  "src/components/workbench/segmentation-workflow.css: .segmentation-editor :is(input, select, textarea).workbench-input:disabled":
    [
      "disabled editor fields (the field recipe's disabled list has no .workbench-input)",
      ["color: var(--text-disabled)", "border-color: var(--border-disabled)"],
    ],
};

/** `path: selectors` of the rules a membership check reports. */
const ruleOf = (finding: string) => finding.replace(/ restates [\s\S]*$/, "");
/** The restated declaration of a membership finding (`name: value`). */
const lookOf = (finding: string) => finding.replace(/^[\s\S]*\{ | \}$/g, "");

/** Membership findings that `variants` does not list, and listed looks that
 * are not found (exact both ways, look by look). */
function unlistedVariants(
  found: string[],
  variants: Record<string, [string, string[]]>,
): string[] {
  const listed = (rule: string, look: string) =>
    rule in variants && variants[rule][1].includes(look);
  return [
    ...found.filter((finding) => !listed(ruleOf(finding), lookOf(finding))),
    ...Object.entries(variants).flatMap(([rule, [, looks]]) =>
      looks
        .filter(
          (look) =>
            !found.some(
              (finding) => ruleOf(finding) === rule && lookOf(finding) === look,
            ),
        )
        .map((look) => `listed, not found: ${rule} { ${look} }`),
    ),
  ];
}

/** Utilities that TSX files must not use: a token or a recipe draws these. */
const TSX_UTILITIES: [string, RegExp][] = [
  [
    "backdrop-blur",
    /(?<![\w-])(?:[\w-]+:)*backdrop-blur(?:-[\w[\]]+)?(?![\w-])/g,
  ],
  ["text below 12px", /(?<![\w-])(?:[\w-]+:)*text-\[(?:9|10|11)px\]/g],
  [
    "disabled opacity",
    /(?<![\w-])(?:[\w-]+:)*(?:[\w-]+-)?disabled:opacity-(?:\d+|\[[^\]]+\])/g,
  ],
  [
    "translucent sheet",
    /(?<![\w-])(?:[\w-]+:)*bg-\[var\(--surface-[\w-]+\)\]\/\d+/g,
  ],
  ["Tailwind shadow", /(?<![\w-])(?:[\w-]+:)*shadow-(?:lg|xl)(?![\w-])/g],
  ["bare rounded", /(?<![\w-])(?:[\w-]+:)*rounded(?=["'`\s}])/g],
  [
    "own font family",
    /(?<![\w-])font-\[[^\]]+\]|fontFamily:\s*["'`](?!var\(--font-(?:sans|mono)\))[^"'`]*/g,
  ],
];

function tsxFindings(files: [string, string][]): string[] {
  return files.flatMap(([path, source]) => [
    ...TSX_UTILITIES.flatMap(([label, pattern]) =>
      [...source.matchAll(pattern)].map(
        ([match]) => `${path}: ${label} (${match})`,
      ),
    ),
    ...[...source.matchAll(/(?<![\w-])(?:[\w-]+:)*shadow-\[([^\]]+)\]/g)]
      .filter(([, value]) => {
        const css = value.replaceAll("_", " ");
        return LITERAL_COLOUR.test(css) || bareLayers(css).some(blurred);
      })
      .map(([match]) => `${path}: shadow colour (${match})`),
  ]);
}

const CHECKS: [string, CssCheck, string][] = [
  ["radius", radius, ".a { border-radius: 7px; }"],
  [
    "shadow colour",
    shadowColour,
    ".a { box-shadow: 0 12px 28px rgb(0 0 0 / 28%); }",
  ],
  [
    "shadow glow",
    shadowColour,
    ".a { box-shadow: 0 0 12px color-mix(in oklab, var(--accent) 40%, transparent); }",
  ],
  ["stray glass", strayGlass, ".hint { backdrop-filter: blur(8px); }"],
  ["stripe", stripes, ".a { border-left: 3px solid var(--warn); }"],
  ["inset stripe", stripes, ".a { box-shadow: inset 3px 0 0 var(--accent); }"],
  ["forced 44px", forcedHeight, ".a { min-height: 44px; }"],
  ["off-scale size", fontSize, ".a { font-size: 13px; }"],
  ["tiny size", fontSize, ".a { font-size: 0.6rem; }"],
  ["own font family", families, ".a { font-family: Georgia, serif; }"],
  ["disabled opacity", disabledOpacity, ".a:disabled { opacity: 0.45; }"],
  ["literal duration", motionAndLayers, ".a { transition: color 140ms ease; }"],
  ["literal z-index", motionAndLayers, ".a { z-index: 40; }"],
];

describe("style rules", () => {
  test("the checks read every stylesheet in src", () => {
    expect(scan("src/**/*.css").sort()).toEqual([...STYLESHEETS].sort());
  });

  test("each frosted leaf of the glass list is frosted", () => {
    // The list is exact: a leaf without a filter fails
    const frosted = (leaf: string, files: [string, string][]) =>
      runCss(
        (path, block) =>
          block.selectors.includes(leaf) &&
          declarations(block.body).some(
            ([name, value]) =>
              /^(?:-webkit-)?backdrop-filter$/.test(name) && value !== "none",
          )
            ? [leaf]
            : [],
        files,
      ).length > 0;
    expect(
      frosted(".hint::before", [["sample.css", ".hint { color: red; }"]]),
    ).toBe(false);
    expect(GLASS.filter((leaf) => !frosted(leaf, CSS))).toEqual([]);
  });

  for (const [label, check, sample] of CHECKS) {
    test(`${label}: the check fails a sample`, () => {
      expect(runCss(check, [["sample.css", sample]]).length).toBe(1);
    });
  }

  test("the checks pass what the recipes allow", () => {
    const fine =
      '@media (pointer: coarse) { .a { min-height: 44px; } } .n { font-size: 52px; } .b { border-radius: var(--radius) var(--radius) 0 0; box-shadow: var(--shadow-float); font-size: var(--workbench-secondary, 12px); z-index: var(--z-band); transition: opacity var(--motion-fast) var(--motion-ease), visibility 0s linear var(--motion-fast); border-left: 1px solid var(--border-subtle); } .c { box-shadow: 0 0 0 3px var(--accent-soft), inset 0 0 0 1px var(--accent), 0 -16px 0 var(--surface-0); } html[data-glass="off"] .workbench-rail::before { backdrop-filter: none; } .workbench-rail::before { backdrop-filter: var(--glass-filter); }';
    expect(
      CHECKS.flatMap(([, check]) => runCss(check, [["sample.css", fine]])),
    ).toEqual([]);
  });

  test("the stylesheets carry no value outside the scales and tokens", () => {
    expect(CHECKS.flatMap(([, check]) => runCss(check))).toEqual([]);
  });

  test("recipe membership: the check fails a restated look", () => {
    // States (:hover, :focus-visible, :disabled), :where()/:is(),
    // compound classes and narrower steps restate a member's look too
    const groups = new Map([
      ["sheet", new Set([".merge-card"])],
      ["field", new Set([".library-search input"])],
      ["button", new Set([".trash-list li button"])],
    ]);
    const check = membership(groups);
    expect(
      runCss(check, [
        [
          "sample.css",
          ".merge-card { display: grid; padding: 14px; border-radius: 10px; } .merge-card:hover { color: red; } .workbench-shell .merge-card { gap: 4px; } .x :where(.merge-card):focus-visible { border-color: red; } .merge-card.is-open:disabled { background: red; } :is(.y, .merge-card)[data-x] { font-weight: 700; } .merge-card::before { color: red; } .merge-card-list { color: red; } .library-search input:focus { box-shadow: none; } .library-search > input { color: red; } .other input { color: red; } .trash-list > li .z button { height: 40px; } .app .trash-list li button.primary { min-height: 40px; } .trash-list button { color: red; }",
        ],
      ]),
    ).toEqual([
      "sample.css: .merge-card restates sheet (.merge-card) { padding: 14px }",
      "sample.css: .merge-card restates sheet (.merge-card) { border-radius: 10px }",
      "sample.css: .merge-card:hover restates sheet (.merge-card) { color: red }",
      "sample.css: .x :where(.merge-card):focus-visible restates sheet (.merge-card) { border-color: red }",
      "sample.css: .merge-card.is-open:disabled restates sheet (.merge-card) { background: red }",
      "sample.css: :is(.y, .merge-card)[data-x] restates sheet (.merge-card) { font-weight: 700 }",
      "sample.css: .library-search input:focus restates field (.library-search input) { box-shadow: none }",
      "sample.css: .library-search > input restates field (.library-search input) { color: red }",
      "sample.css: .trash-list > li .z button restates button (.trash-list li button) { height: 40px }",
      "sample.css: .app .trash-list li button.primary restates button (.trash-list li button) { min-height: 40px }",
    ]);
  });

  test("recipe membership: no rule restates a recipe's look", () => {
    // the seven recipe groups are written in globals.css
    expect([...GROUPS.keys()].sort()).toEqual([
      "button",
      "disclosure",
      "field",
      "notice",
      "selected",
      "sheet",
      "status",
    ]);
    // the variant list is exact, look by look (a new look on a listed rule,
    // or a second rule with a listed selector, is not covered by its entry)
    expect(
      unlistedVariants(
        [
          "a.css: .x:hover restates sheet (.x) { color: red }",
          "a.css: .x:hover restates sheet (.x) { padding: 3px }",
        ],
        { "a.css: .x:hover": ["sample", ["color: red", "background: blue"]] },
      ),
    ).toEqual([
      "a.css: .x:hover restates sheet (.x) { padding: 3px }",
      "listed, not found: a.css: .x:hover { background: blue }",
    ]);
    const found = runCss(membership(GROUPS), OUTSIDE_RECIPES);
    expect(unlistedVariants(found, VARIANTS)).toEqual([]);
  });

  test("recipe members name classes the app renders", () => {
    // The list is exact: a member whose class nothing renders fails
    const unrendered = (
      groups: Map<string, Set<string>>,
      sources: [string, string][],
    ) =>
      [...groups].flatMap(([group, set]) =>
        [...set]
          .filter((member) =>
            [...member.matchAll(/\.([\w-]+)/g)].some(
              ([, name]) =>
                !sources.some(([, source]) =>
                  new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(source),
                ),
            ),
          )
          .map((member) => `${group}: ${member}`),
      );
    expect(
      unrendered(new Map([["sheet", new Set([".merge-card", ".gone-card"])]]), [
        ["x.tsx", '<div className="merge-card" />'],
      ]),
    ).toEqual(["sheet: .gone-card"]);
    expect(unrendered(GROUPS, SOURCES)).toEqual([]);
  });

  test("TSX: the check fails utilities that a token or a recipe draws", () => {
    expect(
      tsxFindings([
        [
          "x.tsx",
          'className="backdrop-blur-sm text-[10px] disabled:opacity-40 peer-disabled:opacity-50 bg-[var(--surface-1)]/60 shadow-xl shadow-[0_0_8px_var(--accent)] shadow-[inset_0_0_0_1px_var(--accent)] rounded font-[Georgia]" rounded-md',
        ],
      ]),
    ).toEqual([
      "x.tsx: backdrop-blur (backdrop-blur-sm)",
      "x.tsx: text below 12px (text-[10px])",
      "x.tsx: disabled opacity (disabled:opacity-40)",
      "x.tsx: disabled opacity (peer-disabled:opacity-50)",
      "x.tsx: translucent sheet (bg-[var(--surface-1)]/60)",
      "x.tsx: Tailwind shadow (shadow-xl)",
      "x.tsx: bare rounded (rounded)",
      "x.tsx: own font family (font-[Georgia])",
      "x.tsx: shadow colour (shadow-[0_0_8px_var(--accent)])",
    ]);
  });

  test("TSX files use none of them", () => {
    expect(tsxFindings(TSX)).toEqual([]);
  });

  test("the 900 px breakpoint is the same in CSS and in the rail", async () => {
    const workflow = await Bun.file(
      "src/components/workbench/workbench-workflow.css",
    ).text();
    const rail = await Bun.file(
      "src/components/workbench/workbench-rail.tsx",
    ).text();
    const breakpoint = /matchMedia\("\(max-width: (\d+)px\)"\)/.exec(rail)?.[1];
    expect(breakpoint).toBe("900");
    expect(workflow).toContain(`@media (max-width: ${breakpoint}px)`);
  });

  test("the band's forward move is 40 px by height, not min-height", () => {
    // The shell's 32 px control rule (:is(input:not()…), 0,3,1) out-ranks a
    // min-height on the move, which would then draw 34 px. A sample must fail.
    const wrong = (css: string) =>
      blocks(css)
        .filter(
          (block) =>
            block.at.length === 0 &&
            block.selectors.some((selector) =>
              /\.workbench-band__move$/.test(selector),
            ),
        )
        .flatMap((block) => declarations(block.body))
        .filter(
          ([name, value]) =>
            name === "min-height" ||
            (name === "height" && value !== "var(--next-h)"),
        )
        .map(([name, value]) => `${name}: ${value}`);
    expect(
      wrong(".a .workbench-band__move { min-height: var(--next-h); }"),
    ).toEqual(["min-height: var(--next-h)"]);
    const workflow = CSS.find(([path]) =>
      path.endsWith("/workbench-workflow.css"),
    )![1];
    expect(wrong(workflow)).toEqual([]);
    expect(workflow.replace(/\s+/g, " ")).toContain(
      ".workbench-page__heading .workbench-band__move { position: relative; gap: 8px; height: var(--next-h);",
    );
  });

  test("Lucide icons draw a 1.5 px line at 16 px", () => {
    // The icons are 24-unit drawings: stroke-width 1.5 would draw 1.0 px at
    // 16 px. 2.25 units x 16 / 24 = 1.5 px, and 16 px is the default size
    // in the workbench (a base-layer rule, so a rule or a utility resizes).
    const globals = CSS.find(([path]) => path === GLOBALS)![1];
    const stroke = blocks(globals)
      .filter((block) =>
        block.selectors.includes(':where(svg[stroke-linejoin="round"])'),
      )
      .flatMap((block) => declarations(block.body));
    expect(stroke).toEqual([["stroke-width", "2.25"]]);
    expect((2.25 * 16) / 24).toBe(1.5);
    expect(globals.replace(/\s+/g, " ")).toContain(
      ':where(.workbench-shell, .profile-dialog, .job-notices) :where(svg[viewBox="0 0 24 24"][stroke-linejoin="round"]) { width: 16px; height: 16px;',
    );
  });

  test("no theme rule's subject is a bare element", () => {
    const bare: CssCheck = (path, block) => {
      if (declarations(block.body).every(([name]) => name === "color-scheme"))
        return [];
      return block.selectors
        .filter((selector) => /html\[data-theme=/.test(selector))
        .filter((selector) => {
          const subject = selector
            .replace(/^:where\((.*)\)$/, "$1")
            .split(/\s*[\s>+~]\s*(?![^()]*\))/)
            .at(-1)!;
          return (
            !/[.[#]/.test(subject.replace(/:not\([^()]*\)/g, "")) &&
            !/^html\[/.test(subject)
          );
        })
        .map((selector) => `${path}: ${selector}`);
    };
    expect(
      runCss(bare, [
        [
          "sample.css",
          'html[data-theme="light"] .x :is(p, small) { color: red; }',
        ],
      ]),
    ).toHaveLength(1);
    expect(runCss(bare, CSS)).toEqual([]);
  });
});
