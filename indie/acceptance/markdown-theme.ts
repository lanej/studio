import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { foregroundAnsi, parseColor, type TerminalColorMode } from "@earendil-works/pi-tui";
import { z } from "zod";
import { run } from "../process.ts";
import {
  fixtureHome,
  outputArgument,
  PiTerminal,
  readJson,
  root,
  seedSession,
  temporary,
  writeJson,
} from "./pi-terminal-fixture.ts";
import { TerminalScreen, type TerminalCell } from "./terminal-screen.ts";

const fixturePath = join(root, "acceptance/fixtures/markdown-theme.md");
const codePath = join(root, "acceptance/fixtures/coding-theme.ts.txt");
const symbols = join(root, "acceptance/fixtures/symbols.woff2");
const identities = join(root, "acceptance/fixtures/identity-glyphs.ttf");
export const theme = join(root, "resources/sage-midnight.json");
const colors = {
  heading: "#ACC8B7",
  text: "#D7DFD9",
  link: "#95B5D3",
  destination: "#A3B1A7",
  code: "#B7CB91",
  list: "#E8C88B",
  interpolation: "#E8C88B",
  escape: "#E8C88B",
  quote: "#9CAB9F",
  number: "#C4B2D9",
  surface: "#0D1513",
  tableHeader: "#DDA783",
  keyword: "#ACC8B7",
  exit: "#DDA783",
  function: "#8CC5CC",
  type: "#B7BDE3",
  true: "#95B5D3",
  false: "#C4B2D9",
  null: "#D89DAE",
  comment: "#9CAB9F",
  member: "#8FB9A8",
} as const;

type Role = keyof typeof colors;

type Attributes = Partial<Pick<TerminalCell, "fg" | "bg" | "bold" | "italic" | "underline">>;

export async function digest(path: string): Promise<string> {
  return Bun.CryptoHasher.hash("sha256", await Bun.file(path).bytes(), "hex");
}

export async function artifactDigests(output: string) {
  const entries = await readdir(output, { withFileTypes: true });

  return Object.fromEntries(
    await Promise.all(
      entries
        .filter((entry) => entry.isFile() && entry.name !== "manifest.json")
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(async ({ name }) => [name, await digest(join(output, name))] as const),
    ),
  );
}

const hostColorVariables = new Set([
  "TERM_PROGRAM",
  "TERMINAL_EMULATOR",
  "KITTY_WINDOW_ID",
  "WEZTERM_PANE",
  "TMUX",
  "ITERM_SESSION_ID",
  "WT_SESSION",
  "GHOSTTY_RESOURCES_DIR",
  "ALACRITTY_WINDOW_ID",
  "WARP_SESSION_ID",
  "WARP_TERMINAL_SESSION_UUID",
  "NO_COLOR",
  "FORCE_COLOR",
]);

export async function sageFixture(home: string, mode: TerminalColorMode = "truecolor") {
  const { project, agent, env } = await fixtureHome(home, { agentName: "agent" });
  const settings = join(agent, "settings.json");
  await writeJson(settings, {
    ...z.record(z.string(), z.unknown()).parse(await readJson(settings)),
    theme: "sage-midnight",
    quietStartup: true,
    retry: { enabled: false, maxRetries: 0 },
  });

  return {
    project,
    agent,
    env: {
      ...Object.fromEntries(Object.entries(env).filter(([name]) => !hostColorVariables.has(name))),
      LANG: "C.UTF-8",
      COLORTERM: mode === "truecolor" ? "truecolor" : "",
    },
  };
}

async function terminalColors(mode: TerminalColorMode): Promise<Map<string, string>> {
  const screen = new TerminalScreen(1, 1);
  try {
    const expected = new Map<string, string>();
    for (const [role, color] of Object.entries(colors)) {
      screen.reset();
      await screen.feed(`${foregroundAnsi(parseColor(color), mode)}x`);
      expected.set(role, screen.cell(0, 0).fg);
    }
    return expected;
  } finally {
    screen.dispose();
  }
}

