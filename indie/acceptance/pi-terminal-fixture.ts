import sage from "../resources/sage-midnight.json" with { type: "json" };
import sageUI from "../resources/sage-terminal-ui.json" with { type: "json" };
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { run } from "../process.ts";
import { sageCaptureTheme } from "./capture-theme.ts";
import { NativePty } from "./native-pty.ts";
import { TerminalScreen } from "./terminal-screen.ts";

export const root = fileURLToPath(new URL("../", import.meta.url));
const palette = z.record(z.string(), z.string()).parse(sageUI.roles);
const studioTheme = z.record(z.string(), z.string()).parse(sage.colors);

export function terminalColor(name: string): string {
  const aliases: Record<string, string> = {
    border: sage.vars.framePassiveBorder,
    "selection.bg": sage.colors.selectedBg,
  };

  return (aliases[name] ?? studioTheme[name] ?? palette[name] ?? name)
    .replace(/^#/u, "")
    .toLowerCase();
}

export function flat(text: string): string {
  return text.trim().replace(/\s+/gu, " ");
}

export function outputArgument(): string | undefined {
  return parseArgs({ options: { output: { type: "string" } } }).values.output;
}

export function temporary(prefix: string): Promise<string> {
  return mkdtemp(join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), prefix)).then(
    (path) => realpath(path),
  );
}

export function writeJson(path: string, value: unknown): Promise<void> {
  return writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function readJson(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

export function seedSession(
  source: string,
  env: NodeJS.ProcessEnv,
  args: string[] = [],
): Promise<string> {
  return run(process.execPath, ["--no-env-file", "-e", source, ...args], {
    cwd: root,
    env,
    timeout: 30_000,
  });
}

export async function configurePi(
  env: NodeJS.ProcessEnv,
  agent: string,
  packageRoot = root,
): Promise<void> {
  await run(
    process.execPath,
    [
      "--no-env-file",
      `--config=${join(packageRoot, "resources/bunfig.toml")}`,
      join(packageRoot, "scripts/configure.ts"),
      packageRoot,
      agent,
    ],
    { cwd: root, env, timeout: 30_000 },
  );
}

export async function fixtureHome(
  home: string,
  options: {
    projectName?: string;
    agentName?: string;
    packageRoot?: string;
    port?: number;
    config?: unknown;
    models?: { id: string; name?: string }[];
  } = {},
) {
  const agent = join(home, options.agentName ?? ".pi/agent");
  const project = join(home, options.projectName ?? "project");
  const state = join(home, "state");
  await mkdir(agent, { recursive: true });
  await mkdir(project);
  await run("git", ["init", "--initial-branch=main", project], { timeout: 30_000 });
  await writeJson(join(home, "config.json"), options.config ?? {});
  await writeJson(join(agent, "models.json"), {
    providers: {
      fixture: {
        baseUrl: `http://127.0.0.1:${String(options.port ?? 9)}/v1`,
        api: "openai-completions",
        apiKey: "fixture",
        models: options.models ?? [{ id: "tiny" }],
      },
    },
  });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    PI_CODING_AGENT_DIR: agent,
    STUDIO_CONFIG: join(home, "config.json"),
    STUDIO_STATE_DIR: state,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    PI_TELEMETRY: "0",
    PI_SKIP_VERSION_CHECK: "1",
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  };
  await configurePi(env, agent, options.packageRoot);
  return { agent, project, state, env };
}

export async function addExtension(agent: string, extension: string): Promise<void> {
  const settingsPath = join(agent, "settings.json");
  const settings = z
    .object({ extensions: z.array(z.string()).default([]) })
    .loose()
    .parse(await readJson(settingsPath));
  await writeJson(settingsPath, { ...settings, extensions: [...settings.extensions, extension] });
}

export const completionSchema = z.object({
  model: z.string().optional(),
  messages: z.array(
    z.object({
      role: z.string(),
      content: z
        .union([z.string(), z.array(z.object({ text: z.string().optional() })), z.null()])
        .optional(),
      tool_calls: z
        .array(z.object({ id: z.string(), function: z.object({ name: z.string() }) }))
        .optional(),
      tool_call_id: z.string().optional(),
    }),
  ),
  tools: z.array(z.object({ function: z.object({ name: z.string() }) })).optional(),
});

export type Completion = z.infer<typeof completionSchema>;

export type CompletionMessage = Completion["messages"][number];

export function messageText(message: CompletionMessage): string {
  return Array.isArray(message.content)
    ? message.content.map((part) => part.text ?? "").join("")
    : (message.content ?? "");
}

export function complete(delta: object, model = "tiny", stopping = "stop"): Response {
  const chunk = {
    id: "studio-fixture",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta, finish_reason: stopping }],
  };

  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

