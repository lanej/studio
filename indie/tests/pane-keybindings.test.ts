import { Key } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { configSchema, exampleConfig, loadConfig } from "../config.ts";
import { paneKeybindingsSchema } from "../pane-keybindings-config.ts";
import {
  defaultPaneKeybindings,
  matchesPaneKey,
  paneKeyHint,
  paneKeyLabel,
  paneKeyPair,
} from "../components/pane-keybindings.ts";

await test("old configs and the CLI example leave all lead shortcuts available", () => {
  const defaults = configSchema.parse({}).keybindings;
  assert.deepEqual(defaults, defaultPaneKeybindings);
  assert.deepEqual(configSchema.parse(exampleConfig).keybindings, defaults);
  assert.deepEqual(defaults.lead, {
    openPicker: [],
    openWorkers: [],
    openAgents: [],
    openTasks: [],
    toggleStatus: [],
  });
  assert.deepEqual(defaults.picker, {
    workers: ["w"],
    tasks: ["t"],
    status: ["s"],
  });
  assert.equal(matchesPaneKey("\x00", defaults.lead.openPicker), false);
  const keys = Object.values(defaults).flatMap((group) => Object.values(group).flat());
  assert.equal(
    keys.some((key) => /(?:^|\+)f(?:[1-9]|1[0-2])$/u.test(key)),
    false,
  );
  assert.deepEqual(defaults.workspace.toggle, ["alt+m"]);
});

await test("local completion respects custom keys and existing uses of Space", () => {
  assert.deepEqual(defaultPaneKeybindings.plan.toggleDone, ["space"]);
  assert.deepEqual(paneKeybindingsSchema.parse({ plan: { toggleDone: "x" } }).plan.toggleDone, [
    "x",
  ]);
  assert.deepEqual(paneKeybindingsSchema.parse({ plan: { inspect: "space" } }).plan.toggleDone, []);
  assert.deepEqual(paneKeybindingsSchema.parse({ plan: { toggleDone: [] } }).plan.toggleDone, []);
});