export async function captureSage(
  terminal: PiTerminal,
  output: string,
  name: string,
): Promise<void> {
  await terminal.screen.settled();
  const screen = terminal.screen;
  const grid = Array.from({ length: screen.rows }, (_, y) =>
    Array.from({ length: screen.columns }, (_, x) => screen.cell(y, x)),
  );
  await Promise.all([
    writeJson(join(output, `${name}.grid.json`), grid),
    writeFile(join(output, `${name}.ansi`), terminal.raw),
    writeFile(join(output, `${name}.txt`), `${terminal.text()}\n`),
    screen.writePng(join(output, `${name}.png`), { cellWidth: 10, cellHeight: 23 }),
  ]);
  for (const text of [
    "Failed to load",
    "Error loading",
    "Cannot load",
    "Warning: Extension package",
    "Traceback",
    "error: Failed to listen",
  ]) {
    assert(!terminal.raw.includes(text), `Unexpected native diagnostic: ${text}`);
  }
}

function cellChecker(terminal: PiTerminal, expected: Map<string, string>) {
  const checks: object[] = [];
  const accents = new Set<number>();
  const check = (anchor: string, token = anchor, role?: Role, attrs: Attributes = {}) => {
    const rows = terminal.screen.display.flatMap((line, y) =>
      line.includes(anchor) ? [{ y, x: line.indexOf(anchor) }] : [],
    );
    const [location] = rows;
    assert(
      rows.length === 1 && location !== undefined,
      `Expected one ${anchor} in native output\n${terminal.text()}`,
    );
    const columns: number[] = [];
    for (
      let start = anchor.indexOf(token);
      start !== -1;
      start = anchor.indexOf(token, start + token.length)
    ) {
      for (const [offset, char] of Array.from(token).entries()) {
        if (char.trim() !== "") {
          columns.push(location.x + start + offset);
        }
      }
    }
    const fg = role === undefined ? undefined : expected.get(role);
    if (role === "interpolation" || role === "escape") {
      for (const x of columns) {
        accents.add(location.y * terminal.screen.columns + x);
      }
    }

    const desired = { ...attrs, ...(fg === undefined ? {} : { fg }) };
    const actual = columns.map((x) => {
      const cell = terminal.screen.cell(location.y, x);

      return Object.fromEntries(
        Object.entries(desired).map(([field]) => {
          const key = z.enum(["fg", "bg", "bold", "italic", "underline"]).parse(field);
          return [field, cell[key]];
        }),
      );
    });
    assert(actual.length > 0, `No ${token} cells at ${anchor}`);
    for (const values of actual) {
      assert.deepEqual(values, desired, `${anchor}: ${token}`);
    }
    checks.push({
      anchor,
      token,
      row: location.y,
      columns,
      expected: desired,
      actual,
      passed: true,
    });
  };
  return { checks, check, accents };
}

