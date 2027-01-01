import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  complete,
  completionSchema,
  configurePi,
  PiTerminal,
  readJson,
  root,
  temporary,
  writeJson,
} from "./pi-terminal-fixture.ts";

const { values } = parseArgs({
  options: { output: { type: "string" }, columns: { type: "string" } },
});
const columns = z.coerce
  .number()
  .int()
  .positive()
  .parse(values.columns ?? 100);
const rows = 28;
const models = ["history-a", "history-b"];
const probeSchema = z.object({
  generation: z.string(),
  reason: z.string(),
  settled: z.number(),
  cycles: z.number(),
  inputs: z.number(),
  text: z.string(),
  selected: z.string().optional(),
  available: z.array(z.string()),
  scoped: z.array(z.string()),
  bindings: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
});
const settingsSchema = z.looseObject({ historyFixtureSentinel: z.string().optional() });
const output = resolve(values.output ?? ".aot/history");
await mkdir(output, { recursive: true });
await writeJson(join(output, "geometry.json"), { columns, rows });
const palette = z
  .object({
    roles: z.object({ text: z.string(), surface: z.string(), match: z.string() }),
    ansi: z.array(z.string()),
  })
  .parse(await readJson(join(root, "resources/sage-terminal-ui.json")));
const home = await temporary("studio-history-native-");
const requested: string[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(incoming) {
    const { model } = completionSchema.parse(await incoming.json());
    assert(model !== undefined && models.includes(model), `Unexpected model: ${String(model)}`);
    requested.push(model);
    return complete({ role: "assistant", content: "History fixture replied." }, model);
  },
});

