import { configuredThemeVariables, usesThemeBase } from "../components/theme-identity.ts";
import {
  highlightShellCommand,
  isBunCall,
  ShellCommandHeader,
  shellElapsed,
  shellOutputPreview,
} from "./shell-preview.ts";
import { parseArgs } from "node:util";
import { posix, resolve } from "node:path";
import { shellStyleRows } from "./shell-styles.ts";
import { estimateShellUsage } from "./shell-usage.ts";
import { captureSearchSyntax, searchSyntax } from "./search-syntax.ts";
import { highlightLanguage, isJsonDocument } from "../code-intelligence/languages/highlight.ts";
import { languageFromPath, resolveLanguage } from "../code-intelligence/languages/resolve.ts";
import { analyzeShell, prepareShellSyntax } from "../code-intelligence/shell-syntax.ts";
import { registerCodingRenderer } from "./rendering.ts";
import {
  type ShellHeredocs,
  shellHeredocs,
  prepareShellHeredoc,
} from "../code-intelligence/shell-heredoc.ts";
import {
  type ExtensionAPI,
  type Theme,
  type ToolRenderers,
  getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Container,
  Markdown,
  Spacer,
  Text,
  parseColor,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { z } from "zod";
import sage from "../resources/sage-midnight.json" with { type: "json" };

const MAX_HIGHLIGHT_BYTES = 50_000;
const commandArgs = z.object({ command: z.string() });
const searchArgs = commandArgs.extend({ sourceCommand: z.string().optional() });
const searchCaptureArgs = commandArgs.extend({ workdir: z.string().optional() });
const shellCallArgs = commandArgs.extend({ timeout: z.number().optional() });
const originalArgs = z.object({ invocationArgs: z.unknown() });
const grepSourceArgs = z.object({
  outputMode: z.literal("content").optional(),
  lineNumbers: z.literal(true).optional(),
  onlyMatching: z.literal(false).optional(),
});

type ShellRenderContext = Omit<Parameters<NonNullable<ToolRenderers["renderCall"]>>[2], "state"> & {
  state: {
    shellHeader?: ShellCommandHeader | undefined;
    bunPreview?: { command: string; scripts: Map<number, string> };
  };
};

// The compact view can lay out a dense program like Code Mode. Keep the
// source on screen until formatting succeeds and always show it on expand.
function bunPreview(command: string, context: ShellRenderContext): Map<number, string> | undefined {
  if (
    context.expanded ||
    !command.includes("bun") ||
    (!context.argsComplete && !context.executionStarted && context.isPartial)
  ) {
    return;
  }

  const cached = context.state.bunPreview;
  if (cached?.command === command) {
    return cached.scripts;
  }

  const scripts = analyzeShell(command)?.styles.filter(
    (style) => style.role === "bunScript" && style.raw.length > 88,
  );
  if (!scripts || scripts.length === 0 || scripts.length > 8) {
    return;
  }

  const preview = { command, scripts: new Map<number, string>() };
  context.state.bunPreview = preview;
  Promise.allSettled(
    scripts.map(async ({ start, raw }) => {
      const quote = command[start - 1];
      const { format } = await import("prettier");
      const source = (
        await format(raw, {
          parser: "babel-ts",
          embeddedLanguageFormatting: "off",
          printWidth: 88,
          singleQuote: quote === '"',
        })
      ).trimEnd();
      if (
        !source.includes("\n") ||
        source.includes(quote ?? "") ||
        source.split("\n").length > 32
      ) {
        return;
      }

      preview.scripts.set(start, source);
    }),
  )
    .then(() => {
      if (context.state.bunPreview === preview && preview.scripts.size > 0) {
        context.invalidate();
      }
    })
    .catch(() => {
      // A failed refresh leaves the original command on screen.
    });
  return preview.scripts;
}

// Pi retains a bounded JSON preview for each tool invoked by Code Mode.
function nestedBunCall(tool: string, args: string, theme: Theme): string | undefined {
  if (!args.includes("bun")) {
    return;
  }

  try {
    const input = commandArgs.loose().parse(JSON.parse(args));
    const { command, ...options } = input;
    if (/[^\P{Cc}\n\t]/u.test(command) || !isBunCall(tool, command)) {
      return;
    }

    const suffix =
      Object.keys(options).length === 0 ? "" : theme.fg("muted", ` ${JSON.stringify(options)}`);
    return highlightShellCommand(command, theme) + suffix;
  } catch {
    // Truncated JSON or unknown arguments keep Pi's original preview.
    return undefined;
  }
}

type Highlighter = (text: string, language: string) => string[];

export interface SearchSourceRow {
  /** Zero-based row in the tool output. */
  row: number;
  path: string;
  /** One-based line in the source file. */
  line: number;
  source: string;
}

export interface SearchSyntax {
  source: string;
  language: string;
}

// Shell syntax establishes which commands can contribute output. Each tool's
// arguments establish whether its rows contain source and where the language is recorded.
interface SearchFile {
  path: string;
  language: string | undefined;
  numbered: boolean;
  context: boolean;
}

type SearchFormat =
  | { kind: "excerpt" | "numbered" | "unnumbered"; language: string; path?: string | undefined }
  | { kind: "filename"; language?: undefined; files?: SearchFile[]; scoped?: boolean };

interface SearchRow {
  prefix: string;
  filename?: string;
  source: string;
  language: string | undefined;
  path?: string | undefined;
  line?: number | undefined;
}

type RipgrepOption =
  | { type: "boolean"; short?: string; default: boolean }
  | { type: "string"; short?: string };

// These rg switches select source lines without rewriting them. parseArgs
// handles option values, short bundles like -nA8, long options, and --.
const rgOptions = {
  "line-number": { type: "boolean", short: "n", default: false },
  "with-filename": { type: "boolean", short: "H", default: false },
  "after-context": { type: "string", short: "A" },
  "before-context": { type: "string", short: "B" },
  context: { type: "string", short: "C" },
  "max-count": { type: "string", short: "m" },
  regexp: { type: "string", short: "e" },
  glob: { type: "string", short: "g" },
  iglob: { type: "string" },
  type: { type: "string", short: "t" },
  "type-not": { type: "string", short: "T" },
  "fixed-strings": { type: "boolean", short: "F", default: false },
  "ignore-case": { type: "boolean", short: "i", default: false },
  "smart-case": { type: "boolean", short: "S", default: false },
  "case-sensitive": { type: "boolean", short: "s", default: false },
  "word-regexp": { type: "boolean", short: "w", default: false },
  "line-regexp": { type: "boolean", short: "x", default: false },
  "no-heading": { type: "boolean", default: false },
  "no-ignore": { type: "boolean", default: false },
  "no-ignore-vcs": { type: "boolean", default: false },
  unrestricted: { type: "boolean", short: "u", default: false },
  follow: { type: "boolean", short: "L", default: false },
  color: { type: "string" },
  hidden: { type: "boolean", default: false },
} as const satisfies Record<string, RipgrepOption>;

function ripgrepFormat(args: string[]): SearchFormat | undefined {
  try {
    const { values, positionals } = parseArgs({
      args,
      options: rgOptions,
      allowPositionals: true,
      strict: true,
    });
    const files = values.regexp === undefined ? positionals.slice(1) : positionals;
    const path = files[0];
    const language = files.length === 1 && path !== undefined ? languageFromPath(path) : undefined;
    const numbered = values["line-number"];
    if (values["with-filename"] || files.length > 1 || language === undefined) {
      const context = [values["before-context"], values["after-context"], values.context].some(
        (value) => Number(value) > 0,
      );

      return {
        kind: "filename",
        files: (files.length > 0 ? files : ["."]).map((path) => ({
          path,
          language: languageFromPath(path),
          numbered,
          context,
        })),
      };
    }

    return {
      kind: numbered ? "numbered" : "unnumbered",
      language,
      path,
    };
  } catch {
    // Unknown options can change the record format, e.g. --json or --replace.
    return undefined;
  }
}

function searchFormat(words: string[]): SearchFormat | undefined {
  const [command, option, script, file] = words;
  if (command === "rg") {
    return ripgrepFormat(words.slice(1));
  }

  if (
    command === "sed" &&
    option === "-n" &&
    words.length === 4 &&
    script !== undefined &&
    /^\d+(?:,(?:\d+|\$))?p$/u.test(script) &&
    file !== undefined
  ) {
    const language = languageFromPath(file);
    if (language !== undefined) {
      return { kind: "excerpt", language };
    }
  }

  return undefined;
}

function shellSearchFormat(args: unknown, output: string): SearchFormat | undefined {
  const parsed = searchArgs.safeParse(args);
  if (!parsed.success) {
    return undefined;
  }

  const commands = analyzeShell(parsed.data.sourceCommand ?? parsed.data.command)?.commands;
  if (!commands) {
    return undefined;
  }

  const producers = commands.filter(([command]) => command !== "cd");
  const formats = producers.map(searchFormat);
  // A recognized rg beside a rewriting/structured rg does not establish a
  // shared record format, even when the rewritten rows look like source.
  if (producers.some(([command], index) => command === "rg" && formats[index] === undefined)) {
    return undefined;
  }

  if (formats.length !== commands.length && /^\//mu.test(output)) {
    // A CDPATH lookup may have printed this absolute path. Bare excerpts
    // cannot distinguish it from source; a numbered search can, unless the
    // path itself looks like a filename-prefixed search record.
    if (
      formats.some((format) => format?.kind !== "numbered") ||
      /^\/[^\n]*?([:-])\d+\1/mu.test(output)
    ) {
      return undefined;
    }
  }

  const first = formats[0];
  if (formats.length === 1) {
    return first;
  }

  if (formats.some((format) => format === undefined)) {
    const files = formats.flatMap((format) =>
      format?.kind === "filename" ? (format.files ?? []) : [],
    );
    // Mixed output has no command boundaries. Only complete file/line records
    // within an identified search target carry enough information to decorate.
    return files.length > 0 ? { kind: "filename", files, scoped: true } : undefined;
  }

  if (!first) {
    return undefined;
  }

  if (formats.every((format) => format?.kind === "filename")) {
    return {
      kind: "filename",
      files: formats.flatMap((format) => format.files ?? []),
    };
  }

  // The shell returns one stream without command boundaries. Bare rows need
  // a common interpretation across every possible producer, including || arms.
  if (
    formats.every((format) => format?.kind === first.kind && format.language === first.language)
  ) {
    return first.kind !== "filename" &&
      formats.some((format) => format?.kind !== "filename" && format?.path !== first.path)
      ? { ...first, path: undefined }
      : first;
  }

  return formats.every((format) => format?.kind === "numbered" || format?.kind === "filename")
    ? { kind: "filename" }
    : undefined;
}

function sourceLine(raw: string | undefined): number | undefined {
  const line = Number(raw);
  return Number.isSafeInteger(line) && line > 0 ? line : undefined;
}

function explicitSearchRow(line: string, files: SearchFile[]): SearchRow | null | undefined {
  let row: SearchRow | undefined;
  for (const file of files) {
    if (!line.startsWith(file.path)) {
      continue;
    }

    const separator = line[file.path.length];
    if (separator !== ":" && !(separator === "-" && file.context)) {
      continue;
    }

    let offset = file.path.length + 1;
    let number: number | undefined;
    if (file.numbered) {
      const gutter = /^(\d+)([:-])/u.exec(line.slice(offset));
      if (gutter?.[2] !== separator) {
        continue;
      }

      offset += gutter[0].length;
      number = sourceLine(gutter[1]);
    }

    // Hyphenated filenames may themselves start with another filename and a
    // context separator. A row has no escaping to resolve that ambiguity.
    if (row !== undefined && (row.prefix.length !== offset || row.language !== file.language)) {
      return null;
    }

    row = {
      prefix: line.slice(0, offset),
      filename: file.path,
      source: line.slice(offset),
      language: file.language,
      path: file.path,
      line: number,
    };
  }
  return row;
}

function withinSearch(path: string, file: SearchFile): boolean {
  const relative = posix.relative(file.path, path);

  return (
    relative === "" ||
    (!relative.startsWith("../") && relative !== ".." && !posix.isAbsolute(relative))
  );
}

function parseSearchRow(line: string, format: SearchFormat): SearchRow | undefined {
  if (
    line === "" ||
    line === "--" ||
    line.startsWith("rg:") ||
    line.startsWith("binary file matches")
  ) {
    return undefined;
  }

  if (format.kind === "unnumbered") {
    return { prefix: "", source: line, language: format.language };
  }

  if (format.kind === "filename" && format.files) {
    const named = explicitSearchRow(line, format.files);
    if (named !== undefined) {
      return named !== null && (format.scoped !== true || named.line !== undefined)
        ? named
        : undefined;
    }
  }

  const numbered = /^(\d+[:-])(.*)$/u.exec(line);
  if (numbered !== null) {
    if (format.kind === "filename") {
      return undefined;
    }

    return {
      prefix: numbered[1] ?? "",
      source: numbered[2] ?? "",
      language: format.language,
      path: format.path,
      line: sourceLine(numbered[1]?.slice(0, -1)),
    };
  }

  const match = /^(.+?)([:-])(\d+)\2(.*)$/u.exec(line);
  const path = match?.[1];
  const source = match?.[4];
  if (!match || path === undefined || source === undefined) {
    return undefined;
  }

  const number = sourceLine(match[3]);
  if (
    format.kind === "filename" &&
    format.scoped === true &&
    (number === undefined ||
      format.files?.some(
        (file) => file.numbered && (match[2] === ":" || file.context) && withinSearch(path, file),
      ) !== true)
  ) {
    return undefined;
  }

  return {
    prefix: line.slice(0, line.length - source.length),
    filename: path,
    source,
    language: languageFromPath(path),
    path,
    line: number,
  };
}

function searchOutput(tool: string, args: unknown, output: string) {
  if (Buffer.byteLength(output) > MAX_HIGHLIGHT_BYTES || output.includes("\x1b")) {
    return undefined;
  }

  // Filename lists, counts, and unnumbered or partial matches can resemble source records.
  if (tool === "grep" && !grepSourceArgs.safeParse(args ?? {}).success) {
    return undefined;
  }

  const format: SearchFormat | undefined =
    tool === "grep"
      ? { kind: "filename" }
      : tool === "bash"
        ? shellSearchFormat(args, output)
        : undefined;
  if (!format) {
    return undefined;
  }

  const footer = /\n\n\[(?:Showing[^\n]*Full output:|Command exited with code)[\s\S]*$/u.exec(
    output,
  );
  const text = footer === null ? output : output.slice(0, footer.index);
  return { format, text, footer: footer?.[0] ?? "" };
}

export function searchSourceRows(tool: string, args: unknown, output: string): SearchSourceRow[] {
  const parsed = searchOutput(tool, args, output);
  if (!parsed || parsed.format.kind === "excerpt") {
    return [];
  }

  return parsed.text.split("\n").flatMap((line, row) => {
    const source = parseSearchRow(line, parsed.format);

    return source?.path !== undefined && source.line !== undefined
      ? [{ row, path: source.path, line: source.line, source: source.source }]
      : [];
  });
}

interface PathSuffix {
  count: number;
  parents: Map<string, PathSuffix>;
}

// Count distinct paths sharing each filename suffix across the whole result,
// including rows that will be hidden when the terminal preview is clipped.
function compactSearchPaths(rows: readonly (SearchRow | undefined)[]): Map<string, string> {
  const paths = new Set(rows.flatMap((row) => (row?.filename === undefined ? [] : [row.filename])));
  const roots = new Map<string, PathSuffix>();
  const labels = new Map<string, string>();
  for (const path of paths) {
    let parents = roots;
    for (const part of path.split("/").reverse()) {
      let suffix = parents.get(part);
      if (!suffix) {
        suffix = { count: 0, parents: new Map() };
        parents.set(part, suffix);
      }

      suffix.count++;
      parents = suffix.parents;
    }
  }
  for (const path of paths) {
    let parents = roots;
    let start = path.length;
    for (const part of path.split("/").reverse()) {
      start -= part.length;
      const suffix = parents.get(part);
      if (!suffix || suffix.count === 1 || start === 0) {
        break;
      }

      parents = suffix.parents;
      start--; // Include the separator before the next component.
    }
    labels.set(path, path.slice(start));
  }
  return labels;
}

function searchPrefix(
  source: SearchRow,
  theme?: Theme,
  labels?: ReadonlyMap<string, string>,
): string {
  const { filename, prefix } = source;
  if (prefix === "") {
    return "";
  }

  const displayName = filename === undefined ? undefined : (labels?.get(filename) ?? filename);
  const gutter = prefix.slice(filename?.length ?? 0);
  if (!theme) {
    return (displayName ?? "") + gutter;
  }

  const path =
    displayName === undefined
      ? ""
      : usesThemeBase(theme.name, sage.name)
        ? theme.style(displayName, {
            fg: parseColor(configuredThemeVariables(theme)?.["searchPath"] ?? sage.vars.searchPath),
          })
        : theme.fg("accent", displayName);
  return path + theme.fg("muted", gutter);
}

export function highlightSearchOutput(
  tool: string,
  args: unknown,
  output: string,
  highlight: Highlighter = highlightLanguage,
  syntax?: ReadonlyMap<number, SearchSyntax>,
  theme?: Theme,
  compactPaths = false,
): string {
  const parsed = searchOutput(tool, args, output);
  if (!parsed) {
    if (tool === "bash" && isJsonDocument(output)) {
      return highlight(output, "json").join("\n");
    }

    return output;
  }

  const { format, text, footer } = parsed;
  if (format.kind === "excerpt") {
    return highlight(text, format.language).join("\n") + footer;
  }

  const lines = text.split("\n");
  const rows = lines.map((line) => parseSearchRow(line, format));
  const labels = compactPaths ? compactSearchPaths(rows) : undefined;
  const styled = lines.map((line, row) => {
    const source = rows[row];
    if (!source) {
      return line;
    }

    const override = syntax?.get(row);
    const embedded =
      override?.source === source.source
        ? resolveLanguage({ verifiedEmbedded: override.language })
        : undefined;
    const language = embedded?.state === "resolved" ? embedded.language.id : source.language;
    const prefix = searchPrefix(source, theme, labels);
    const code =
      language === undefined
        ? (theme?.fg("toolOutput", source.source) ?? source.source)
        : highlight(source.source, language).join("\n");
    return prefix + code;
  });
  return styled.join("\n") + footer;
}

function nativeShellSyntax(
  args: unknown,
  original: string,
  output: string,
  syntax: ReadonlyMap<number, SearchSyntax>,
): ReadonlyMap<number, SearchSyntax> {
  if (syntax.size === 0 || output === original || output !== original.trimEnd()) {
    return syntax;
  }

  const last = output.split("\n").length - 1;
  const hint = syntax.get(last);
  if (!hint || hint.source === hint.source.trimEnd()) {
    return syntax;
  }

  const row = searchSourceRows("bash", args, original).find((source) => source.row === last);

  // Pi removes the final whitespace before invoking this renderer. Verify the
  // retained identity against the original row before applying that same trim.
  return row?.source === hint.source
    ? new Map(syntax).set(last, { ...hint, source: hint.source.trimEnd() })
    : syntax;
}

const outputDetails = z
  .object({
    truncation: z.object({ truncated: z.boolean().optional() }).optional(),
    fullOutputPath: z.string().optional(),
    matchLimitReached: z.number().optional(),
    linesTruncated: z.boolean().optional(),
    studioSearchSyntax: searchSyntax.optional().catch(undefined),
    shellStyles: z.unknown().optional(),
  })
  .loose();

// Pi invalidates terminal components after a theme change or when deferred grammars load.
class HighlightedText extends Text {
  constructor(private readonly highlight: () => string) {
    super(highlight(), 0, 0);
  }

  override invalidate(): void {
    this.setText(this.highlight());
    super.invalidate();
  }
}

class HeredocShellCall extends Container {
  constructor(
    readonly header: Text,
    readonly command: string,
    readonly heredocs: ShellHeredocs,
    readonly expanded: boolean,
    theme: Theme,
  ) {
    super();
    this.addChild(header);
    if (expanded) {
      return;
    }

    for (const [index, document] of heredocs.documents.entries()) {
      if (index > 0) {
        this.addChild(new Spacer(1));
        this.addChild(new HighlightedText(() => highlightShellCommand(document.header, theme)));
      }

      this.addChild(new Spacer(1));
      if (document.language === "markdown") {
        this.addChild(new Markdown(document.body, 0, 0, getMarkdownTheme()));
      } else {
        // The last newline separates the body from its closing delimiter.
        const source = document.body.replace(/\n$/u, "");
        this.addChild(
          new HighlightedText(() => highlightLanguage(source, document.language).join("\n")),
        );
      }
    }
    if (heredocs.following !== "") {
      this.addChild(new Spacer(1));
      this.addChild(new HighlightedText(() => highlightShellCommand(heredocs.following, theme)));
    }
  }
}

export function registerSearchRendering(pi: ExtensionAPI): void {
  pi.on("session_start", async () => {
    await Promise.all([prepareShellSyntax(), prepareShellHeredoc()]);
  });
  pi.on("tool_result", async (event, ctx) => {
    if (event.isError || !["bash", "Bash", "shell_command"].includes(event.toolName)) {
      return;
    }

    const block = event.content[0];
    if (event.content.length !== 1 || block?.type !== "text") {
      return;
    }

    const details = outputDetails.safeParse(event.details);
    if (
      details.success &&
      (details.data.studioSearchSyntax !== undefined ||
        details.data.truncation?.truncated === true ||
        details.data.fullOutputPath !== undefined ||
        details.data.linesTruncated === true)
    ) {
      return;
    }

    const input = searchCaptureArgs.safeParse(event.input);
    if (!input.success) {
      return;
    }

    const cwd =
      event.toolName === "shell_command" && input.data.workdir !== undefined
        ? resolve(ctx.cwd, input.data.workdir)
        : ctx.cwd;
    const rows = searchSourceRows("bash", input.data, block.text);
    if (rows.length === 0) {
      return;
    }

    const syntax = await captureSearchSyntax(cwd, input.data.command, rows);
    if (syntax.length > 0) {
      return { details: { ...(details.success ? details.data : {}), studioSearchSyntax: syntax } };
    }

    return;
  });
  const painted = new WeakSet<Component>();
  registerCodingRenderer(pi, (name, next) => {
    const base = next();
    const render = base?.renderResult;
    if (!render) {
      return base;
    }

    if (name === "codemode") {
      return {
        ...base,
        renderResult(result, options, theme, context) {
          return render(result, options, theme, {
            ...context,
            formatCodemodeArgs: (tool, args) =>
              nestedBunCall(tool, args, theme) ?? context.formatCodemodeArgs?.(tool, args),
          });
        },
      };
    }

    if (name !== "bash" && name !== "grep") {
      return base;
    }

    const renderCall = base.renderCall;

    return {
      ...base,
      ...(name === "bash" && renderCall
        ? {
            renderCall(args, theme, context: ShellRenderContext) {
              // Pi owns the timer and reuses the header Text when a preview expands or collapses.
              const previous = context.lastComponent;
              const header = previous instanceof HeredocShellCall ? previous.header : previous;
              const component = renderCall(args, theme, {
                ...context,
                displayToolName: "$",
                lastComponent:
                  header instanceof ShellCommandHeader ? header : new ShellCommandHeader("", 0, 0),
              });
              context.state.shellHeader =
                component instanceof ShellCommandHeader ? component : undefined;
              if (context.state.shellHeader) {
                context.state.shellHeader.metadata = undefined;
              }

              const parsed = shellCallArgs.safeParse(args);
              if (!parsed.success || !(component instanceof Text)) {
                return component;
              }

              const { command, timeout } = parsed.data;
              if (
                command.trim() === "" ||
                command.includes("\x1b") ||
                Buffer.byteLength(command) > MAX_HIGHLIGHT_BYTES
              ) {
                return component;
              }

              const prompt = theme.fg("toolTitle", theme.bold("$"));
              // Replayed calls receive a final result without an args-complete event.
              const currentPreview =
                previous instanceof HeredocShellCall &&
                previous.command === command &&
                previous.header === component
                  ? previous
                  : undefined;
              const heredocs =
                context.argsComplete || context.executionStarted || !context.isPartial
                  ? (currentPreview?.heredocs ?? shellHeredocs(command))
                  : undefined;
              const shown = context.expanded ? command : (heredocs?.documents[0].header ?? command);
              // Scripts often end in a newline. Keep the timeout and metadata on the last
              // command line, preserving its spaces and any blank lines inside the script.
              const terminalNewline = shown.indexOf("\n", shown.trimEnd().length);
              const source =
                terminalNewline < 0 ? shown : shown.slice(0, terminalNewline).replace(/\r$/u, "");
              const syntax = highlightShellCommand(
                source,
                theme,
                context.expanded ? heredocs : undefined,
                bunPreview(source, context),
              );
              const suffix =
                timeout !== undefined && timeout !== 0
                  ? theme.fg("muted", ` (timeout ${timeout.toString()}s)`)
                  : "";
              component.setText(`${prompt} ${syntax}${suffix}`);
              if (heredocs) {
                return currentPreview?.expanded === context.expanded
                  ? currentPreview
                  : new HeredocShellCall(component, command, heredocs, context.expanded, theme);
              }

              return component;
            },
          }
        : {}),
      renderResult(result, options, theme, context: ShellRenderContext) {
        const details = outputDetails.safeParse(result.details);
        const syntax = new Map(
          details.success ? details.data.studioSearchSyntax?.map((row) => [row.row, row]) : [],
        );
        const highlight = (source: string, language: string) =>
          language === "bash" || language === "zsh"
            ? [highlightShellCommand(source, theme)]
            : highlightLanguage(source, language);
        const block = result.content[0];
        const eligible =
          !options.isPartial &&
          !context.isError &&
          result.isError !== true &&
          result.content.length === 1 &&
          block?.type === "text" &&
          !block.text.includes("\x1b") &&
          !(
            details.success &&
            (details.data.truncation?.truncated === true ||
              details.data.fullOutputPath !== undefined ||
              details.data.matchLimitReached !== undefined ||
              details.data.linesTruncated === true)
          );
        const args: unknown = context.args;
        if (name === "bash") {
          const invocation = originalArgs.safeParse(args);
          const usage = options.isPartial
            ? undefined
            : estimateShellUsage(
                context.displayToolName ?? name,
                invocation.success ? (invocation.data.invocationArgs ?? args) : args,
                result,
              );
          const failed = !options.isPartial && (context.isError || result.isError === true);

          return render(result, options, theme, {
            ...context,
            separateShellExit: true,
            renderShellOutput(output, timerText, exitCode) {
              const styled = eligible
                ? highlightSearchOutput(
                    name,
                    args,
                    output,
                    highlight,
                    nativeShellSyntax(args, block.text, output, syntax),
                    theme,
                    !options.expanded,
                  )
                : output;
              const originalRows = output.split("\n");
              const displayedRows = styled.split("\n");
              const nativeRows = shellStyleRows(
                output,
                block?.type === "text" ? block.text : "",
                details.success ? details.data.shellStyles : undefined,
                theme,
                options.isPartial
                  ? "toolPendingBg"
                  : context.isError || result.isError === true
                    ? "toolErrorBg"
                    : "toolSuccessBg",
                options.expanded ? undefined : displayedRows,
              );
              const source = displayedRows
                .map(
                  (line, row) =>
                    nativeRows.get(row) ??
                    (line !== "" && line === originalRows[row]
                      ? theme.fg("toolOutput", line)
                      : line),
                )
                .join("\n");

              return shellOutputPreview(source, theme, {
                expanded: options.expanded,
                tokens: !usage ? undefined : usage.call + usage.result,
                elapsed: shellElapsed(timerText, context.durationMs, context.state),
                failed,
                exitCode,
                header: context.state.shellHeader,
              });
            },
          });
        }

        const fallback = () =>
          render(
            result,
            options,
            theme,
            context.lastComponent && painted.has(context.lastComponent)
              ? { ...context, lastComponent: undefined }
              : context,
          );
        if (!eligible) {
          return fallback();
        }

        const highlighted = highlightSearchOutput(
          name,
          args,
          block.text,
          highlight,
          syntax,
          theme,
          !options.expanded,
        );
        if (highlighted === block.text) {
          return fallback();
        }

        const component: Component = {
          invalidate() {},
          render(width) {
            const rows = wrapTextWithAnsi(highlighted.trimEnd(), Math.max(1, width));
            if (options.expanded || rows.length <= 15) {
              return ["", ...rows];
            }

            const hint = truncateToWidth(
              theme.fg("muted", `... (${(rows.length - 15).toString()} more lines,`) +
                ` ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
              width,
            );
            return ["", ...rows.slice(0, 15), hint];
          },
        };
        painted.add(component);
        return component;
      },
    };
  });
}