function auditMarkdown(terminal: PiTerminal, expected: Map<string, string>) {
  const { checks, check } = cellChecker(terminal, expected);
  for (const heading of ["Service architecture", "Release checklist"]) {
    check(heading, heading, "heading", { bold: true, bg: "default" });
  }
  check("Separate policy from mechanism.", undefined, undefined, { fg: "default" });
  check("Decision:", undefined, undefined, { fg: "default", bold: true });
  check("runbook", undefined, "link", { underline: true });
  check("https://example.com/docs", undefined, "destination", { underline: false });
  check("retry_budget", undefined, "code");
  check("context", undefined, undefined, { italic: true });
  check("- Verify the release inputs.", "-", "list");
  check("Implementation details may change.", undefined, "quote", { italic: true });
  check("local retries = 3", "local", "keyword", { bold: false });
  check("local retries = 3", "retries", "text");
  check("local retries = 3", "3", "number");
  check("return retries", "return", "exit", { bold: false });
  check("return retries", "retries", "text", { bold: false });
  for (const item of ["Service", "Evidence"]) {
    check("│ Service │ Evidence │", item, "tableHeader", { bold: true, bg: "default" });
  }
  check("│ Service │ Evidence │", "│", undefined, { fg: "default", bold: false, bg: "default" });
  for (const item of ["API", "Current", "│"]) {
    check("│ API     │ Current  │", item, undefined, { fg: "default", bold: false, bg: "default" });
  }
  for (const border of [
    "┌─────────┬──────────┐",
    "├─────────┼──────────┤",
    "└─────────┴──────────┘",
  ]) {
    check(border, undefined, undefined, { fg: "default", bold: false, bg: "default" });
  }
  for (const anchor of [
    "Keep the runtime independent.",
    "Configure",
    "Retain",
    "Service",
    "Evidence",
    "API",
    "Current",
    "return retries",
  ]) {
    assert(terminal.text().includes(anchor), anchor);
  }
  return checks;
}

function auditCode(terminal: PiTerminal, expected: Map<string, string>) {
  const { checks, check, accents } = cellChecker(terminal, expected);
  const tokens: [anchor: string, token: string, role: Role][] = [
    ["// The words return, throw, and raise", "// The words return, throw, and raise", "comment"],
    ["type Result<T>", "type", "keyword"],
    ["type Result<T>", "Result", "text"],
    ["ok: true; value", "true", "true"],
    ["ok: false; reason", "false", "false"],
    ["reason: string | null", "string", "type"],
    ["reason: string | null", "null", "null"],
    ["interface Policy", "interface", "keyword"],
    ["interface Policy", "Policy", "text"],
    ["attempt: number", "number", "type"],
    ["Promise<number>", "Promise", "type"],
    ["p: Policy", "Policy", "type"],
    ["p.delay(n)", "delay", "function"],
    ["decide(", "decide", "function"],
    ["decide(", "(", "text"],
    ["try { if (n < 0)", "try", "keyword"],
    ["throw new Error", "throw", "exit"],
    ["throw new Error", "Error", "type"],
    ["catch (error)", "catch", "keyword"],
    ["catch (error) { return", "return", "exit"],
    ["finally { n += 0; }", "finally", "keyword"],
    ["finally { n += 0; }", "0", "number"],
    ["const ms = await", "await", "keyword"],
    ["if (ms > 0) return", "return", "exit"],
    ["`retry in", "`retry in", "code"],
    [`\${ms}`, "${", "interpolation"],
    [`\${ms}`, "ms", "text"],
    [`\${ms}`, "}", "interpolation"],
    ["ms`", "ms`", "code"],
    ["yield", "yield", "keyword"],
    ["break", "break", "keyword"],
    ["continue", "continue", "keyword"],
    ["return:", "return", "member"],
    ["throw:", "throw", "member"],
    ['"raise"', '"raise"', "code"],
    ['"return"', '"return"', "code"],
    ["labels.throw", "throw", "text"],
    ['"retry\\n"', '"retry', "code"],
    ['"retry\\n"', "\\n", "escape"],
  ];
  for (const [anchor, token, role] of tokens) {
    check(anchor, token, role, { bold: false, italic: false, underline: false });
  }
  const display = terminal.screen.display;
  const first = display.findIndex((row) => row.includes("// The words"));
  const last = display.findIndex((row) => row.includes("const note"));
  assert(first >= 0 && last >= first, terminal.text());
  for (let row = first; row <= last; row++) {
    for (let col = 0; col < terminal.screen.columns; col++) {
      const cell = terminal.screen.cell(row, col);
      assert.equal(
        cell.fg === expected.get("escape"),
        accents.has(row * terminal.screen.columns + col),
        JSON.stringify({ row, col, cell }),
      );
      assert(!cell.bold && !cell.italic, JSON.stringify({ row, col, cell }));
    }
  }
  return checks;
}