try {
  const port = server.port;
  assert(port !== undefined, "The history fixture provider did not bind a loopback port");
  const agent = join(home, ".pi/agent");
  const project = join(home, "project");
  const probe = join(home, "probe.json");
  const config = join(home, "studio.json");
  await mkdir(agent, { recursive: true });
  await mkdir(project);
  await writeJson(config, { idleCompaction: { enabled: false } });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    HOME: home,
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    PI_CODING_AGENT_DIR: agent,
    STUDIO_CONFIG: config,
    STUDIO_STATE_DIR: join(home, "state"),
    STUDIO_HISTORY_PROBE: probe,
    PI_TELEMETRY: "0",
    PI_SKIP_VERSION_CHECK: "1",
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    BUN_INSTALL: process.env["BUN_INSTALL"],
    BUN_INSTALL_CACHE_DIR: process.env["BUN_INSTALL_CACHE_DIR"],
    XDG_CACHE_HOME: join(home, "xdg-cache"),
    XDG_CONFIG_HOME: join(home, "xdg-config"),
    XDG_DATA_HOME: join(home, "xdg-data"),
    XDG_STATE_HOME: join(home, "xdg-state"),
  };
  await writeJson(join(agent, "models.json"), {
    providers: {
      fixture: {
        baseUrl: `http://127.0.0.1:${String(port)}/v1`,
        api: "openai-completions",
        apiKey: "fixture",
        models: models.map((id) => ({ id })),
      },
    },
  });
  await configurePi(env, agent);
  const settingsPath = join(agent, "settings.json");
  const settings = settingsSchema.parse(await readJson(settingsPath));
  await writeJson(settingsPath, {
    ...settings,
    theme: "sage-midnight",
    enabledModels: models.map((id) => `fixture/${id}`),
    retry: { enabled: false },
    historyFixtureSentinel: "preserved",
  });
  const keybindings = join(agent, "keybindings.json");
  const launch = (cwd: string, args: string[] = []) =>
    new PiTerminal({
      project: cwd,
      env,
      output,
      columns,
      rows,
      model: "fixture/history-a",
      mode: "fullscreen",
      args: ["--extension", join(root, "acceptance/history-observer.ts"), ...args],
    });
  let terminal = launch(project);
  let raw = Buffer.alloc(0);

  async function state(): Promise<z.infer<typeof probeSchema> | undefined> {
    const snapshot = Bun.file(probe);
    if (!(await snapshot.exists())) {
      return undefined;
    }

    return probeSchema.parse(await snapshot.json());
  }

  async function observed(): Promise<z.infer<typeof probeSchema>> {
    const current = await state();
    assert(current !== undefined, "The native history observer has not published state");
    return current;
  }

  async function send(input: string): Promise<void> {
    const before = await observed();
    await terminal.send(input);
    await terminal.wait(
      async () => {
        const current = await observed();
        return current.inputs > before.inputs || current.generation !== before.generation;
      },
      `Pi did not observe input ${JSON.stringify(input)}`,
      15_000,
    );
  }

  async function capture(name: string): Promise<void> {
    await terminal.pump(150);
    await Promise.all([
      writeFile(join(output, `${name}.ansi`), Buffer.concat([raw, terminal.raw])),
      writeFile(join(output, `${name}.txt`), terminal.text()),
      writeJson(join(output, `${name}.json`), await observed()),
      terminal.screen.writePng(join(output, `${name}.png`)),
    ]);
  }

  async function submit(prompt: string): Promise<void> {
    const previous = (await observed()).settled;
    await send(prompt.includes("\n") ? `\x1b[200~${prompt}\x1b[201~\r` : `${prompt}\r`);
    await terminal.wait(
      async () => (await observed()).settled > previous,
      `Prompt did not settle: ${prompt}`,
      15_000,
    );
    assert.equal((await observed()).text, "");
  }

  async function recall(key: string, expected: string, selected: string): Promise<void> {
    const { cycles } = await observed();
    await send(key);
    await terminal.wait(
      async () => (await observed()).text === expected,
      `History did not recall ${JSON.stringify(expected)}`,
      15_000,
    );
    const current = await observed();
    assert.equal(current.selected, selected);
    assert.equal(current.cycles, cycles);
  }

  async function authoredBytes(): Promise<Buffer | undefined> {
    const file = Bun.file(keybindings);
    return (await file.exists()) ? Buffer.from(await file.bytes()) : undefined;
  }

  async function reload(authored?: Record<string, string | string[]>): Promise<Buffer | undefined> {
    if (authored === undefined) {
      await rm(keybindings, { force: true });
    } else {
      await writeJson(keybindings, authored);
    }

    const before = await authoredBytes();
    const { generation } = await observed();
    const offset = terminal.raw.length;
    await send("\x01\x0b/reload\r");
    await terminal.wait(
      async () => {
        const current = await observed();
        return current.generation !== generation && current.reason === "reload";
      },
      "Pi did not reload the session generation",
      15_000,
    );
    // Pi reloads app bindings after session_start. Verify the very next input against those fresh defaults.
    await terminal.wait(
      () => terminal.raw.subarray(offset).includes("Reloaded keybindings"),
      "Pi did not finish reloading keybindings",
      15_000,
    );
    return before;
  }

  async function unchanged(before: Buffer | undefined): Promise<void> {
    assert.deepEqual(await authoredBytes(), before);
    assert.equal(
      settingsSchema.parse(await readJson(settingsPath)).historyFixtureSentinel,
      "preserved",
    );
  }

  async function stop(): Promise<void> {
    try {
      if (terminal.process.exitCode === null && terminal.process.signalCode === null) {
        await terminal.send("\x01\x0b/quit\r");
      }
    } finally {
      await terminal.close();
    }
  }

  async function restart(cwd: string, ...args: string[]): Promise<void> {
    await stop();
    raw = Buffer.concat([raw, terminal.raw]);
    await rm(probe, { force: true });
    terminal = launch(cwd, args);
    await terminal.wait(
      async () => (await state())?.selected === "history-a",
      `Native Pi did not initialize in ${cwd}`,
      15_000,
    );
  }

  const visible = (text: string) => terminal.text().includes(text);
  const pickerLines = () => {
    const lines = terminal.screen.display;
    const divider = lines.findIndex((line) => line.trimStart().startsWith("──"));
    return divider === -1 ? lines : lines.slice(0, divider);
  };
  const pickerOpen = () =>
    pickerLines().some((row) =>
      ["→ ", "No matching prompts", "Search up to 256 characters"].some((start) =>
        row.trimStart().startsWith(start),
      ),
    );
  const pickerVisible = (text: string) => pickerLines().join("\n").includes(text);
  const composerVisible = (text: string) =>
    terminal.screen.display
      .slice(pickerLines().length + 1)
      .join("\n")
      .includes(text);

  function composerCaret(text: string): string | undefined {
    for (const [y, row] of terminal.screen.display.entries()) {
      if (row.trim() !== text) {
        continue;
      }

      for (let x = 0; x < terminal.screen.columns; x++) {
        if (terminal.screen.cell(y, x).reverse) {
          return `${String(y)}:${String(x)}`;
        }
      }
    }
    return undefined;
  }

  try {
    await terminal.wait(
      async () => (await state())?.selected === "history-a",
      "Native Pi did not select the initial model",
      15_000,
    );
    const initial = await observed();
    assert.deepEqual(initial.available.toSorted(), models);
    assert.deepEqual(initial.scoped.toSorted(), models);
    await submit("History older prompt");
    await submit("History newer prompt");
    for (const [key, expected] of [
      ["\x10", "History newer prompt"],
      ["\x10", "History older prompt"],
      ["\x0e", "History newer prompt"],
      ["\x0e", ""],
    ] as const) {
      await recall(key, expected, "history-a");
      if (expected === "History older prompt") {
        await capture("history-defaults");
      }
    }
    await send("\x0c");
    await terminal.wait(
      () => models.every((model) => terminal.text().includes(model)),
      "Pi did not show both models",
      15_000,
    );
    await capture("model-picker");
    await send("\x1b[B\r");
    await terminal.wait(
      async () => (await observed()).selected === "history-b",
      "The picker did not select the other model",
      15_000,
    );
    const prompt = "Model B selected through the picker";
    await submit(prompt);
    assert(
      models.every((model) => requested.includes(model)),
      JSON.stringify(requested),
    );

    let before = await reload();
    await recall("\x10", prompt, "history-b");
    await capture("history-after-reload");
    await send("\x01\x0b");
    await recall("\x1b[A", prompt, "history-b");
    await unchanged(before);
    await send("\x01\x0b");
    const empty = {
      "tui.editor.historyPrevious": [],
      "tui.editor.historyNext": [],
      "app.tools.expand": "alt+o",
    };
    before = await reload(empty);
    await send("\x10");
    await terminal.wait(
      async () => (await observed()).selected === "history-a",
      "Explicit empty history did not permit model cycling",
      15_000,
    );
    assert.equal((await observed()).text, "");
    const newline = { "tui.input.newLine": ["ctrl+enter", "ctrl+j"] };
    assert.deepEqual((await observed()).bindings, { ...empty, ...newline });
    await unchanged(before);

    const conflicts = {
      "app.model.cycleForward": "ctrl+p",
      "app.tools.expand": "ctrl+n",
      "app.session.new": "f5",
    };
    before = await reload(conflicts);
    await send("\x10");
    await terminal.wait(
      async () => (await observed()).selected === "history-b",
      "Pi did not honor the authored Ctrl-P model claim",
      15_000,
    );
    await send("\x0e");
    assert.equal((await observed()).text, "");
    assert.deepEqual((await observed()).bindings, { ...conflicts, ...newline });
    await unchanged(before);

    const explicit = {
      "tui.input.newLine": "shift+enter",
      "tui.editor.historyPrevious": ["ctrl+p"],
      "tui.editor.historyNext": [],
      "app.model.cycleForward": ["ctrl+p"],
      "app.tools.expand": "alt+o",
    };
    for (let repeat = 0; repeat < 2; repeat += 1) {
      before = await reload(explicit);
      await recall("\x10", prompt, "history-b");
      assert.deepEqual((await observed()).bindings, explicit);
      await unchanged(before);
      await capture("history-authored-precedence");
      await send("\x01\x0b");
    }
    before = await reload();
    await recall("\x10", prompt, "history-b");
    assert.deepEqual((await observed()).bindings, {
      ...newline,
      "tui.editor.historyPrevious": "ctrl+p",
      "tui.editor.historyNext": "ctrl+n",
    });
    await unchanged(before);
    await capture("history-restored-defaults");
    const other = join(home, "other-project");
    await mkdir(other);
    await restart(other);
    await send("Unsaved draft");
    await recall("\x10", prompt, "history-a");
    await recall("\x10", "History newer prompt", "history-a");
    await recall("\x0e", prompt, "history-a");
    await recall("\x0e", "Unsaved draft", "history-a");
    await send("\x01");
    await recall("\x10", prompt, "history-a");
    await send("\x1b[C");
    await recall("\x0e", "Unsaved draft", "history-a");
    await send("X");
    await terminal.wait(
      async () => (await observed()).text === "XUnsaved draft",
      "Ctrl-N did not restore the draft cursor",
    );
    await send("\x01\x04");
    await terminal.wait(
      async () => (await observed()).text === "Unsaved draft",
      "Could not restore the fixture draft",
    );
    await send("\x12");
    await terminal.wait(
      () => pickerOpen() && composerVisible(prompt),
      "Picker did not preview the highlighted prompt in the normal composer",
    );
    for (const absent of ["Prompt history", "ctrl+p/n move", "Prompt preview"]) {
      assert(!pickerVisible(absent), terminal.text());
    }
    await send("\x10");
    await terminal.wait(
      () => pickerVisible("→ History older prompt") && composerVisible("History older prompt"),
      "Ctrl-P did not wrap to the oldest result",
    );
    assert.equal((await observed()).text, "Unsaved draft", "Highlighting mutated the draft");
    await send("\x0e");
    await terminal.wait(() => visible(`→ ${prompt}`), "Ctrl-N did not wrap to the newest result");
    await send("\x0e");
    await terminal.wait(
      () => visible("→ History newer prompt"),
      "Ctrl-N did not move to the next result",
    );
    await capture("global-history-browse");
    await send("OLD");
    await terminal.wait(
      () => visible("No matching prompts"),
      "Uppercase query did not use smart case",
    );
    await send("\x15");
    await send(`${"a".repeat(257)}tail`);
    await terminal.wait(
      () => visible("Search up to 256 characters"),
      "Oversized query was accepted",
    );
    assert(pickerVisible("tail"), "Long filters must scroll to the active end");
    await send("\x1b");
    await terminal.wait(
      async () => !pickerOpen() && (await observed()).text === "Unsaved draft",
      "Cancel lost the draft",
    );
    await send("X");
    await terminal.wait(
      async () => (await observed()).text === "XUnsaved draft",
      "Cancel lost the draft cursor",
    );

    const requestsBeforeRecall = requested.length;
    await send("\x12");
    await terminal.wait(() => pickerOpen(), "Did not reopen the history picker");
    await send("^History !newer");
    await terminal.wait(
      () => pickerVisible("History older prompt") && !pickerVisible("History newer prompt"),
      "fzf prefix and exclusion did not narrow shared history",
    );
    await send("\x15");
    await terminal.wait(
      () => pickerVisible("History newer prompt"),
      "Could not clear the fzf filter",
    );
    const pasteStart = terminal.raw.length;
    await send("\x1b[200~\x1b[38;5;123mhist oldpr\x1b[0m\x1b[201~");
    await terminal.wait(
      () => pickerVisible("History older prompt") && !pickerVisible("History newer prompt"),
      "Noncontiguous fuzzy match failed",
    );
    const matchRow = terminal.screen.display.findIndex((row) =>
      row.includes("→ History older prompt"),
    );
    const matchColumn = terminal.screen.display[matchRow]?.indexOf("History");
    assert(matchColumn !== undefined && matchColumn >= 0);
    assert.equal(
      terminal.screen.cell(matchRow, matchColumn).fg,
      palette.roles.match.slice(1).toLowerCase(),
    );
    await terminal.wait(
      () => composerCaret("History older prompt") !== undefined,
      "The composer did not own the caret",
    );
    const caret = composerCaret("History older prompt");
    assert(pickerVisible("/ hist oldpr"));
    assert(
      !terminal.raw.subarray(pasteStart).includes("\x1b[38;5;123m"),
      "Pasted formatting leaked to the terminal",
    );
    await capture("global-history-search");
    await send("\r");
    await terminal.wait(
      async () => !pickerOpen() && (await observed()).text === "History older prompt",
      "Confirm did not recall into the composer",
    );
    await terminal.wait(
      () => composerCaret("History older prompt") === caret,
      "Confirm moved the caret",
    );
    await capture("global-history-confirmed");
    await send(" edited");
    await terminal.wait(
      async () => (await observed()).text === "History older prompt edited",
      "Typing did not edit the recalled prompt",
    );
    assert.equal(requested.length, requestsBeforeRecall);

    await send("\x12");
    await terminal.wait(() => pickerOpen(), "Did not open the picker for immediate confirmation");
    await send("^History\x1b[B\r");
    await terminal.wait(
      async () => !pickerOpen() && (await observed()).text === "History older prompt",
      "Navigation and confirmation in the same input burst did not apply to the current query",
    );
    await send("\x12");
    await terminal.wait(
      () => pickerOpen(),
      "Did not open the picker for confirmation before navigation",
    );
    await send("^History\r\x1b[B");
    await terminal.wait(
      async () => !pickerOpen() && (await observed()).text === "History newer prompt",
      "Navigation after confirmation changed the accepted prompt",
    );
    assert.equal(requested.length, requestsBeforeRecall);

    await send("\x01\x0b");
    const longLine = `Second line is preserved ${"and stays on one physical row ".repeat(2)}far-right marker`;
    const crossProjectPrompt = [
      "Other project newest prompt 🧑‍💻",
      longLine,
      ...Array.from({ length: 12 }, (_, index) => `Original line ${String(index + 3)}`),
      "The last line",
    ].join("\n");
    await submit(crossProjectPrompt);
    await restart(project);
    const unicodeSearchStart = terminal.raw.length;
    await send("/history 🧑\r");
    const matchRgb = Array.from(Buffer.from(palette.roles.match.slice(1), "hex")).join(";");
    const styledGrapheme = new RegExp(
      String.raw`\u001b\[38;2;${matchRgb}m(?:\u001b\[[0-9;]*m)*🧑‍💻`,
      "u",
    );
    await terminal.wait(
      () => styledGrapheme.test(terminal.raw.subarray(unicodeSearchStart).toString("utf8")),
      "A partial Unicode match did not highlight the full grapheme in the terminal",
    );
    await send("\x1b");
    await terminal.wait(() => !pickerOpen(), "Could not dismiss the Unicode search");
    await send("/history oth newest\r");
    await terminal.wait(
      () => pickerOpen() && visible("Other project newest prompt"),
      "History did not find the multiline prompt across projects",
    );
    await terminal.wait(
      () => pickerVisible("Prompt preview") && pickerVisible("Second line is preserved"),
      "Multiline prompt did not preview automatically",
    );
    for (const absent of ["ctrl+j/k scroll", "alt+←/→ pan", "far-right marker"]) {
      assert(!pickerVisible(absent), terminal.text());
    }
    assert(
      !terminal.screen.display.some((row) => row.includes("│ Prompt preview")),
      "Long preview needs the full width",
    );
    await capture("global-history-preview");
    for (let i = 0; i < 3; i++) {
      await send("\x1b[1;3C");
    }
    await terminal.wait(
      () => pickerVisible("far-right marker") && pickerVisible("Original line 3"),
      "Alt-Right did not reveal line end beside short lines",
    );
    await capture("global-history-panned");
    for (let i = 0; i < 3; i++) {
      await send("\x1b[1;3D");
    }
    await terminal.wait(
      () => pickerVisible("Second line is preserved") && !pickerVisible("far-right marker"),
      "Alt-Left did not return to line start",
    );
    for (let i = 0; i < 12; i++) {
      await send("\n");
    }
    await terminal.wait(
      () => pickerVisible("Prompt preview") && pickerVisible("The last line"),
      "Ctrl-J did not scroll the original lines",
    );
    for (let i = 0; i < 12; i++) {
      await send("\x0b");
    }
    await terminal.wait(
      () => pickerVisible("Second line is preserved") && !pickerVisible("The last line"),
      "Ctrl-K did not scroll back",
    );
    await terminal.resize(160, rows);
    await terminal.wait(
      () => pickerVisible("─ Prompt preview") && pickerVisible(longLine),
      "Live resize did not fit the whole line in the preview",
    );
    await capture("global-history-wide");
    await terminal.resize(columns, rows);
    await terminal.wait(
      () =>
        pickerVisible("─ Prompt preview") &&
        pickerVisible("Second line is preserved") &&
        !pickerVisible("far-right marker"),
      "Live shrink lost the panned preview",
    );
    await send("\x1f");
    await terminal.wait(
      () => !pickerVisible("Prompt preview"),
      "Legacy Ctrl-/ did not hide preview",
    );
    await send("\x1b");
    await terminal.wait(
      async () => !pickerOpen() && (await observed()).text === "",
      "Closing the picker lost the empty composer",
    );
    await recall("\x10", crossProjectPrompt, "history-a");
    await recall("\x0e", "", "history-a");
    await send("/history his oldpr\r");
    await terminal.wait(
      () => pickerOpen() && visible("History older prompt"),
      "Slash command did not search history",
    );
    await send("\r");
    await terminal.wait(
      async () => (await observed()).text === "History older prompt",
      "Slash command did not recall the prompt",
    );

    before = await reload({ "tui.select.confirm": "ctrl+j" });
    await send("/history oth newest\r");
    await terminal.wait(
      () => pickerVisible("Prompt preview"),
      "Authored confirm key prevented automatic preview",
    );
    await send("\n");
    await terminal.wait(
      async () => !pickerOpen() && (await observed()).text === crossProjectPrompt,
      "Authored Ctrl-J scrolled instead of confirming",
    );
    await unchanged(before);
    await send("\x03");
    await terminal.wait(
      async () => (await observed()).text === "",
      "Could not clear the recalled multiline prompt",
    );
    before = await reload({ "tui.editor.deleteWordBackward": "ctrl+r" });
    await send("Retain only");
    await send("\x12");
    assert.equal((await observed()).text, "Retain ");
    assert(!pickerOpen());
    await unchanged(before);

    await send("\x03");
    await terminal.wait(
      async () => (await observed()).text === "",
      "Could not clear the draft before reloading",
    );
    await writeJson(config, {
      idleCompaction: { enabled: false },
      keybindings: { history: { togglePreview: ["ctrl+m", "f4"] } },
    });
    await send("/reload\r");
    await terminal.contains("Reloaded");
    await send("/history oth newest\r");
    await terminal.wait(
      () => pickerVisible("F4 hide"),
      "The remapped history preview did not show the new binding",
    );
    assert(
      !pickerVisible("Ctrl+M"),
      "The history preview advertised a key that Pi treats as Enter",
    );
    await send("\x1bOS");
    await terminal.wait(
      () => !pickerVisible("Prompt preview"),
      "F4 did not toggle the configured history preview",
    );
    await send("\x1b");
    await terminal.wait(() => !pickerOpen(), "The remapped history search did not close");

    await rm(keybindings, { force: true });
    env["STUDIO_HISTORY_SHORTCUT_FIXTURE"] = "1";
    await restart(other);
    await send("\x12");
    await terminal.wait(
      async () => (await observed()).text === "Extension shortcut handled",
      "The extension lost Ctrl+R",
    );
    delete env["STUDIO_HISTORY_SHORTCUT_FIXTURE"];
    await restart(other, "--no-session");
    const draft = "## Private draft\n\n- **Check** `config.ts`\n- Run tests";
    const previous = requested.length;
    for (const input of [
      "## Private draft",
      "\x1b[13;5u",
      "\n",
      "\x1b[200~- **Check** `config.ts`\n- Run tests\x1b[201~",
    ]) {
      await send(input);
    }
    await terminal.wait(
      async () => (await observed()).text === draft,
      "Line breaks or paste changed the draft",
    );
    assert.equal(requested.length, previous, "A newline submitted the draft");
    const heading = terminal.screen.display.findIndex((line) => line.trim() === "## Private draft");
    assert(heading >= 0 && terminal.screen.cell(heading, 1).bold, terminal.text());
    assert(terminal.screen.cell(heading + 2, 5).bold, terminal.text());
    await capture("multiline-markdown");
    const { settled } = await observed();
    await send("\r");
    await terminal.wait(
      async () => (await observed()).settled > settled,
      "Enter did not submit the draft",
    );
    assert.equal(requested.length, previous + 1);
    await recall("\x10", draft, "history-a");
    using database = new Database(join(agent, "studio-prompt-history.sqlite"), { readonly: true });
    const recorded = database
      .query<{ prompt: string }, []>("SELECT prompt FROM prompts ORDER BY id DESC")
      .all()
      .map(({ prompt: text }) => text);
    assert.deepEqual(recorded, [
      crossProjectPrompt,
      prompt,
      "History newer prompt",
      "History older prompt",
    ]);
    await writeJson(join(output, "result.json"), {
      passed: true,
      modelsRequested: requested,
      available: initial.available,
      reloads: 8,
      globalHistory: true,
    });
    console.log(
      "Native Pi history passed across projects and restarts, including fuzzy recall, draft restoration, private sessions, and authored bindings.",
    );
  } finally {
    try {
      await writeFile(join(output, "transcript.ansi"), Buffer.concat([raw, terminal.raw]));
    } finally {
      await stop();
    }
  }
} finally {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
