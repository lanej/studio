import "../scripts/runtime.mjs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  AssistantMessageComponent,
  ToolExecutionComponent,
  getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import { ProcessTerminal, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import hljs from "highlight.js/lib/core.js";
import { z } from "zod";
import { languageDefinition } from "../code-intelligence/languages/resolve.ts";
import { registeredGrammar } from "../code-intelligence/languages/highlight.ts";
import { modelToolRenderers } from "../model-tools/rendering.ts";
import { registerReadRendering } from "../model-tools/read-renderer.ts";
import pi from "../node_modules/@earendil-works/pi-coding-agent/package.json" with { type: "json" };
import piTui from "../node_modules/@earendil-works/pi-tui/package.json" with { type: "json" };
import {
  loadThemeFromPath,
  setThemeInstance,
  theme,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { loadAllHighlightLanguages } from "../node_modules/@earendil-works/pi-coding-agent/dist/utils/syntax-highlight.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const request = z.strictObject({
  source: z.string().min(1),
  language: z.enum(["python", "typescript", "json", "toml", "yaml", "bash", "zsh"]),
  theme: z.string().min(1),
  surface: z.enum(["codeblock", "tool-output"]),
  width: z.coerce.number().int().min(8).max(1000),
  colorMode: z.enum(["truecolor", "256color"]).default("truecolor"),
});

type Request = z.output<typeof request>;

type AssistantMessage = Parameters<AssistantMessageComponent["updateContent"]>[0];

interface HighlightObservation {
  started: number;
  completed: number;
  languages: Set<string>;
  failures: string[];
}

let observation: HighlightObservation | undefined;
// Observe the same core instance Pi calls. Never replace its grammar, formatter, or output.
hljs.addPlugin({
  "before:highlight"({ language }) {
    if (observation) {
      observation.started++;
      observation.languages.add(language);
    }
  },
  "after:highlight"(result) {
    if (observation) {
      observation.completed++;
      if (result.errorRaised) {
        observation.failures.push(result.errorRaised.message);
      }

      if (result.illegal) {
        observation.failures.push("Native grammar rejected the source");
      }
    }
  },
});

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assistant(source: string, language: Request["language"]): AssistantMessageComponent {
  const longestFence = Math.max(
    2,
    ...Array.from(source.matchAll(/`+/gu), (match) => match[0].length),
  );
  const fence = "`".repeat(longestFence + 1);
  const message: AssistantMessage = {
    role: "assistant",
    content: [
      {
        type: "text",
        text: `${fence}${language}\n${source}${source.endsWith("\n") ? "" : "\n"}${fence}`,
      },
    ],
    api: "openai-completions",
    model: "syntax-fixture",
    provider: "syntax-fixture",
    stopReason: "stop",
    timestamp: 0,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  return new AssistantMessageComponent(message, false, getMarkdownTheme());
}

class CaptureScreen extends TuiMainScreen {
  override requestRender(): void {
    // State updates normally schedule terminal writes. This fixture renders the component synchronously below.
  }
}

function readOutput(source: string, language: Request["language"]): ToolExecutionComponent {
  // The ordinary Studio read route uses Pi's renderer; its skill middleware passes these files through.
  const host = { registerToolRenderer() {} };
  registerReadRendering(host);
  const renderers = modelToolRenderers(host, { operation: "read", tool: { name: "read" } });
  const component = new ToolExecutionComponent(
    "read",
    "syntax-fixture",
    { path: `syntax-fixture${languageDefinition(language)?.extensions?.[0] ?? ""}` },
    { showImages: false },
    renderers,
    new CaptureScreen(new ProcessTerminal()),
    root,
  );
  component.setArgsComplete();
  component.markExecutionStarted();
  component.updateResult({ content: [{ type: "text", text: source }], isError: false });
  component.setExpanded(true);
  return component;
}

/** Render production components offline, without starting a terminal, executing a tool, or calling a model. */
export async function captureSyntax(input: unknown) {
  const options = request.parse(input);
  await loadAllHighlightLanguages();
  const expected = registeredGrammar(options.language);
  if (expected === undefined) {
    throw new Error(`Native grammar unavailable: ${options.language}`);
  }

  const sourceBytes = readFileSync(resolve(options.source));
  const source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(sourceBytes);
  const themePath = resolve(options.theme);
  const themeBytes = readFileSync(themePath);
  const selectedTheme = loadThemeFromPath(themePath, options.colorMode);
  if (!themeBytes.equals(readFileSync(themePath))) {
    throw new Error("Theme changed while loading");
  }

  const git = (args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const studio = {
    revision: git(["rev-parse", "HEAD"]),
    dirty: git(["status", "--porcelain", "--untracked-files=normal"]).length > 0,
  };
  const previousTheme = theme;
  const observed: HighlightObservation = {
    started: 0,
    completed: 0,
    languages: new Set(),
    failures: [],
  };
  let rows: readonly string[];
  setThemeInstance(selectedTheme);
  observation = observed;
  try {
    const component =
      options.surface === "codeblock"
        ? assistant(source, options.language)
        : readOutput(source, options.language);
    rows = component.render(options.width);
  } finally {
    observation = undefined;
    setThemeInstance(previousTheme);
  }
  const [highlightLanguage] = observed.languages;
  const grammar = hljs.getLanguage(highlightLanguage ?? "");
  if (
    observed.started === 0 ||
    observed.started !== observed.completed ||
    observed.failures.length > 0 ||
    observed.languages.size !== 1 ||
    !grammar ||
    grammar !== hljs.getLanguage(expected)
  ) {
    throw new Error(
      `Native highlighting did not complete: ${JSON.stringify({ ...observed, languages: [...observed.languages] })}`,
    );
  }

  if (rows.length === 0 || rows.some((row) => visibleWidth(row) > options.width)) {
    throw new Error("Native component returned empty or overflowing rows");
  }

  return {
    schema: 1 as const,
    mode: "native-component" as const,
    surface: options.surface,
    language: options.language,
    width: options.width,
    source: { sha256: digest(sourceBytes), bytes: sourceBytes.length },
    theme: { sha256: digest(themeBytes), name: selectedTheme.name },
    highlight: { language: highlightLanguage, grammar: grammar.name },
    native: {
      engine: "highlight.js" as const,
      version: hljs.versionString,
      pi: pi.version,
      pi_tui: piTui.version,
    },
    studio,
    ansi_rows: rows,
  };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        source: { type: "string" },
        language: { type: "string" },
        theme: { type: "string" },
        surface: { type: "string" },
        width: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    });
    console.log(JSON.stringify(await captureSyntax(values)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