await test("TOML and JSON resolve the same aliases, replacements, and disabled actions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "studio-pane-keys-"));
  try {
    const toml = join(directory, "config.toml");
    const json = join(directory, "config.json");
    const bindings = {
      lead: { openWorkers: ["shift+Ctrl+f9", "ctrl+;"] },
      pane: { up: "i", close: ["esc", "ESC"] },
      picker: { tasks: [] },
    };
    await writeFile(json, JSON.stringify({ keybindings: bindings }));
    await writeFile(
      toml,
      [
        "[keybindings.lead]",
        'openWorkers = ["shift+Ctrl+f9", "ctrl+;"]',
        "[keybindings.pane]",
        'up = "i"',
        'close = ["esc", "ESC"]',
        "[keybindings.picker]",
        "tasks = []",
      ].join("\n"),
    );
    const a = (await loadConfig(toml)).keybindings;
    const b = (await loadConfig(json)).keybindings;
    assert.deepEqual(a, b);
    assert.deepEqual(a.lead.openWorkers, ["ctrl+shift+f9", "ctrl+;"]);
    assert.deepEqual(a.pane.close, ["escape"]);
    assert.deepEqual(a.picker.tasks, []);
    assert.deepEqual(a.pane.up, ["i"]);
    assert.deepEqual(a.pane.down, ["down", "j"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

await test("new focused bindings allow contextual defaults and reject same-view conflicts", () => {
  const customized = paneKeybindingsSchema.parse({
    diagram: { zoom: "z", inspect: [] },
    handoff: { activate: "f8" },
    runtimeTask: { nextTab: "n" },
  });
  assert.deepEqual(customized.diagram.zoom, ["z"]);
  assert.deepEqual(customized.diagram.list, ["v"]);
  assert.deepEqual(paneKeybindingsSchema.parse({ diagram: { zoom: "v" } }).diagram.list, []);
  assert.equal(paneKeybindingsSchema.safeParse({ diagram: { list: "j" } }).success, false);
  assert.deepEqual(customized.diagram.inspect, []);
  assert.deepEqual(customized.diagram.choose, ["enter"]);
  assert.deepEqual(customized.handoff.activate, ["f8"]);
  assert.deepEqual(customized.runtimeTask.nextTab, ["n"]);
  assert.match(
    String(paneKeybindingsSchema.safeParse({ diagram: { zoom: "enter" } }).error),
    /diagram.choose conflicts with diagram.zoom/u,
  );
  assert.equal(paneKeybindingsSchema.safeParse({ runtimeStatus: { refresh: "o" } }).success, false);
});

await test("focused views always have a way to dismiss them", () => {
  for (const settings of [
    { handoff: { close: [] } },
    { runtimeTask: { back: [] } },
    { runtimeStatus: { close: [] } },
    { diagram: { close: [] } },
    { plan: { close: [] } },
  ]) {
    assert.match(String(paneKeybindingsSchema.safeParse(settings).error), /Keep at least one key/u);
  }
  assert.deepEqual(paneKeybindingsSchema.parse({ handoff: { close: "f2" } }).handoff.close, ["f2"]);
});

await test("history and supervision bindings validate focus and query input", () => {
  const settings = paneKeybindingsSchema.parse({
    supervision: { refresh: "f6" },
    history: { togglePreview: "f4", scrollUp: [] },
    workspace: { toggle: "f7" },
  });
  assert.deepEqual(settings.supervision.refresh, ["f6"]);
  assert.deepEqual(settings.history.togglePreview, ["f4"]);
  assert.deepEqual(settings.history.scrollUp, []);
  assert.deepEqual(settings.workspace.toggle, ["f7"]);
  assert.deepEqual(paneKeybindingsSchema.parse({ workspace: { toggle: [] } }).workspace.toggle, []);
  assert.equal(paneKeybindingsSchema.safeParse({ workspace: { toggle: "m" } }).success, false);
  for (const toggle of [
    "ctrl+m",
    "ctrl+j",
    "ctrl+i",
    "ctrl+[",
    "ctrl+h",
    "ctrl+backspace",
    "ctrl+alt+m",
  ]) {
    assert.match(
      String(paneKeybindingsSchema.safeParse({ workspace: { toggle } }).error),
      /legacy terminals can distinguish/u,
    );
  }
  assert.deepEqual(paneKeybindingsSchema.parse({ plan: { up: "alt+m" } }).workspace.toggle, []);
  assert.equal(
    paneKeybindingsSchema.safeParse({ plan: { up: "alt+m" }, workspace: { toggle: "alt+m" } })
      .success,
    false,
  );
  assert.equal(paneKeybindingsSchema.safeParse({ history: { togglePreview: "t" } }).success, false);
  assert.equal(paneKeybindingsSchema.safeParse({ supervision: { close: [] } }).success, false);
});

await test("TOML display options accept operator overrides and reject invalid bounds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "studio-display-options-"));
  try {
    const file = join(directory, "config.toml");
    await writeFile(
      file,
      [
        "[display.theme.vars]",
        'footerBg = "#123456"',
        "[display.mermaid]",
        'executable = "/opt/mermaid/bin/mmdc"',
        "timeout_ms = 60000",
        "min_label_cell_ratio = 1.2",
        "[display.refresh]",
        "worker_view_ms = 650",
        "supervision_ms = 2500",
        "[[runtime.projects]]",
        'root = "/example"',
        'base = "main"',
        'beadsWorkspace = "/example"',
        'beadsDatabase = "example"',
        "verificationTimeoutMs = 240000",
        "[runtime.projects.source]",
        'url = "http://127.0.0.1:8080"',
        'projectId = "d7f82ac2-d848-4bfa-8df1-3bb068f903a5"',
      ].join("\n"),
    );
    const config = await loadConfig(file);
    assert.equal(config.display.theme?.vars?.["footerBg"], "#123456");
    assert.equal(config.display.mermaid.executable, "/opt/mermaid/bin/mmdc");
    assert.equal(config.display.mermaid.timeout_ms, 60_000);
    assert.equal(config.display.mermaid.min_label_cell_ratio, 1.2);
    assert.equal(configSchema.parse({}).display.mermaid.min_label_cell_ratio, 0.9);
    assert.equal(
      configSchema.safeParse({ display: { mermaid: { min_label_cell_ratio: 0 } } }).success,
      false,
    );
    assert.equal(config.display.refresh.worker_view_ms, 650);
    assert.equal(config.display.refresh.supervision_ms, 2500);
    assert.equal(config.runtime.projects[0]?.verificationTimeoutMs, 240_000);
    assert.equal(
      configSchema.safeParse({ display: { mermaid: { timeout_ms: 120_001 } } }).success,
      false,
    );
    assert.equal(
      configSchema.safeParse({
        runtime: {
          projects: [{ ...config.runtime.projects[0], verificationTimeoutMs: 3_600_001 }],
        },
      }).success,
      false,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

await test("Pi key identifiers cover modifiers, punctuation, aliases and function keys", () => {
  for (const key of Object.values(Key)) {
    if (typeof key !== "string") {
      continue;
    }

    // The status toggle is evaluated only in the lead draft.
    assert.equal(
      paneKeybindingsSchema.safeParse({ lead: { toggleStatus: key } }).success,
      true,
      key,
    );
  }
  const { lead } = paneKeybindingsSchema.parse({
    lead: {
      openWorkers: ["Alt+shift+Ctrl+super++", "+", "ctrl++", "return", "F12", "PageUP"],
    },
  });
  assert.deepEqual(lead.openWorkers, [
    "ctrl+shift+alt+super++",
    "+",
    "ctrl++",
    "enter",
    "f12",
    "pageUp",
  ]);
  for (const value of [
    "",
    " ",
    "g g",
    "hyper+x",
    "ctrl+ctrl+p",
    "ctrl+escape",
    "shift+alt+esc",
    "ctrl+",
    "f13",
    '"',
    "ctrl+down+j",
  ]) {
    assert.equal(
      paneKeybindingsSchema.safeParse({ lead: { openWorkers: value } }).success,
      false,
      value,
    );
  }
});

await test("overlapping actions reject conflicts with other overrides and inherited defaults", () => {
  for (const bindings of [
    { lead: { openTasks: "ctrl+shift+f9", openWorkers: "shift+ctrl+f9" } },
    { lead: { openPicker: "w" } },
    { picker: { tasks: "up" } },
    { pane: { up: "right" } },
    { tasks: { refresh: "q" } },
    { decision: { pageUp: "alt+ctrl+d", pageDown: "ctrl+alt+d" } },
  ]) {
    assert.throws(() => paneKeybindingsSchema.parse(bindings), /conflicts with/u);
  }
  const bindings = paneKeybindingsSchema.parse({
    lead: { openTasks: "q", openPicker: "escape" },
    picker: { tasks: "r" },
    tasks: { quit: "escape" },
  });
  assert.deepEqual(bindings.picker.tasks, bindings.tasks.refresh);
  assert.deepEqual(bindings.lead.openPicker, bindings.tasks.quit);
  assert.throws(() => paneKeybindingsSchema.parse({ picker: { workerz: "x" } }), /workerz/u);
  for (const pageUp of ["j", "shift+x", "space"]) {
    assert.throws(() => paneKeybindingsSchema.parse({ decision: { pageUp } }), /non-printing/u);
  }
});

await test("explicit shortcuts take precedence over new paging defaults", () => {
  for (const config of [{ lead: { openPicker: "ctrl+u" } }, { picker: { workers: "ctrl+u" } }]) {
    const { pane } = paneKeybindingsSchema.parse(config);
    assert.deepEqual(pane.pageUp, []);
    assert.deepEqual(pane.pageDown, ["ctrl+d"]);
  }
  const configured = paneKeybindingsSchema.parse({
    pane: { focusWorker: "ctrl+d" },
    decision: { pageUp: "ctrl+alt+d" },
  });
  assert.deepEqual(configured.pane.focusWorker, ["ctrl+d"]);
  assert.deepEqual(configured.pane.pageDown, []);
  assert.deepEqual(configured.decision.pageUp, ["ctrl+alt+d"]);
  assert.deepEqual(configured.decision.pageDown, []);
});

await test("matching delegates terminal decoding to Pi and hints track configured keys", () => {
  const { pane, lead } = paneKeybindingsSchema.parse({
    pane: { close: ["ctrl+;", "escape"] },
    lead: { openTasks: "ctrl+space" },
  });
  assert.equal(matchesPaneKey("\x1b[59;5u", pane.close), true);
  assert.equal(matchesPaneKey("\x1b", pane.close), true);
  assert.equal(matchesPaneKey("\x03", pane.close), false);
  assert.equal(matchesPaneKey("\x1b[32;5u", lead.openTasks), true);
  assert.equal(paneKeyLabel(["ctrl++"]), "Ctrl++");
  assert.equal(paneKeyLabel(["ctrl+shift+f9"]), "Ctrl+Shift+F9");
  assert.equal(paneKeyHint(pane.close, "close"), "Ctrl+; close");
  assert.equal(paneKeyHint([], "close"), "");
  assert.equal(paneKeyPair(pane.up, pane.down), "↑↓");
  assert.equal(paneKeyPair([], ["j"]), "j");
});
