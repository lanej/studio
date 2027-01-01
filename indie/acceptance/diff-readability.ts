import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { artifactDigests, captureSage, digest, sageFixture, theme } from "./markdown-theme.ts";
import {
  PiTerminal,
  readJson,
  root,
  seedSession,
  temporary,
  writeJson,
} from "./pi-terminal-fixture.ts";

const colors = z
  .object({ colors: z.record(z.string(), z.string()) })
  .parse(await readJson(theme)).colors;

function color(role: string): string {
  const value = colors[role];
  assert(value !== undefined, `Missing Sage ${role}`);
  return value.replace(/^#/u, "").toLowerCase();
}

const oldAssertions = [
  '        terminal.assert_styled_text("Approve Event export and guide", fg="accent", bold=True, lines=[0])',
  "        assert all(terminal.screen.buffer[0][x].reverse for x in range(terminal.screen.columns)), terminal.text()",
].join("\n");
const newAssertions = [
  '        title = "Approve Event export and guide"',
  '        terminal.assert_styled_text(title, fg="borderAccent", bold=True, lines=[0])',
  "        start = display[0].index(title)",
  "        highlighted = [x for x in range(terminal.screen.columns) if terminal.screen.buffer[0][x].reverse]",
  "        assert highlighted == list(range(start, start + len(title))), terminal.text()",
].join("\n");

// The Python text is an input to the source analyzer. The edited checkout is disposable.
const structuralSource = `def check_modal(terminal):\n${"\n".repeat(1077)}${[
  "    def assert_modal():",
  '        assert display[0].startswith("╭ Approve Event export and guide") and display[0].endswith("╮"), terminal.text()',
  '        assert display[-1].startswith("╰") and display[-1].endswith("╯"), terminal.text()',
  '        assert all(line.startswith("│") and line.endswith("│") for line in display[1:-1]), terminal.text()',
  '        assert "The specification and the five beads are ready for handoff review." not in terminal.text()',
  oldAssertions,
  "",
  "    def assert_action(label, role):",
  "        footer = range(terminal.screen.lines - 4, terminal.screen.lines - 1)",
  "        terminal.assert_styled_text(label, fg=role, bold=True, lines=footer)",
].join("\n")}\n`;
const cases = [
  {
    name: "structural",
    path: "acceptance/modal.py",
    source: structuralSource,
    old: oldAssertions,
    replacement: newAssertions,
    reason: "Confine the title highlight to its terminal cells.",
    views: [
      [210, 40],
      [90, 56],
    ],
  },
  {
    name: "split",
    path: "approval.tsx",
    source:
      "const banner = <aside>Ready</aside>;\nfunction approve() {\n  return canPublish(previous);\n}\n",
    old: "  return canPublish(previous);",
    replacement: "  if (!isReady(current)) return false;\n  return canPublish(current);",
    reason: "Check readiness before publishing.",
    views: [[120, 28]],
  },
] as const;

type FixtureCase = (typeof cases)[number];

async function seed(project: string, agent: string, env: NodeJS.ProcessEnv, fixture: FixtureCase) {
  const path = join(project, fixture.path);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, fixture.source);
  const args = {
    path: fixture.path,
    reason: fixture.reason,
    edits: [{ oldText: fixture.old, newText: fixture.replacement }],
  };
  const source = `
import assert from 'node:assert/strict';
import {createAgentSessionFromServices,createAgentSessionServices,SessionManager,SettingsManager}
  from '@earendil-works/pi-coding-agent';
import {registerCodeIntelligence} from './code-intelligence/extension.ts';
const [project,agentDir,editJson] = process.argv.slice(1);
const services=await createAgentSessionServices({
  cwd:project,agentDir,settingsManager:SettingsManager.inMemory(),
  resourceLoaderOptions:{noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,
    noContextFiles:true,extensionFactories:[registerCodeIntelligence]},
});
const manager=SessionManager.inMemory(project);
const {session}=await createAgentSessionFromServices({services,sessionManager:manager});
try {
  await session.bindExtensions({mode:'rpc'});
  const args=JSON.parse(editJson);
  const assistant={api:'openai-completions',provider:'fixture',model:'tiny',stopReason:'toolUse',
    timestamp:Date.now(),usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,
      cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}};
  manager.appendMessage({role:'assistant',content:[{type:'toolCall',id:'diff-readability',
    name:'edit',arguments:args}],...assistant});
  session.refreshContext();
  const tool=session.extensionRunner.createToolContext('diff-readability',undefined);
  const outcome=await tool.executeTool('edit',args);
  assert.equal(outcome.isError,false,JSON.stringify(outcome.result));
  assert.ok(outcome.result.details.diff,'The native edit must retain its numbered diff');
  const retained=SessionManager.create(project);
  retained.appendMessage({role:'user',content:'Review the edit.',timestamp:Date.now()});
  retained.appendMessage({role:'assistant',content:[outcome.toolCall],...assistant});
  retained.appendMessage({role:'toolResult',toolCallId:outcome.toolCall.id,toolName:'edit',
    content:outcome.result.content,details:outcome.result.details,
    isError:false,durationMs:1,timestamp:Date.now()});
  console.log(JSON.stringify({session:retained.getSessionFile(),details:outcome.result.details}));
} finally { session.dispose(); }
`;

  return z
    .object({ session: z.string(), details: z.object({ diff: z.string() }).loose() })
    .parse(JSON.parse(await seedSession(source, env, [project, agent, JSON.stringify(args)])));
}