export function tool(name: string, argumentsValue: unknown, id = name) {
  return {
    role: "assistant",
    tool_calls: [
      {
        index: 0,
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(argumentsValue) },
      },
    ],
  };
}

type TerminalOptions = {
  project: string;
  env: NodeJS.ProcessEnv;
  output?: string | undefined;
  session?: string | undefined;
  mode?: string;
  columns?: number;
  rows?: number;
  model?: string;
  launcher?: string | undefined;
  args?: string[];
};

type Frame = [top: number, bottom: number, left: number, right: number];

type Selection = [row: number, column: number, label: string];

const beginSynchronizedOutput = "\x1b[?2026h";
const endSynchronizedOutput = "\x1b[?2026l";

export class PiTerminal {
  readonly screen: TerminalScreen;
  readonly pty: NativePty;
  readonly output: string | undefined;
  #screenFailure: Error | undefined;
  #synchronizedOutput = false;
  #modePrefix = "";

  constructor(options: TerminalOptions) {
    const {
      columns = 128,
      rows = 34,
      mode = "fullscreen",
      model = "fixture/tiny",
      project,
      env,
      session,
      output,
      args = [],
    } = options;
    this.output = output;
    this.screen = new TerminalScreen(
      columns,
      rows,
      { ...sageCaptureTheme, source: "terminal-emulator" },
      (reply) => {
        this.pty.send(reply);
      },
    );
    this.pty = new NativePty(
      [
        options.launcher ?? join(root, "scripts/indie"),
        "lead",
        "--",
        "--offline",
        "--no-mcp",
        "--model",
        model,
        "--tui-mode",
        mode,
        ...(session === undefined ? [] : ["--session", session]),
        ...args,
      ],
      {
        cwd: project,
        env,
        columns,
        rows,
        onData: (data) => {
          const modes =
            this.#modePrefix +
            Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("latin1");
          const begin = modes.lastIndexOf(beginSynchronizedOutput);
          const end = modes.lastIndexOf(endSynchronizedOutput);
          if (begin !== end) {
            this.#synchronizedOutput = begin > end;
          }

          this.#modePrefix = modes.slice(1 - beginSynchronizedOutput.length);
          this.screen.feed(data).catch((cause: unknown) => {
            this.#screenFailure ??= new Error("Could not reconstruct native terminal output", {
              cause,
            });
          });
        },
      },
    );
  }

  get process() {
    return this.pty.process;
  }
  get raw(): Buffer {
    return this.pty.raw;
  }

  async pump(ms = 50): Promise<void> {
    await this.pty.pump(ms);
    if (this.#screenFailure !== undefined) {
      throw this.#screenFailure;
    }

    await this.screen.settled();
  }

  text(): string {
    return this.screen.display.join("\n");
  }

  async wait(
    predicate: () => boolean | Promise<boolean>,
    description: string,
    timeout = 8_000,
  ): Promise<void> {
    const deadline = performance.now() + timeout;
    do {
      await this.pump();
      if (!this.#synchronizedOutput && (await predicate())) {
        return;
      }
    } while (
      performance.now() < deadline &&
      this.process.exitCode === null &&
      this.process.signalCode === null
    );
    await this.capture("failure").catch((error: unknown) => {
      console.error("Could not retain terminal evidence", error);
    });
    assert.fail(`${description}\n${this.text()}`);
  }

  contains(text: string): Promise<void> {
    return this.wait(() => flat(this.text()).includes(text), `Missing ${JSON.stringify(text)}`);
  }

  async send(text: string): Promise<void> {
    this.pty.send(text);
    await this.pump();
  }

  async keys(keys: Iterable<string>): Promise<void> {
    for (const key of keys) {
      await this.send(key);
    }
  }

  async resize(columns: number, rows: number): Promise<void> {
    await this.screen.settled();
    this.screen.resize(columns, rows);
    this.pty.resize(columns, rows);
    await this.pump(300);
  }

  async capture(name: string, rows?: { firstRow: number; lastRow: number }): Promise<void> {
    if (this.output === undefined) {
      return;
    }

    await this.screen.settled();
    await mkdir(this.output, { recursive: true });
    const prefix = join(this.output, `${name}-${String(this.screen.columns)}`);
    await Promise.all([
      writeFile(`${prefix}.txt`, `${this.text()}\n`),
      writeFile(`${prefix}.ansi`, this.raw),
      this.screen.writePng(`${prefix}.png`, rows),
    ]);
  }

  close(): Promise<void> {
    return this.pty.close();
  }

  findAttachedFrame(title?: string): Frame | undefined {
    for (let top = this.screen.rows - 1; top >= 0; top--) {
      const header = this.screen.rowText(top);
      if (!header.startsWith("╭") || (title !== undefined && !header.includes(title))) {
        continue;
      }

      const right = this.screen.findText(top, "╮")[0]?.[0];
      if (right === undefined) {
        continue;
      }

      for (let bottom = top + 1; bottom < this.screen.rows; bottom++) {
        if (
          this.screen.cell(bottom, 0).data === "╰" &&
          this.screen.cell(bottom, right).data === "╯"
        ) {
          return [top, bottom, 0, right];
        }

        if (this.screen.cell(bottom, 0).data !== "│") {
          break;
        }
      }
    }
    return undefined;
  }

  inspectorLines(): string[] {
    const frame = this.findAttachedFrame();
    if (frame === undefined) {
      return [];
    }

    const [top, bottom, left, right] = frame;

    return Array.from({ length: bottom - top - 1 }, (_, row) =>
      this.screen.rowText(top + 1 + row, left + 1, right),
    );
  }

  async inspectorContains(text: string): Promise<void> {
    await this.wait(
      () => flat(this.inspectorLines().join(" ")).includes(text),
      `Missing ${JSON.stringify(text)} in the inspector`,
    );
  }

  async selectInspectorAction(label: string): Promise<void> {
    const selected = () =>
      this.inspectorLines()
        .map((row) => row.slice(row.lastIndexOf("│") + 1).trim())
        .find((detail) => detail.startsWith("› "))
        ?.slice(2);
    for (let count = 0; count < 32; count++) {
      const previous = selected();
      if (previous?.startsWith(label) === true) {
        return;
      }

      await this.send("\t");
      await this.wait(
        () => selected() !== undefined && selected() !== previous,
        "Tab did not advance the inspector action",
      );
    }
    assert.fail(`Missing inspector action ${JSON.stringify(label)}\n${this.text()}`);
  }

  attachedInspector(title: string, footer?: string): string[] {
    const frame = this.findAttachedFrame(title);
    assert(frame !== undefined, this.text());
    const [top, bottom, left, right] = frame;
    const lines = Array.from({ length: bottom - top + 1 }, (_, row) =>
      this.screen.rowText(top + row, left + 1, right),
    );
    assert(
      (footer === undefined ? ["Esc close", "? keys"] : [footer]).some(
        (hint) => lines.at(-2)?.includes(hint) === true,
      ),
      this.text(),
    );
    assert(
      Array.from({ length: bottom - top - 1 }, (_, row) => top + 1 + row).every(
        (row) =>
          this.screen.cell(row, left).data === "│" && this.screen.cell(row, right).data === "│",
      ),
      this.text(),
    );
    this.assertStyledText("╭", { fg: "border", lines: [top] });
    this.assertStyledText("╰", { fg: "border", lines: [bottom] });
    return lines;
  }

  assertStyledText(
    text: string,
    { fg, bg, bold, lines }: { fg?: string; bg?: string; bold?: boolean; lines?: number[] } = {},
  ): void {
    const color = (name: string | undefined) =>
      name === undefined ? undefined : terminalColor(name);
    const expectedFg = color(fg);
    const expectedBg = color(bg);
    const display = this.screen.display;
    for (const y of lines ?? display.keys()) {
      for (const [first, end] of this.screen.findText(y, text)) {
        const cells = Array.from({ length: end - first }, (_, i) => this.screen.cell(y, first + i));
        if (
          cells.every(
            (cell) =>
              (expectedFg === undefined || cell.fg.toLowerCase() === expectedFg) &&
              (expectedBg === undefined || cell.bg.toLowerCase() === expectedBg) &&
              (bold === undefined || cell.bold === bold),
          )
        ) {
          return;
        }
      }
    }
    assert.fail(
      `Missing ${JSON.stringify(text)} with fg=${fg ?? "*"} bg=${bg ?? "*"} bold=${String(bold ?? "*")}\n${this.text()}`,
    );
  }

  private railDivider(): number | undefined {
    const firstColumn = Math.floor(this.screen.columns / 2);
    for (let row = 0; row < this.screen.rows; row++) {
      for (const heading of ["│ Implementation", "│ Specification"]) {
        const divider = this.screen.findText(row, heading, firstColumn)[0]?.[0];
        if (divider !== undefined) {
          return divider;
        }
      }
    }
    return undefined;
  }

  railStart(): number | undefined {
    const divider = this.railDivider();
    return divider === undefined ? undefined : divider + 2;
  }

  railText(): string {
    const start = this.railStart();

    return start === undefined
      ? ""
      : Array.from({ length: this.screen.rows }, (_, row) => this.screen.rowText(row, start)).join(
          "\n",
        );
  }

  waitForRail(): Promise<void> {
    return this.wait(
      () => this.railStart() !== undefined,
      "The native console did not show a right status column",
    );
  }

  workerFrame(title: string): { rows: string[]; header: number; footer: number } {
    const width = this.railDivider() ?? this.screen.columns;
    const rows = Array.from({ length: this.screen.rows }, (_, row) =>
      this.screen.rowText(row, 0, width),
    );
    const header = rows.findIndex(
      (row) => row.includes(title) && row.startsWith("╭") && row.endsWith("╮"),
    );
    assert(header >= 0, this.text());
    const footer = rows.findIndex((row, index) => index > header && row.startsWith("╰"));
    assert(rows[footer]?.endsWith("╯") === true, this.text());
    assert(
      rows.slice(header + 1, footer).every((row) => row.startsWith("│") && row.endsWith("│")),
      this.text(),
    );
    for (const row of [header, footer]) {
      for (const corner of row === header ? ["╭", "╮"] : ["╰", "╯"]) {
        this.assertStyledText(corner, { fg: "border", lines: [row] });
      }
    }
    return { rows, header, footer };
  }

  answerDrawer(question: string, draft?: string): void {
    const { rows, header, footer } = this.workerFrame("Worker question");
    assert(header > 0 && rows.slice(0, header).some((line) => line.trim() !== ""), this.text());
    assert(
      rows.every(
        (row) =>
          !row.includes("Brief & acceptance") && !row.includes("↗ Answer operator decision"),
      ),
      this.text(),
    );
    const content = flat(
      rows
        .slice(header + 1, footer)
        .map((row) => row.slice(1, -1))
        .join(" "),
    );
    assert(content.includes(question), this.text());
    if (draft !== undefined) {
      assert(rows[footer + 1]?.startsWith("─") === true, this.text());
      assert(flat(rows.slice(footer + 2).join(" ")).startsWith(draft), this.text());
    }

    this.assertStyledText("Worker question", {
      fg: "status.warning",
      bg: "surface.raised",
      bold: true,
      lines: [header],
    });
    for (const hint of ["Enter submit", "Ctrl+Enter newline", "Esc cancel"]) {
      this.assertStyledText(hint, { fg: "muted", bg: "surface.raised", lines: [footer] });
    }
  }

  boardRows(): string[][] {
    const lines = this.inspectorLines();
    const footer = lines.findIndex((line) => line.trim() === "? keys");
    return footer < 0 ? [] : lines.slice(0, footer).map((line) => line.split("│"));
  }

  rowLabel(cell: string): string | undefined {
    const row = cell.trim().replace(/^› /u, "");
    const mark = /^(\P{L}) (.*)$/u.exec(row);
    return mark?.[2]?.split("  ")[0]?.trim().replace(/ ◆$/u, "");
  }

  boardSelection(): Selection | undefined {
    for (const [y, cells] of this.boardRows().entries()) {
      for (const [column, cell] of cells.entries()) {
        const label = this.rowLabel(cell);
        if (cell.trimStart().startsWith("› ") && label !== undefined) {
          return [y, column, label];
        }
      }
    }
    return undefined;
  }

  waitForSelection(label: string): Promise<void> {
    return this.wait(
      () => this.boardSelection()?.[2] === label,
      `The inspector did not restore its selection to ${label}`,
    );
  }

  async selectRow(label: string): Promise<void> {
    const positions = () => {
      const selected = this.boardSelection();
      if (selected === undefined) {
        return undefined;
      }

      const target = this.boardRows().findIndex((row) => {
        const cell = row[selected[1]];
        const observed = cell === undefined ? undefined : this.rowLabel(cell);
        return observed === label || observed?.startsWith(`${label} · `) === true;
      });
      return target < 0 ? undefined : { current: selected[0], target };
    };
    await this.wait(
      () => positions() !== undefined,
      `Missing ${label} in the active inspector column`,
    );
    for (let row = 0; row < this.screen.rows; row++) {
      const position = positions();
      assert(position !== undefined, this.text());
      if (position.current === position.target) {
        return;
      }

      await this.send(position.current < position.target ? "j" : "k");
      await this.wait(
        () => positions()?.current !== position.current && positions() !== undefined,
        `The selection did not move toward ${label}`,
      );
    }
    assert.fail(`Could not focus ${label}\n${this.text()}`);
  }

  async closeDetail(): Promise<void> {
    await this.contains("Esc back");
    await this.send("\x1b");
    await this.wait(
      () => this.inspectorLines().some((line) => line.trim() === "? keys"),
      "Escape did not return from the evidence detail to the board",
    );
  }
}

export function* kittyPngs(raw: Buffer): Generator<Buffer> {
  let parts: string[] = [];
  for (const command of raw.toString("latin1").split("\x1b_G").slice(1)) {
    const terminator = command.indexOf("\x1b\\");
    const separator = command.indexOf(";");
    if (separator === -1 || terminator < separator) {
      continue;
    }

    const controls = command.slice(0, separator).split(",");
    const payload = command.slice(separator + 1, terminator);
    if (!/^[A-Za-z0-9+/=]+$/u.test(payload)) {
      continue;
    }

    if (controls.includes("f=100")) {
      parts = [payload];
    } else if (parts.length > 0) {
      parts.push(payload);
    }

    if (parts.length > 0 && !controls.includes("m=1")) {
      yield Buffer.from(parts.join(""), "base64");
      parts = [];
    }
  }
}