async function checkMarkdown(output: string): Promise<void> {
  await mkdir(output, { recursive: true });
  const coding = await readFile(codePath, "utf8");
  const markdown = await readFile(fixturePath, "utf8");
  const captures: object[] = [];
  for (const [kind, fixture, auditor, first, last] of [
    ["markdown", markdown, auditMarkdown, "Service architecture", "return retries"],
    [
      "code",
      `\`\`\`typescript\n${coding}\`\`\`\n`,
      auditCode,
      "// The words return, throw",
      "const note",
    ],
  ] as const) {
    for (const mode of ["truecolor", "256color"] as const) {
      const home = await temporary(`studio-${kind}-`);
      try {
        const { project, env } = await sageFixture(home, mode);
        const session = (
          await seedSession(
            `
import { SessionManager } from "@earendil-works/pi-coding-agent";
const [project, fixture] = process.argv.slice(1);
const s = SessionManager.create(project);
s.appendMessage({role:"user",content:"Review the shared fixture.",timestamp:Date.now()});
s.appendMessage({role:"assistant",content:[{type:"text",text:fixture}],api:"openai-completions",provider:"fixture",model:"tiny",
  usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:"stop",timestamp:Date.now()});
console.log(s.getSessionFile());
`,
            env,
            [project, fixture],
          )
        ).trim();
        const expected = await terminalColors(mode);
        const terminal = new PiTerminal({
          project,
          env,
          output,
          session,
          mode: "regular",
          columns: 100,
          rows: 44,
        });
        try {
          for (const columns of [100, 60]) {
            if (terminal.screen.columns !== columns) {
              await terminal.resize(columns, 44);
            }

            await terminal.contains(first);
            await terminal.contains(last);
            await terminal.pump(300);
            const name = `sage-${kind}-${mode}-${String(columns)}`;
            await captureSage(terminal, output, name);
            const checks = auditor(terminal, expected);
            await writeJson(join(output, `${name}.audit.json`), checks);
            captures.push({
              name,
              fixture: kind,
              mode,
              columns,
              rows: 44,
              checks: checks.length,
              passed: true,
            });
          }
        } finally {
          await terminal.close();
        }
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    }
  }
  const manifest = z
    .object({
      dependencies: z.record(z.string(), z.string()).optional(),
      devDependencies: z.record(z.string(), z.string()),
    })
    .parse(await readJson(join(root, "package.json")));
  const version =
    manifest.devDependencies["@earendil-works/pi-coding-agent"] ??
    manifest.dependencies?.["@earendil-works/pi-coding-agent"];
  await writeJson(join(output, "manifest.json"), {
    nativePi: true,
    launcher: "scripts/indie lead",
    externalInference: false,
    commit: (await run("git", ["rev-parse", "HEAD"], { cwd: root })).trim(),
    fixtureSha256: await digest(fixturePath),
    codingFixtureSha256: await digest(codePath),
    themeSha256: await digest(theme),
    symbolFontSha256: await digest(symbols),
    symbolRenderFontSha256: await digest(join(root, "acceptance/fixtures/symbols.ttf")),
    identityGlyphsFontSha256: await digest(identities),
    acceptanceSha256: await digest(import.meta.path),
    captures,
    artifacts: await artifactDigests(output),
    terminalDefaults: { foreground: colors.text, background: colors.surface },
    limitations: [
      `Pi ${version ?? "unknown"} uses body-colored bold; its theme has no independent strong foreground slot.`,
      "Unscoped custom type names stay neutral; generic title scopes in return annotations retain native function coloring.",
    ],
  });
  console.log(
    "Native Studio Sage Markdown and code passed both terminal depths, wide and narrow frames, semantic colors, and typography.",
  );
}

if (import.meta.main) {
  await checkMarkdown(resolve(outputArgument() ?? join(root, ".aot/markdown-theme")));
}
