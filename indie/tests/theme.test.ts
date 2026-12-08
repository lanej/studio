import { configuredThemeName, usesThemeBase } from "../components/theme-identity.ts";
import { configSchema } from "../config.ts";
import { enabledStudioPieces } from "../lead/startup-pieces.ts";
import { shellColorAnsi } from "../model-tools/shell-palette.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import {
  backgroundAnsi,
  colorToOklch,
  colorToRgb,
  foregroundAnsi,
  indexedColor,
  parseColor,
  visibleWidth,
  Markdown,
  stripTerminalSequences,
  type TerminalColorMode,
  type MarkdownTheme,
} from "@earendil-works/pi-tui";
import palette from "../resources/colors.json" with { type: "json" };
import sage from "../resources/sage-midnight.json" with { type: "json" };
import sageSymbols from "../resources/sage-statusline.json" with { type: "json" };
import theme from "../resources/theme.json" with { type: "json" };
import { planGraphColor } from "../planning/graph-renderer.ts";
import {
  highlightCode,
  loadThemeFromPath,
  setThemeInstance,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import {
  highlight as highlightWithTheme,
  loadAllHighlightLanguages,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/utils/syntax-highlight.js";

function renderedColor(hex: string, mode: TerminalColorMode, background = false) {
  const color = parseColor(hex);
  const ansi = background ? backgroundAnsi(color, mode) : foregroundAnsi(color, mode);
  if (mode === "truecolor") {
    const rgb = colorToRgb(color);
    assert.equal(ansi, `\x1b[${background ? "48" : "38"};2;${String(rgb.r)};${String(rgb.g)};${String(rgb.b)}m`);
    return rgb;
  }
  // Use the exact xterm index selected by the installed TUI.
  const index = /;5;(\d+)m$/u.exec(ansi)?.[1];
  assert.ok(index !== undefined, ansi);
  return colorToRgb(indexedColor(Number(index)));
}

function luminance({ r, g, b }: ReturnType<typeof colorToRgb>): number {
  function linear(channel: number): number {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

await test("the startup lists the configured Studio companions in brand order", () => {
  const enabled = { enabled: true };
  const cases = [
    { config: {}, pieces: [] },
    { config: { runtime: enabled }, pieces: ["producer"] },
    { config: { integrations: { octo: enabled } }, pieces: ["publisher"] },
    { config: { integrations: { worktrees: enabled } }, pieces: ["stagehand"] },
    { config: { integrations: { neovim: enabled } }, pieces: [] },
    { config: { integrations: { zellij: enabled } }, pieces: [] },
    { config: { integrations: { neovim: enabled, zellij: enabled } }, pieces: ["copydesk"] },
    {
      config: {
        runtime: enabled,
        integrations: { worktrees: enabled, neovim: enabled, zellij: enabled, octo: enabled },
      },
      pieces: ["producer", "publisher", "copydesk", "stagehand"],
    },
  ];
  for (const { config, pieces } of cases) {
    assert.deepEqual(enabledStudioPieces(configSchema.parse(config)), pieces);
  }
});

await test("Studio's high-resolution terminal image matches the canonical Full Spectrum lockup", async () => {
  const wasm = Bun.file(new URL(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm")));
  await initWasm(wasm.arrayBuffer());
  const svg = await Bun.file(new URL("../docs/brand/studio-lockup.svg", import.meta.url)).text();
  const data = await Bun.file(new URL("../resources/studio-startup.png", import.meta.url)).bytes();
  const actual = PhotonImage.new_from_byteslice(data);
  const renderer = new Resvg(svg, { fitTo: { mode: "width", value: actual.get_width() } });
  const rendered = renderer.render();
  const expected = PhotonImage.new_from_byteslice(rendered.asPng());
  try {
    assert(actual.get_width() >= 800, "The startup artwork should support a 400-pixel viewport at 2× density");
    assert.equal(actual.get_height(), expected.get_height());
    assert(
      Buffer.from(actual.get_raw_pixels()).equals(expected.get_raw_pixels()),
      "Regenerate the startup PNG from the canonical SVG",
    );
  } finally {
    expected.free();
    rendered.free();
    renderer.free();
    actual.free();
  }
});

await test("Nord text stays readable on every surface in truecolor and 256-color mode", () => {
  const colors = Object.entries(theme.colors);
  const backgrounds = colors.filter(([token]) => token.endsWith("Bg"));
  const foregrounds = colors.filter(([token]) => !token.endsWith("Bg"));
  const decorativeTokens = new Set(["border", "borderMuted", "mdHr", "mdQuoteBorder"]);
  assert.equal(palette.theme, "nord");
  assert.equal(theme.colors.userMessageBg, "#3B4252");
  assert.equal(theme.colors.selectedBg, "#434C5E");
  for (const mode of ["truecolor", "256color"] as const) {
    const surfaces: string[] = [theme.export.pageBg, theme.colors.userMessageBg, theme.colors.selectedBg].map((hex) =>
      backgroundAnsi(parseColor(hex), mode),
    );
    assert.equal(new Set(surfaces).size, surfaces.length, `Distinct Polar Night surfaces in ${mode}`);
    for (const [surface, hex] of [...backgrounds, ...Object.entries(theme.export)]) {
      const background = renderedColor(hex, mode, true);
      for (const [token, color] of foregrounds) {
        const foreground = renderedColor(color, mode);
        if (!decorativeTokens.has(token)) {
          const { c, h } = colorToOklch({ kind: "rgb", ...foreground });
          // Allow the slight cool cast of Snow Storm. Reserve blue and teal hues for strokes.
          assert.ok(c < 0.035 || h < 165 || h > 280, `${mode} renders ${token} as blue text`);
        }
        const contrast = (luminance(foreground) + 0.05) / (luminance(background) + 0.05);
        assert.ok(
          contrast >= (decorativeTokens.has(token) ? 3 : 4.5),
          `${mode} ${token} on ${surface} has ${contrast.toFixed(2)}:1 contrast`,
        );
      }
    }
    const tokenColors = new Map(colors);
    const lane = planGraphColor({
      fg: (token) => {
        const color = tokenColors.get(token);
        assert.ok(color !== undefined, token);
        return color;
      },
    });
    const lanes = Array.from({ length: 5 }, (_, index) => foregroundAnsi(parseColor(lane(index, "│")), mode));
    assert.equal(new Set(lanes).size, lanes.length, `Distinct graph lanes in ${mode}`);
  }
});

await test("native terminal captures use the installed Studio palette", () => {
  const { roles } = palette;
  const pairs = {
    surface: theme.export.pageBg,
    "surface.raised": theme.colors.userMessageBg,
    "selection.bg": theme.colors.selectedBg,
    text: theme.colors.text,
    "text.muted": theme.colors.muted,
    accent: theme.colors.accent,
    "status.success": theme.colors.success,
    "status.warning": theme.colors.warning,
    "status.error": theme.colors.error,
    focus: theme.colors.thinkingHigh,
    heading: theme.colors.mdHeading,
    link: theme.colors.mdLink,
    "syntax.function": theme.colors.syntaxFunction,
  };
  const captureColors = new Map(Object.entries(roles));
  for (const [role, hex] of Object.entries(pairs)) assert.equal(captureColors.get(role), hex, role);
  assert.equal(palette.components.heading.fg, theme.colors.mdHeading);
  assert.equal(palette.components.code.fg, theme.colors.mdCode);
});

await test("Markdown and code retain their color hierarchy at both terminal depths", () => {
  const { text, accent, mdHeading, mdLink, mdCode, syntaxFunction, syntaxKeyword, syntaxVariable } = theme.colors;
  for (const mode of ["truecolor", "256color"] as const) {
    const fg = (hex: string) => foregroundAnsi(parseColor(hex), mode);
    const markdown = [text, mdHeading, mdLink, mdCode].map(fg);
    const code = [syntaxVariable, syntaxFunction, syntaxKeyword].map(fg);
    assert.equal(new Set(markdown).size, markdown.length, mode);
    assert.equal(new Set(code).size, code.length, mode);
    assert.notEqual(fg(accent), fg(text), mode);
  }
});

await test("the five Socrates state colors remain distinct in truecolor and 256-color terminals", () => {
  const colors = [
    theme.colors.error,
    theme.colors.warning,
    theme.colors.success,
    theme.colors.thinkingHigh,
    theme.colors.muted,
  ];
  for (const mode of ["truecolor", "256color"] as const) {
    const foregrounds = colors.map((hex) => foregroundAnsi(parseColor(hex), mode));
    assert.equal(new Set(foregrounds).size, colors.length, mode);
  }
});

await test("Sage footer and model status stay distinct and readable in both terminal color modes", () => {
  const surfaces = [
    sage.colors.userMessageBg,
    sage.vars.footerBg,
    sage.vars.footerDirectoryBg,
    sage.vars.footerModelBg,
  ];
  for (const mode of ["truecolor", "256color"] as const) {
    const backgrounds = surfaces.map((hex) => backgroundAnsi(parseColor(hex), mode));
    assert.equal(new Set(backgrounds).size, surfaces.length, mode);
    const { text, accent, success, error, warning, syntaxType, syntaxFunction, thinkingHigh } = sage.colors;
    const usageAtoms = [syntaxType, success, thinkingHigh, syntaxFunction, warning];
    assert.equal(new Set(usageAtoms.map((hex) => foregroundAnsi(parseColor(hex), mode))).size, usageAtoms.length, mode);
    const cases = [
      { surface: sage.vars.footerDirectoryBg, foregrounds: [text, accent] },
      { surface: sage.vars.footerBg, foregrounds: [text, accent, syntaxType, success, error, warning] },
      {
        surface: sage.vars.footerModelBg,
        foregrounds: [
          accent,
          ...usageAtoms,
          sage.colors.thinkingMinimal,
          sage.colors.thinkingLow,
          sage.colors.thinkingMedium,
        ],
      },
    ];
    for (const { surface, foregrounds } of cases) {
      const background = renderedColor(surface, mode, true);
      for (const hex of foregrounds) {
        const foreground = renderedColor(hex, mode);
        const contrast = (luminance(foreground) + 0.05) / (luminance(background) + 0.05);
        assert.ok(contrast >= 4.5, `${mode} ${hex} on ${surface} has ${contrast.toFixed(2)}:1 contrast`);
      }
    }
  }
});

await test("Studio status line symbols occupy one terminal cell", () => {
  for (const [name, glyph] of Object.entries(sageSymbols)) assert.equal(visibleWidth(glyph), 1, name);
  const marks = [
    sageSymbols.branch,
    sageSymbols.changedFiles,
    sageSymbols.addedLines,
    sageSymbols.removedLines,
    sageSymbols.untrackedFiles,
    sageSymbols.pullRequest,
  ];
  assert.equal(new Set(marks).size, marks.length);
});

await test("Sage Markdown uses independent reference, code and structure roles", () => {
  const { text, accent, mdHeading, mdLink, mdCode, mdQuote, mdListBullet, userMessageBg, selectedBg } = sage.colors;
  assert.equal(mdHeading, "#ACC8B7");
  assert.equal(mdLink, "#95B5D3");
  assert.equal(mdCode, "#B7CB91");
  assert.equal(mdListBullet, "#E8C88B");
  assert.equal(mdQuote, "#9CAB9F");
  assert.equal(accent, mdHeading);
  assert.equal(sage.vars.mdTableHeader, "#DDA783");
  for (const mode of ["truecolor", "256color"] as const) {
    const fg = (hex: string): string => foregroundAnsi(parseColor(hex), mode);
    const markdown: string[] = [text, mdHeading, mdLink, mdCode, mdListBullet, sage.vars.mdTableHeader].map(fg);
    assert.equal(new Set(markdown).size, markdown.length, mode);
    for (const surface of [sage.export.pageBg, userMessageBg, selectedBg]) {
      const background = renderedColor(surface, mode, true);
      for (const hex of [text, mdHeading, mdLink, mdCode, mdQuote, mdListBullet, sage.vars.mdTableHeader]) {
        const foreground = renderedColor(hex, mode);
        const contrast = (luminance(foreground) + 0.05) / (luminance(background) + 0.05);
        assert.ok(contrast >= 4.5, `${mode} ${hex} on ${surface} has ${contrast.toFixed(2)}:1 contrast`);
      }
    }
  }
});

await test("table headers opt into copper while themes without the extension retain body ink", () => {
  for (const mode of ["truecolor", "256color"] as const) {
    const native = loadThemeFromPath(fileURLToPath(new URL("../resources/sage-midnight.json", import.meta.url)), mode);
    const fallback = loadThemeFromPath(fileURLToPath(new URL("../resources/theme.json", import.meta.url)), mode);
    assert.equal(native.getFgAnsi("mdTableHeader"), foregroundAnsi(parseColor(sage.vars.mdTableHeader), mode));
    assert.equal(fallback.getFgAnsi("mdTableHeader"), fallback.getFgAnsi("text"));
    assert.notEqual(native.getFgAnsi("mdTableHeader"), native.getFgAnsi("mdHeading"));
  }
});

await test("Sage separates native return, throw and raise keywords from ordinary code structure", () => {
  const fixtures = [
    {
      language: "lua",
      source: 'local function retry(attempt)\n  if attempt > 3 then return nil end\n  return "return throw raise"\nend',
      exits: ["return", "return"],
      structure: ["local", "function", "if", "then", "end"],
    },
    {
      language: "typescript",
      source: [
        "function retry(attempt: number) {",
        "  while (attempt > 0) { if (ready) break; else continue; }",
        '  try { throw new Error("return throw raise"); }',
        "  catch (error) { return error; } finally { cleanup(); }",
        "  const raise = { return: returnValue, throw: throwing }; raise.return;",
        "  // return throw raise",
        "}",
      ].join("\n"),
      exits: ["throw", "return"],
      structure: ["function", "while", "if", "break", "else", "continue", "try", "catch", "finally", "const"],
    },
    {
      language: "python",
      source: [
        "def retry(attempt):",
        "    while attempt:",
        "        if ready: break",
        "        else: continue",
        '    try: raise ValueError("return throw raise")',
        "    except ValueError: return None",
        "    finally: cleanup()",
        "    # return throw raise",
      ].join("\n"),
      exits: ["raise", "return"],
      structure: ["def", "while", "if", "break", "else", "continue", "try", "except", "finally"],
    },
  ];
  for (const mode of ["truecolor", "256color"] as const) {
    const native = loadThemeFromPath(fileURLToPath(new URL("../resources/sage-midnight.json", import.meta.url)), mode);
    const fallback = loadThemeFromPath(fileURLToPath(new URL("../resources/theme.json", import.meta.url)), mode);
    assert.equal(native.getFgAnsi("syntaxKeyword"), foregroundAnsi(parseColor("#ACC8B7"), mode));
    assert.equal(native.getFgAnsi("syntaxExit"), foregroundAnsi(parseColor("#DDA783"), mode));
    assert.equal(native.getFgAnsi("syntaxOperator"), native.getFgAnsi("text"));
    assert.equal(native.getFgAnsi("syntaxPunctuation"), native.getFgAnsi("text"));
    assert.equal(fallback.getFgAnsi("syntaxExit"), fallback.getFgAnsi("syntaxKeyword"));
    setThemeInstance(native);
    try {
      for (const { language, source, exits, structure } of fixtures) {
        const rendered = highlightCode(source, language).join("\n");
        assert.equal(stripTerminalSequences(rendered), source, language);
        const actualExits = rendered
          .split(native.getFgAnsi("syntaxExit"))
          .slice(1)
          .map((span) => span.split("\x1b", 1)[0]);
        assert.deepEqual(actualExits, exits, `${mode} ${language}`);
        for (const keyword of structure) assert.ok(rendered.includes(native.fg("syntaxKeyword", keyword)), keyword);
        assert.ok(!rendered.includes("\x1b[1m"));
        assert.ok(!rendered.includes("\x1b[3m"));
      }
    } finally {
      setThemeInstance(fallback);
    }
  }
});

await test("Sage assigns colors to native semantic roles without broad metadata emphasis", () => {
  const fixtures = [
    {
      language: "py",
      source:
        "@dataclass(frozen=True)\nclass Policy:\n    delay: int = 3\n    ready = False\n    empty = None\n    # True False None @dataclass\n    def describe(value): return value\n    print(ready)\n",
      expected: [
        ["syntaxSpecial", "@dataclass("],
        ["syntaxType", "Policy"],
        ["syntaxType", "int"],
        // The native built_in scope also includes callable built-ins.
        ["syntaxType", "print"],
        ["syntaxNumber", "3"],
        ["syntaxBooleanTrue", "True"],
        ["syntaxBooleanFalse", "False"],
        ["syntaxNull", "None"],
        ["syntaxComment", "# True False None @dataclass"],
        ["syntaxFunction", "describe"],
        ["text", "value"],
        ["text", "("],
        ["text", "):"],
      ],
    },
    {
      language: "ts",
      source:
        '@sealed\n@memo({enabled:true})\nclass Policy { delay: number = 3; ready: boolean = true; disabled = false; empty = null; label = "true false null"; }',
      expected: [
        ["syntaxAnnotation", "@sealed"],
        ["syntaxAnnotation", "@memo"],
        ["text", "({"],
        ["text", "})"],
        ["syntaxType", "Policy"],
        ["syntaxType", "number"],
        ["syntaxType", "boolean"],
        ["syntaxNumber", "3"],
        ["syntaxBooleanTrue", "true"],
        ["syntaxBooleanFalse", "false"],
        ["syntaxNull", "null"],
        ["syntaxString", '"true false null"'],
      ],
    },
    {
      language: "rb",
      source: 'status = :ready\nlabel = "value=#{status}\\n"\nkind = "#{class Policy; self; end}"\n',
      expected: [
        ["syntaxSymbol", ":ready"],
        ["syntaxType", "Policy"],
      ],
    },
    {
      language: "rs",
      source:
        "#[derive(Debug)]\n#[path = \"module.rs\"]\nfn read<'a>(value: &'a str) { 'outer: loop { break 'outer; } }",
      expected: [
        ["syntaxSpecial", "#[derive(Debug)]"],
        ["syntaxString", '"module.rs"'],
        ["text", "'a"],
        ["text", "'outer"],
        ["syntaxType", "str"],
        ["syntaxKeyword", "break"],
      ],
    },
    {
      // Revisit Ruby after Rust to exercise the language-sensitive theme cache.
      language: "ruby",
      source: "status: :ready",
      expected: [
        ["syntaxSymbol", "status:"],
        ["syntaxSymbol", ":ready"],
      ],
    },
    {
      language: "javascript",
      source: `"use strict";\nconst message = \`value=\${value}\\n\`;\n`,
      expected: [["syntaxSpecial", '"use strict"']],
    },
  ] as const;
  for (const mode of ["truecolor", "256color"] as const) {
    const native = loadThemeFromPath(fileURLToPath(new URL("../resources/sage-midnight.json", import.meta.url)), mode);
    const fallback = loadThemeFromPath(fileURLToPath(new URL("../resources/theme.json", import.meta.url)), mode);
    assert.equal(fallback.getFgAnsi("syntaxBooleanTrue"), fallback.getFgAnsi("syntaxNumber"));
    assert.equal(fallback.getFgAnsi("syntaxBooleanFalse"), fallback.getFgAnsi("syntaxNumber"));
    assert.equal(fallback.getFgAnsi("syntaxAnnotation"), fallback.getFgAnsi("muted"));
    assert.equal(fallback.getFgAnsi("syntaxSymbol"), fallback.getFgAnsi("text"));
    assert.equal(fallback.getFgAnsi("syntaxSpecial"), fallback.getFgAnsi("muted"));
    assert.equal(native.getFgAnsi("syntaxSpecial"), native.getFgAnsi("text"));
    assert.equal(
      new Set(
        (["syntaxBooleanTrue", "syntaxBooleanFalse", "syntaxNull"] as const).map((role) => native.getFgAnsi(role)),
      ).size,
      3,
    );
    setThemeInstance(native);
    try {
      for (const { language, source, expected } of fixtures) {
        const rendered = highlightCode(source, language).join("\n");
        assert.equal(stripTerminalSequences(rendered), source, language);
        for (const [role, token] of expected)
          assert.ok(rendered.includes(native.fg(role, token)), `${mode} ${language}: ${role} ${token}`);
        assert.ok(
          !rendered.includes(foregroundAnsi(parseColor("#E8C88B"), mode)),
          "Native broad scopes must not invent amber boundaries",
        );
        assert.ok(!rendered.includes("\x1b[1m"));
        assert.ok(!rendered.includes("\x1b[3m"));
      }
    } finally {
      setThemeInstance(fallback);
    }
  }
});

await test("native class titles support contextual styles without changing caller defaults", () => {
  const source = "class Policy:\n    def describe(self): pass";
  const title = (text: string): string => `[title:${text}]`;
  const type = (text: string): string => `[type:${text}]`;
  const legacy = highlightWithTheme(source, { language: "python", theme: { title } });
  const contextual = highlightWithTheme(source, { language: "python", theme: { title, "class title": type } });
  assert.ok(legacy.includes("[title:Policy]"));
  assert.ok(legacy.includes("[title:describe]"));
  assert.ok(contextual.includes("[type:Policy]"));
  assert.ok(contextual.includes("[title:describe]"));
  const nestedSource = 'kind = "#{class Policy; self; end}"';
  const nested = highlightWithTheme(nestedSource, { language: "ruby", theme: { title, "class title": type } });
  assert.ok(nested.includes("[type:Policy]"));
  const specific = highlightWithTheme(nestedSource, {
    language: "ruby",
    theme: { title, "class title": type, "string subst class title": (text: string) => `[nested:${text}]` },
  });
  assert.ok(specific.includes("[nested:Policy]"));
});

await test("data keys, references and escapes keep their roles without coloring literal counterexamples", async () => {
  await loadAllHighlightLanguages();
  const fixtures = [
    {
      language: "json",
      source: String.raw`{"return":"raise","name":"return","message":"left\nright","literal":"\\n","unicode":"\u0061"}`,
      teal: ['"return"', '"name"', '"message"', '"literal"', '"unicode"'],
      escapes: ["\\n", "\\\\", "\\u0061"],
      strings: ['"raise"', '"return"', '"left', 'right"', 'n"'],
    },
    {
      language: "toml",
      source: [
        '[["quoted.section".bare]]',
        'return = "raise"',
        '"quoted key" = "return"',
        'limits."maximum.value" = 3',
        String.raw`message = "left\nright"`,
        String.raw`literal = 'left\nright'`,
        String.raw`multiline = '''left\nright'''`,
        String.raw`basic = """left\nright"""`,
        String.raw`# return \n [section] &defaults`,
      ].join("\n"),
      teal: ["return", '"quoted key"', "limits", '"maximum.value"', "message", "literal", "multiline", "basic"],
      escapes: ["\\n", "\\n"],
      strings: ['"raise"', '"return"', "'left\\nright'", "'''left\\nright'''"],
      sections: ["quoted.section", "bare"],
    },
    {
      language: "yml",
      source: [
        "service: &defaults",
        '  "return": "raise"',
        String.raw`  message: "left\nright"`,
        String.raw`  literal: 'left\nright'`,
        String.raw`  plain: left\nright ~ false &defaults`,
        "  tilde_text: ~ trailing",
        "  hash_text: ~#fragment",
        "  comma_text: ~, trailing",
        "  bracket_text: ~]",
        "  brace_text: ~}",
        "  empty: ~",
        '  null_text: "~"',
        "  flow: {key: value, copy: *defaults, empty: ~}",
        "copy: *defaults",
        'typed: !!str "~"',
        "block: |",
        String.raw`  ~ \n &defaults`,
        "",
      ].join("\n"),
      teal: [
        "service",
        "defaults",
        '"return"',
        "message",
        "literal",
        "plain",
        "tilde_text",
        "hash_text",
        "comma_text",
        "bracket_text",
        "brace_text",
        "empty",
        "null_text",
        "flow",
        "key",
        "copy",
        "defaults",
        "empty",
        "copy",
        "defaults",
        "typed",
        "block",
      ],
      escapes: ["\\n"],
      strings: [
        '"raise"',
        "'left\\nright'",
        "left\\nright ~ false &defaults",
        "~ trailing",
        "~#fragment",
        "~, trailing",
        "~]",
        "~}",
        '"~"',
        "  ~ \\n &defaults",
      ],
      nulls: ["~", "~"],
    },
    {
      language: "ts",
      source: 'const labels = {return: "raise", name: "return"}; // return: "raise"',
      teal: ["return", "name"],
      escapes: [],
      strings: ['"raise"', '"return"'],
    },
  ];
  for (const mode of ["truecolor", "256color"] as const) {
    const native = loadThemeFromPath(fileURLToPath(new URL("../resources/sage-midnight.json", import.meta.url)), mode);
    const fallback = loadThemeFromPath(fileURLToPath(new URL("../resources/theme.json", import.meta.url)), mode);
    for (const [role, hex] of [
      ["syntaxMember", "#8FB9A8"],
      ["syntaxReference", "#8FB9A8"],
      ["syntaxSection", "#ACC8B7"],
      ["syntaxEscape", "#E8C88B"],
    ] as const)
      assert.equal(native.getFgAnsi(role), foregroundAnsi(parseColor(hex), mode));
    assert.equal(fallback.getFgAnsi("syntaxMember"), fallback.getFgAnsi("syntaxVariable"));
    assert.equal(fallback.getFgAnsi("syntaxReference"), fallback.getFgAnsi("syntaxVariable"));
    assert.equal(fallback.getFgAnsi("syntaxSection"), fallback.getFgAnsi("syntaxKeyword"));
    assert.equal(fallback.getFgAnsi("syntaxEscape"), fallback.getFgAnsi("syntaxString"));
    setThemeInstance(native);
    try {
      for (const fixture of fixtures) {
        const rendered = highlightCode(fixture.source, fixture.language).join("\n");
        const spans = (role: Parameters<typeof native.getFgAnsi>[0]) =>
          rendered
            .split(native.getFgAnsi(role))
            .slice(1)
            .map((span) => span.split("\x1b", 1)[0]);
        assert.equal(stripTerminalSequences(rendered), fixture.source);
        // Member/reference inks intentionally alias, so compare their combined native spans without inferring a role.
        assert.deepEqual(spans("syntaxMember"), fixture.teal, fixture.language);
        assert.deepEqual(spans("syntaxEscape"), fixture.escapes, fixture.language);
        if (fixture.sections) assert.deepEqual(spans("syntaxSection"), fixture.sections);
        if (fixture.nulls) assert.deepEqual(spans("syntaxNull"), fixture.nulls);
        for (const value of fixture.strings)
          assert.ok(rendered.includes(native.fg("syntaxString", value)), `${fixture.language}: string ${value}`);
        assert.ok(!rendered.includes(native.getFgAnsi("syntaxExit")), `${fixture.language}: exit words are data`);
        assert.ok(!rendered.includes("\x1b[1m"));
        assert.ok(!rendered.includes("\x1b[3m"));
      }
      const table = highlightCode('[["quoted.section".bare]]', "toml").join("\n");
      for (const punctuation of ['[["', '".', "]]"])
        assert.ok(table.includes(native.fg("text", punctuation)), `Section punctuation: ${punctuation}`);
      const dotted = highlightCode('limits."maximum.value" = 3', "toml").join("\n");
      assert.ok(dotted.includes(native.fg("text", ".")));
      const references = highlightCode("source: &base\ncopy: *base", "yaml").join("\n");
      for (const marker of [": &", ": *"]) assert.ok(references.includes(native.fg("text", marker)));
    } finally {
      setThemeInstance(fallback);
    }
  }
});

await test("YAML accents typed values only when they occupy the full plain scalar", async () => {
  await loadAllHighlightLanguages();
  const source = [
    "description: NULL when the first sample is pending.",
    "quoted: 'false alarm'",
    'quoted_null: "NULL"',
    "duration: 12 hours",
    "date_text: 2024-01-01 reports",
    "hash: NULL#fragment",
    "comma: NULL, then continue",
    "folded: true",
    "",
    "   ",
    "  when ready",
    "another: a folded line",
    "  NULL",
    "sequence:",
    "  - key: NULL",
    "    next: false # explanation",
    "block: |",
    "  true",
    "  42",
    "flow: [null, no alarm, ~, 42, 12 hours, 2024-01-01, NULL",
    "  when pending, true]",
    "items: [null",
    "  # before a comma",
    "  , 7",
    "  # before a closing bracket",
    "  ]",
    "mapping: {label: false",
    "  alarm    # end of folded text",
    "  , count: 8",
    "  # before a closing brace",
    "  }",
    "separators: [NULL#fragment, true\u00a0, plain",
    "# unindented comment",
    "  , false]",
  ].join("\n");
  const literals: string[] = [];
  const numbers: string[] = [];
  const comments: string[] = [];
  const collect = (values: string[]) => (text: string) => {
    values.push(text);
    return text;
  };
  const output = highlightWithTheme(source, {
    language: "yaml",
    theme: { literal: collect(literals), number: collect(numbers), comment: collect(comments) },
  });
  assert.equal(stripTerminalSequences(output), source);
  assert.deepEqual(literals, ["NULL", "false", "null", "~", "true", "null", "false"]);
  assert.deepEqual(numbers, ["42", "2024-01-01", "7", "8"]);
  assert.deepEqual(comments, [
    "# explanation",
    "# before a comma",
    "# before a closing bracket",
    "# end of folded text",
    "# before a closing brace",
    "# unindented comment",
  ]);
});

await test("shell command and expansion scopes stay inside their syntactic context", async () => {
  await loadAllHighlightLanguages();
  const native = loadThemeFromPath(
    fileURLToPath(new URL("../resources/sage-midnight.json", import.meta.url)),
    "truecolor",
  );
  const fallback = loadThemeFromPath(fileURLToPath(new URL("../resources/theme.json", import.meta.url)), "truecolor");
  assert.equal(fallback.getFgAnsi("syntaxInterpolation"), fallback.getFgAnsi("syntaxPunctuation"));
  const source = [
    "if probe; then return 1; fi",
    "printf '%s' if printf probe return",
    "printf '%s' \\",
    "  return",
    "cat <<'EOF' | cat",
    "\tEOF",
    "return $name",
    "EOF",
    "cat <<-'EOF' 2>/dev/null",
    "return $name",
    "\tEOF",
    "if [[ -n x ]]; then",
    "cat <<-NOTE",
    "\treturn '$expanded' \\$escaped",
    `\${unset:-'$inside_default'}`,
    "",
    "\tNOTE",
    'cat <<"NOTE"',
    "return $double_quoted",
    "NOTE",
    "fi",
    "cat <<\\NOTE",
    "return $backslash_quoted",
    "NOTE",
    "cat <<NO'T'E",
    "return $partially_quoted",
    "",
    "NOTE",
    "cat <<''",
    "$empty_delimiter",
    "",
    "cat <<OUTER",
    "$(cat <<INNER",
    "$nested",
    "INNER",
    ")",
    "OUTER",
    "args=(",
    "  return",
    ")",
    "n=$((2 + 3))",
    'x=$( (lookup "$(inner)" "literal )") ; finish )',
    `y=\${item:-$(choose "$fallback")}`,
    `z=\${item:-'$literal'}`,
  ].join("\n");
  setThemeInstance(native);
  try {
    for (const language of ["bash", "zsh"]) {
      const unfinished = "cat <<EOF\nbody $unfinished\n\n";
      const partial = highlightCode(unfinished, language).join("\n");
      assert.ok(partial.includes(native.getFgAnsi("syntaxReference") + "$unfinished"));
      for (const lines of [
        ["cat <<EOF", "prefix \\", "EOF", "return 9", "EOF"],
        ["cat <<EOF", "E\\", "OF"],
        ["cat <<EOF", "\\", "EOF"],
        ["cat <<EOF", "prefix \\\\", "EOF"],
        ["cat <<'EOF'", "E\\", "OF", "return 9", "EOF"],
        ["cat <<'EOF'", "prefix \\", "EOF"],
      ]) {
        const example = [...lines, "return 0"].join("\n");
        const highlighted = highlightCode(example, language);
        assert.equal(stripTerminalSequences(highlighted.join("\n")), example);
        const exits = highlighted.filter((line) => line.includes(native.getFgAnsi("syntaxExit") + "return"));
        assert.deepEqual(exits.map(stripTerminalSequences), ["return 0"], example);
      }
      const rendered = highlightCode(source, language).join("\n");
      assert.equal(stripTerminalSequences(rendered), source);
      const spans = (role: Parameters<typeof native.getFgAnsi>[0]) =>
        rendered
          .split(native.getFgAnsi(role))
          .slice(1)
          .map((span) => span.split("\x1b", 1)[0]);
      assert.deepEqual(spans("syntaxExit"), ["return"]);
      assert.deepEqual(spans("syntaxNumber"), ["2", "3"]);
      assert.deepEqual(spans("syntaxFunction"), [
        "probe",
        "printf",
        "printf",
        "cat",
        "cat",
        "cat",
        "cat",
        "cat",
        "cat",
        "cat",
        "cat",
        "cat",
        "lookup",
        "inner",
        "finish",
        "choose",
      ]);
      assert.deepEqual(spans("syntaxInterpolation"), ["$(", ")", "$(", "$(", ")", ")", "$(", ")"]);
      assert.deepEqual(spans("syntaxReference"), [
        "$expanded",
        "unset",
        "$inside_default",
        "$nested",
        "item",
        "$fallback",
        "item",
      ]);
    }
  } finally {
    setThemeInstance(fallback);
  }
});

await test("the optional table-header callback receives only header cells and leaves legacy callers valid", () => {
  const markdown = "**Decision**\n\n| Service | Evidence |\n| --- | --- |\n| API | Current |";
  const identity = (text: string): string => text;
  const native: MarkdownTheme = {
    heading: identity,
    link: identity,
    linkUrl: identity,
    code: identity,
    codeBlock: identity,
    codeBlockBorder: identity,
    quote: identity,
    quoteBorder: identity,
    hr: identity,
    listBullet: identity,
    bold: (text) => `\x1b[1m${text}\x1b[22m`,
    italic: identity,
    strikethrough: identity,
    underline: identity,
  };
  const seen: string[] = [];
  const component = new Markdown(markdown, 0, 0, {
    ...native,
    tableHeader: (text) => {
      seen.push(stripTerminalSequences(text).trim());
      return native.bold(text);
    },
  });
  const actual = component.render(60);
  assert.deepEqual(seen, ["Service", "Evidence"]);
  assert.deepEqual(actual, new Markdown(markdown, 0, 0, native).render(60));
});

await test("a TOML override retains the base palette identity", () => {
  const name = configuredThemeName("sage-midnight", "a".repeat(64));
  assert.equal(usesThemeBase(name, "sage-midnight"), true);
  assert.equal(usesThemeBase(name, "dotfiles"), false);
  assert.equal(usesThemeBase("studio-toml-sage-midnight-custom", "sage-midnight"), false);
});

await test("shell output resolves basic colors against the selected palette and preserves explicit colors", () => {
  const active = {
    name: configuredThemeName("sage-midnight", "a".repeat(64)),
    getColorMode: () => "truecolor" as const,
  };
  assert.equal(shellColorAnsi(active, 1, false), "\x1b[38;2;241;140;150m");
  assert.equal(shellColorAnsi(active, 14, true), "\x1b[48;2;143;185;168m");
  assert.equal(shellColorAnsi(active, 113, false), "\x1b[38;5;113m");
  assert.equal(shellColorAnsi(active, [17, 34, 51], false), "\x1b[38;2;17;34;51m");
  assert.equal(shellColorAnsi({ ...active, name: "custom" }, 1, false), "\x1b[38;5;1m");
  assert.equal(
    shellColorAnsi({ ...active, getColorMode: () => "256color" }, 1, true),
    backgroundAnsi(parseColor("#F18C96"), "256color"),
  );
});