function audit(terminal: PiTerminal, fixture: FixtureCase, columns: number) {
  const text = terminal.text();
  const display = terminal.screen.display;
  const checks: object[] = [];
  const splitHeader = /Before\s+│\s+After/u;
  const context = color("toolSuccessBg");
  if (fixture.name === "structural") {
    assert(!splitHeader.test(text), text);
    const title = 'title = "Approve Event export and guide"';
    assert.equal(text.split(title).length - 1, 1, text);
    for (const anchor of ["+ 1084", "- 1084", "- 1085", "+ 1088", "assert_action(label, role)"]) {
      assert(text.includes(anchor), `Missing ${anchor}\n${text}`);
    }
    assert.equal(text.includes("↪"), columns === 90, text);
    checks.push({ layout: "unified", columns, passed: true });
    const y = display.findIndex((line) => line.includes(title));
    const x = display[y]?.indexOf(title);
    assert(y >= 0 && x !== undefined && x >= 0, text);
    const target = color("syntaxString");
    for (let col = x + 8; col < x + title.length; col++) {
      assert.equal(terminal.screen.cell(y, col).fg.toLowerCase(), target, text);
    }
    checks.push({ token: '"Approve Event export and guide"', role: "syntaxString", passed: true });
  } else {
    assert(
      splitHeader.test(text) && /return canPublish\(previous\).*│.*if \(!isReady/u.test(text),
      text,
    );
    checks.push({ layout: "split", columns, passed: true });
    const heading = display.findIndex((line) => splitHeader.test(line));
    const divider = display[heading]?.indexOf("│");
    assert(divider !== undefined && divider > 0, text);
    let cells = 0;
    for (let y = heading; y < terminal.screen.rows; y++) {
      if (display[y]?.[divider] !== "│") {
        continue;
      }

      for (let x: number = divider - 1; x <= divider + 1; x++) {
        assert.equal(terminal.screen.cell(y, x).bg.toLowerCase(), context, text);
        cells++;
      }
    }
    assert(cells > 0, text);
    checks.push({ divider: "toolSuccessBg", cells, passed: true });
  }

  const changed = new Map<string, Set<string>>();
  for (const [marker, role] of [
    ["-", "toolDiffRemoved"],
    ["+", "toolDiffAdded"],
  ] as const) {
    const pattern = marker === "-" ? /- +\d+ +/gu : /\+ +\d+ +/gu;
    const rows = display.flatMap((line, y) =>
      Array.from(line.matchAll(pattern), (match) => ({ y, match, line })),
    );
    assert(rows.length > 0, `Missing ${marker} rows\n${text}`);
    const expectedFg = color(role);
    const backgrounds = new Set<string>();
    for (const { y, match, line } of rows) {
      const sign = terminal.screen.cell(y, match.index);
      assert(sign.fg.toLowerCase() === expectedFg && sign.bold, JSON.stringify({ marker, sign }));
      const start = match.index + match[0].length;
      const boundary = line.indexOf(" │ ", start);
      const rowColors = new Set<string>();
      for (let x = start; x < (boundary === -1 ? line.length : boundary); x++) {
        const cell = terminal.screen.cell(y, x);
        if (cell.data.trim() !== "") {
          rowColors.add(cell.bg.toLowerCase());
        }
      }
      assert(
        rowColors.size === 1 && !rowColors.has(context),
        JSON.stringify({ marker, y, backgrounds: [...rowColors] }),
      );
      for (const background of rowColors) {
        backgrounds.add(background);
      }
    }
    changed.set(marker, backgrounds);
    checks.push({
      marker,
      role,
      rows: rows.length,
      backgrounds: [...backgrounds].sort(),
      passed: true,
    });
  }
  assert.notDeepEqual(
    changed.get("-"),
    changed.get("+"),
    "Added and removed rows must have distinct backgrounds",
  );
  return checks;
}

const { values } = parseArgs({
  options: { output: { type: "string" }, "renderer-only": { type: "boolean" } },
});
const output = resolve(values.output ?? join(root, ".aot/diff-readability"));
const rendererOnly = values["renderer-only"] === true;
const launcherName = rendererOnly
  ? "scripts/pi --no-extensions --extension <code-intelligence adapter>"
  : "scripts/indie lead";
const home = await temporary("studio-diff-readability-");
try {
  await mkdir(output, { recursive: true });
  const { project, agent, env: fixtureEnv } = await sageFixture(home);
  const config = join(home, "config/studio/config.toml");
  await mkdir(dirname(config), { recursive: true });
  await writeFile(config, "[lsp]\nenabled = false\n");
  const env = {
    ...fixtureEnv,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    STUDIO_CONFIG: config,
  };
  let launcher: string | undefined;
  if (rendererOnly) {
    const adapter = join(home, "code-intelligence.ts");
    const quote = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
    await writeFile(
      adapter,
      `export { registerCodeIntelligence as default } from ${JSON.stringify(join(root, "code-intelligence/extension.ts"))};\n`,
    );
    launcher = join(home, "pi-renderer");
    await writeFile(
      launcher,
      `#!/bin/sh\nset -eu\nshift 2\nexec ${quote(join(root, "scripts/pi"))} --no-extensions --extension ${quote(adapter)} "$@"\n`,
      { mode: 0o700 },
    );
  }

  const captures: object[] = [];
  for (const fixture of cases) {
    const retained = await seed(project, agent, env, fixture);
    await writeJson(join(output, `${fixture.name}-result.json`), retained.details);
    for (const [columns, rows] of fixture.views) {
      const terminal = new PiTerminal({
        project,
        env,
        output,
        rows,
        columns,
        session: retained.session,
        mode: "regular",
        launcher,
      });
      try {
        await terminal.contains(
          fixture.name === "structural" ? "assert_action(label, role)" : "canPublish(current)",
        );
        await terminal.pump(300);
        const name = `sage-diff-${fixture.name}-${String(columns)}`;
        await captureSage(terminal, output, name);
        const checks = audit(terminal, fixture, columns);
        await writeJson(join(output, `${name}.audit.json`), checks);
        captures.push({ name, columns, rows, checks: checks.length, passed: true });
      } finally {
        await terminal.close();
      }
    }
  }
  await writeJson(join(output, "manifest.json"), {
    nativePi: true,
    launcher: launcherName,
    rendererOnly,
    externalInference: false,
    resultSource: "ExtensionRunner.createToolContext.executeTool(edit)",
    themeSha256: await digest(theme),
    acceptanceSha256: await digest(import.meta.path),
    captures,
    artifacts: await artifactDigests(output),
  });
} finally {
  await rm(home, { recursive: true, force: true });
}
console.log(
  `Native edit readability via ${launcherName} preserved structural unified, narrow continuation, and compact split layouts.`,
);
