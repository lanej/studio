import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  highlightCode,
  initTheme,
  ToolExecutionComponent,
  type ExtensionAPI,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  ProcessTerminal,
  setKeybindings,
  stripTerminalSequences,
  TuiMainScreen,
  visibleWidth,
} from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { KeybindingsManager } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { inlayText } from "../code-intelligence/diff.ts";
import { registerCodeIntelligence } from "../code-intelligence/extension.ts";
import { registerModelTools } from "../model-tools/extension.ts";
import { applyPatch, replaceText } from "../model-tools/operations.ts";
import { registerSearchRendering } from "../model-tools/search-renderer.ts";

async function patchSession(cwd: string, t: TestContext, tools: string[], register: (pi: ExtensionAPI) => void) {
  const services = await createAgentSessionServices({
    cwd,
    agentDir: cwd,
    settingsManager: SettingsManager.inMemory({}),
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories: [register],
    },
  });
  const { session } = await createAgentSessionFromServices({
    services,
    tools,
    sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(() => {
    session.dispose();
  });
  await session.bindExtensions({ mode: "rpc" });
  session.agent.state.messages.push({
    role: "assistant",
    content: [{ type: "toolCall", id: "codex", name: "apply_patch", arguments: {} }],
    api: "openai-responses",
    provider: "fixture",
    model: "fixture",
    stopReason: "toolUse",
    timestamp: Date.now(),
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });
  return {
    session,
    ctx: session.extensionRunner.createToolContext("codex", undefined),
  };
}

// Each case launches real Pi shell tools and Bun subprocesses.
const processDeadline = { timeout: 30_000 };

await test(
  "Codex patches use the session Bash hooks, preserve literal input, and report failed hunks",
  processDeadline,
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-codex-'"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const added = join(cwd, "large.txt");
    const moved = join(cwd, "moved.txt");
    const deleted = join(cwd, "obsolete.txt");
    await writeFile(deleted, "old\n");
    await writeFile(join(cwd, "bunfig.toml"), 'preload = ["./fixture-preload.mjs"]');
    await writeFile(join(cwd, "fixture-preload.mjs"), 'throw new Error("unexpected checkout preload")');
    let blocked = true;
    const { ctx } = await patchSession(cwd, t, ["bash"], (pi) => {
      pi.on("tool_call", (event) => {
        if (blocked && event.toolName === "bash") return { block: true, reason: "Bash is blocked in this session" };
        return undefined;
      });
    });
    const apply = (patch: string) => applyPatch(ctx, patch);
    const literal = [`'\`$(exit 17)' `, "x".repeat(160_000)].join("");
    const add = `*** Begin Patch\n*** Add File: large.txt\n*** Reason: Preserve the original input.\n+${literal}\n*** Delete File: obsolete.txt\n*** Reason: Remove the obsolete copy.\n*** End Patch`;
    const denied = await apply(add);
    assert.equal(denied.isError, true);
    assert.match(JSON.stringify(denied.content), /Bash is blocked/u);
    await assert.rejects(readFile(added), { code: "ENOENT" });
    assert.equal(await readFile(deleted, "utf8"), "old\n");

    blocked = false;
    const first = await apply(add);
    assert.equal(first.isError, false, JSON.stringify(first.content));
    assert.equal(await readFile(added, "utf8"), `${literal}\n`);
    await assert.rejects(readFile(deleted), { code: "ENOENT" });

    const invalid = await apply(
      "*** Begin Patch\n*** Delete File: large.txt\n*** Reason: Remove the duplicate.\n*** Update File: missing.txt\n*** Reason: Refresh the example.\n@@\n-old\n+new\n*** End Patch",
    );
    assert.equal(invalid.isError, true);
    assert.match(JSON.stringify(invalid.content), /missing\.txt/u);
    assert.equal(await readFile(added, "utf8"), `${literal}\n`);

    const last = await apply(
      `*** Begin Patch\n*** Update File: large.txt\n*** Reason: Publish the final text.\n*** Move to: moved.txt\n@@\n-${literal}\n+complete\n*** End Patch`,
    );
    assert.equal(last.isError, false, JSON.stringify(last.content));
    assert.equal(await readFile(moved, "utf8"), "complete\n");
    await assert.rejects(readFile(added), { code: "ENOENT" });
  },
);

async function conversationFixture(t: TestContext) {
  initTheme("dark", false);
  const cwd = await mkdtemp(join(tmpdir(), "studio-patch-rendering-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const { ctx, session } = await patchSession(cwd, t, ["read", "edit", "write", "bash", "grep"], (pi) => {
    registerCodeIntelligence(pi);
    registerSearchRendering(pi);
    registerModelTools(pi);
  });
  const ui = new TuiMainScreen(new ProcessTerminal());
  const component = (name: string, args: object) => {
    const renderers = session.extensionRunner.resolveToolRenderers(
      name,
      () => session.getToolDefinition(name) ?? session.extensionRunner.getToolDefinition(name),
    );
    assert.ok(renderers !== undefined, name);
    return new ToolExecutionComponent(name, randomUUID(), args, { showImages: false }, renderers, ui, cwd);
  };
  return {
    cwd,
    ctx,
    component,
    theme: session.extensionRunner.getUIContext().theme,
  };
}

function plain(component: ToolExecutionComponent, width: number) {
  return stripTerminalSequences(component.render(width).join("\n"));
}

await test("shell calls preview a GitHub Markdown body and expand to the original source", async (t) => {
  const { component } = await conversationFixture(t);
  const command = [
    "gh issue create --title 'Preserve drafts' --body-file - <<'EOF'",
    "## Acceptance",
    "",
    "- Keep the **saved draft** in `draft.md`.",
    "EOF",
  ].join("\n");
  for (const [name, args] of [
    ["shell_command", { command, timeout_ms: 20_000, workdir: "checkout" }],
    ["Bash", { command, timeout: 20_000 }],
  ] as const) {
    const call = component(name, args);
    assert.match(plain(call, 120), /<<'EOF'/u);
    // Restored conversations go straight from tool arguments to a final result.
    call.updateResult({
      content: [{ type: "text", text: "https://example.org/issues/42" }],
      isError: false,
      durationMs: 1400,
    });
    const preview = plain(call, 120);
    assert.ok(preview.trimStart().startsWith("$ "));
    assert.match(preview, /--body-file - \(timeout 20s\)/u);
    assert.match(preview, /Acceptance/u);
    assert.match(preview, /saved draft/u);
    assert.doesNotMatch(preview, /EOF|## Acceptance|\*\*saved draft\*\*/u);
    assert.match(preview, /≈\d+ tokens · 1\.4s/u);
    assert.match(preview, /https:\/\/example\.org\/issues\/42/u);
    if (name === "shell_command") assert.match(preview, /cd -- .*checkout/u);
    assert.ok(call.render(44).every((line) => visibleWidth(line) <= 44));
    call.setExpanded(true);
    const source = plain(call, 120);
    for (const line of command.split("\n")) assert.ok(source.includes(line));
    call.setExpanded(false);
    assert.equal(plain(call, 120), preview);
  }
});

await test("shell tools keep heredoc syntax when expanding to the original source", async (t) => {
  const { component, theme } = await conversationFixture(t);
  const command = [
    "uv run --with lkml python - <<'PY'",
    "from pathlib import Path",
    "# Don't treat this apostrophe as the start of a shell string.",
    "for months in (12,24,36):",
    '    print(f"INTERVAL {months} MONTH")',
    "PY",
    'psql <<-"SQL"',
    "\tSELECT 'ready';",
    "\tSQL",
    "echo 'checking ✓'",
    "sh <<'SH'",
    "  if true; then echo 'done'; fi",
    "SH",
    "echo finished",
  ].join("\n");
  for (const [name, args] of [
    ["bash", { command, timeout: 35 }],
    ["Bash", { command, timeout: 35_000 }],
    ["shell_command", { command, timeout_ms: 35_000 }],
  ] as const) {
    const tagged = component(name, args);
    const original = plain(tagged, 100);
    for (const line of command.split("\n")) assert.ok(original.includes(line.replaceAll("\t", "   ")));
    tagged.setArgsComplete();
    const preview = tagged.render(100).join("\n");
    assert.match(stripTerminalSequences(preview), /<<'PY' \(timeout 35s\)/u);
    for (const expanded of [false, true, false]) {
      tagged.setExpanded(expanded);
      const colored = tagged.render(100).join("\n");
      const transcript = stripTerminalSequences(colored);
      if (expanded) {
        // Pi's Text expands tabs into terminal cells. Compare to the original displayed command,
        // including quotes, indentation, closing delimiters, following commands, and timeout.
        assert.equal(transcript, original);
        assert.match(transcript, /echo finished \(timeout 35s\)/u);
        assert.ok(colored.includes(theme.fg("syntaxFunction", theme.bold("uv"))));
        assert.ok(colored.includes(theme.fg("syntaxKeyword", "--with")));
        assert.ok(colored.includes(theme.fg("syntaxFunction", theme.bold("echo"))));
      } else {
        assert.equal(colored, preview);
        assert.doesNotMatch(transcript, /^\s*(?:PY|SQL|SH)\s*$/mu);
      }
      for (const [role, token] of [
        ["syntaxKeyword", "from"],
        ["syntaxNumber", "12"],
        ["syntaxString", 'f"INTERVAL '],
        ["text", "{months}"],
        ["syntaxKeyword", "SELECT"],
        ["syntaxString", "'ready'"],
        ["syntaxKeyword", "if"],
        ["syntaxString", "'done'"],
      ] as const) {
        assert.ok(colored.includes(theme.fg(role, token)), `${name} expanded=${String(expanded)}: ${token}`);
      }
      assert.ok(tagged.render(24).every((line) => visibleWidth(line) <= 24));
    }
    for (const delimiter of ["MD", "EOF"]) {
      const command = `cat <<'${delimiter}'\n## Review\n\nKeep **this**.\n${delimiter}`;
      const call = component(name, { command });
      const original = plain(call, 100);
      call.setArgsComplete();
      const preview = plain(call, 100);
      if (delimiter === "MD") {
        assert.ok(preview.trimStart().startsWith("$ cat <<'MD'"));
        assert.match(preview, /Review/u);
        assert.match(preview, /Keep this\./u);
        assert.doesNotMatch(preview, /## Review|\*\*this\*\*/u);
      } else {
        assert.equal(preview, original);
        assert.match(preview, /## Review/u);
        assert.match(preview, /\*\*this\*\*/u);
      }
      call.setExpanded(true);
      assert.equal(plain(call, 100), original);
    }
  }
});

await test("shell aliases share the shell prompt and file tools keep their invoked names", async (t) => {
  const { component } = await conversationFixture(t);
  const path = "README.md";
  const command = "pwd";
  const cases = [
    { name: "Read", args: { file_path: path }, subject: path },
    {
      name: "Write",
      args: { file_path: path, content: "sample" },
      subject: path,
    },
    { name: "bash", args: { command }, subject: command },
    { name: "Bash", args: { command }, subject: command },
    { name: "shell_command", args: { command }, subject: command },
  ];
  for (const { name, args, subject } of cases) {
    const call = component(name, args);
    call.setArgsComplete();
    const heading = plain(call, 80).trimStart();
    if ("command" in args) assert.ok(heading.startsWith(`$ ${command}`), heading);
    else assert.ok(heading.startsWith(name), heading);
    assert.ok(heading.includes(subject), heading);
  }
});

await test("Codex discovery displays TypeScript tokens in both compact and expanded results with a workdir", async (t) => {
  const { component } = await conversationFixture(t);
  const args = {
    command: "rg -n -A8 'TaskDelivery|deliveryOutcome' lead-plan.ts | head -70",
    workdir: "operator's checkout",
  };
  const shell = component("shell_command", args);
  const source = '  return "Opens a PR";';
  const text = [
    "12:const deliveryOutcome = () => {",
    "13-  // Report the delivery result to the operator.",
    "14-",
    "15-",
    "16-",
    `17-${source}`,
  ].join("\n");
  shell.setArgsComplete();
  const result = {
    content: [{ type: "text", text }],
    isError: false,
    durationMs: 200,
  };
  shell.updateResult(result);
  const [highlighted] = highlightCode(source, "typescript");
  assert.ok(highlighted !== undefined && highlighted !== source);
  for (const expanded of [false, true]) {
    shell.setExpanded(expanded);
    const rows = shell.render(180);
    const display = stripTerminalSequences(rows.join("\n"));
    assert.doesNotMatch(display, /Took|0\.2s/u);
    assert.match(display, /≈\d+ tokens/u);
    assert.equal(display.includes("1 more line"), !expanded);
    const context = rows.find((row) => stripTerminalSequences(row).includes(`17-${source}`));
    assert.ok(
      context?.includes(highlighted) === true,
      "Expected the native TypeScript token colors in the context line",
    );
    assert.equal(
      rows.some((row) => stripTerminalSequences(row).includes("12:const")),
      expanded,
    );
  }
  assert.deepEqual(result.content, [{ type: "text", text }]);
  shell.updateResult({ ...result, isError: true });
  assert.ok(!shell.render(100).some((line) => line.includes(highlighted)));
});

await test("Codex shows JavaScript matches from a home-relative search directory", async (t) => {
  const { component, theme } = await conversationFixture(t);
  const command = `rg -n -m 10 'get_commands|source: "skill"' ~/.local/lib/studio/rpc --glob '*.js'`;
  const args = { command, workdir: "checkout" };
  const shell = component("shell_command", args);
  const path = "/home/dev/.local/lib/studio/rpc/rpc-mode.js";
  const source = '    case "get_commands": {';
  const text = `${path}:551:${source}`;
  shell.setArgsComplete();
  const result = { content: [{ type: "text", text }], isError: false };
  shell.updateResult(result);

  const [highlighted] = highlightCode(source, "javascript");
  assert.ok(highlighted !== undefined && highlighted !== source);
  const tokens = Math.ceil(("shell_command".length + JSON.stringify(args).length) / 4) + Math.ceil(text.length / 4);
  for (const expanded of [false, true, false]) {
    shell.setExpanded(expanded);
    const label = expanded ? path : "rpc-mode.js";
    const rows = shell.render(160);
    const row = rows.find((line) => stripTerminalSequences(line).trimStart().startsWith(`${label}:551:${source}`));
    assert.ok(row !== undefined, "Expected a complete search result row");
    assert.ok(row.includes(theme.fg("accent", label)), "Expected the search path color");
    assert.ok(row.includes(theme.fg("muted", ":551:")), "Expected a muted line number");
    assert.ok(row.includes(highlighted), "Expected the JavaScript string and keyword colors");
    assert.ok(plain(shell, 160).includes(`≈${String(tokens)} tokens`));
  }
  assert.deepEqual(result.content, [{ type: "text", text }]);
});

await test("compact shell and grep paths distinguish matches across the entire result", async (t) => {
  const { component } = await conversationFixture(t);
  const left = "packages/client/lib/index.ts";
  const right = "packages/server/lib/index.ts";
  const readme = "packages/docs/README";
  const source = ` const location = "${left}";`;
  const text = [
    `${left}:3: match`,
    ...[4, 5, 6, 7].map((line) => `${readme}:${String(line)}: match`),
    `${right}-8-${source}`,
  ].join("\n");
  for (const [name, args] of [
    ["shell_command", { command: "rg -n -A1 match packages" }],
    ["grep", { pattern: "match", context: 1, path: "packages" }],
  ] as const) {
    const search = component(name, args);
    search.setArgsComplete();
    const result = { content: [{ type: "text", text }], isError: false };
    search.updateResult(result);
    const compact = plain(search, 100)
      .split("\n")
      .map((row) => row.trim());
    assert.ok(compact.includes(`server/lib/index.ts-8-${source}`));
    assert.ok(compact.some((row) => row.startsWith("README:4: match")));
    assert.equal(
      compact.some((row) => row.startsWith("client/lib/index.ts:3:")),
      name === "grep",
    );
    search.setExpanded(true);
    const expanded = plain(search, 100)
      .split("\n")
      .map((row) => row.trim());
    for (const record of text.split("\n"))
      assert.ok(
        expanded.some((row) => row.startsWith(record)),
        record,
      );
    assert.deepEqual(result.content, [{ type: "text", text }]);
  }
});

await test("Codex shell excerpts preserve the first source line's indentation", async (t) => {
  const { component } = await conversationFixture(t);
  const source = ["    return result;", "      next();"];
  for (const command of ["sed -n '17,18p' file.ts", "rg -A1 result file.ts"]) {
    const shell = component("shell_command", { command });
    shell.setArgsComplete();
    shell.updateResult({
      content: [{ type: "text", text: source.join("\n") + "\n" }],
      isError: false,
    });
    for (const expanded of [false, true]) {
      shell.setExpanded(expanded);
      const rows = shell.render(80).map((row) =>
        stripTerminalSequences(row)
          .replace(/ {2,}≈\d+ tokens *$/u, "")
          .trimEnd(),
      );
      for (const line of source)
        assert.ok(
          rows.some((row) => row.endsWith(line)),
          `${command}: missing indentation on ${line.trimStart()}`,
        );
    }
  }
});

await test("finished shells use the result separator for size, hidden rows and slow duration", async (t) => {
  const { component, theme } = await conversationFixture(t);
  const bindings = getKeybindings();
  setKeybindings(new KeybindingsManager({ "app.tools.expand": "ctrl+y" }));
  t.after(() => {
    setKeybindings(bindings);
  });
  const args = { command: "printf lines" };
  const shell = component("shell_command", args);
  const text = "first\ntwo\nthree\nfour\nfive\nlast";
  const result = { content: [{ type: "text", text }], isError: false };
  const callTokens = Math.ceil(("shell_command".length + JSON.stringify(args).length) / 4);
  const size = `≈${String(callTokens + Math.ceil(text.length / 4))} tokens`;
  shell.setArgsComplete();
  shell.updateResult(result, true);
  assert.doesNotMatch(plain(shell, 100), /≈\d+ tokens/u);

  for (const durationMs of [999, 1000]) {
    shell.updateResult({ ...result, durationMs });
    for (const expanded of [false, true]) {
      shell.setExpanded(expanded);
      const rows = shell.render(100);
      const display = stripTerminalSequences(rows.join("\n"));
      const heading = rows.findIndex((row) => stripTerminalSequences(row).trim() === "$ printf lines");
      assert.ok(heading >= 0);
      const status = rows[heading + 1];
      assert.ok(status !== undefined);
      const firstOutput = stripTerminalSequences(rows[heading + 2] ?? "").trim();
      const label = [...(expanded ? [] : ["1 more line"]), size, ...(durationMs === 1000 ? ["1.0s"] : [])].join(" · ");
      const inline = expanded && durationMs === 999;
      assert.equal(firstOutput, inline ? "two" : expanded ? "first" : "two");
      const statusText = stripTerminalSequences(status).trim();
      if (inline) assert.match(statusText, /^first {2,}≈\d+ tokens$/u);
      else assert.equal(statusText, label);
      assert.ok(status.includes(inlayText(theme, label)), "Shell metadata uses Studio's inlay foreground");
      assert.doesNotMatch(display, /ctrl\+[oy]|earlier lines|to expand|Took/u);
      assert.equal(display.includes("first"), expanded);
      assert.match(display, /last/u);
    }
  }
  shell.updateResult({ ...result, isError: true, durationMs: 30 });
  assert.match(plain(shell, 100), /first[\s\S]+last/u);
  assert.deepEqual(result.content, [{ type: "text", text }]);
  const second = component("Bash", { command: "cat output.txt" });
  second.setArgsComplete();
  second.updateResult({ ...result, durationMs: 300 });
  const secondHeader = stripTerminalSequences(second.render(100).join("\n"));
  assert.match(secondHeader, /\$ cat output\.txt *\n *1 more line/u);
  assert.doesNotMatch(secondHeader, /ctrl\+y|Took/u);
  const path = "/tmp/studio-shell-result.txt";
  const truncated = `${text}\n\n[Showing lines 15-20. Full output: ${path}]`;
  second.updateResult({
    content: [{ type: "text", text: truncated }],
    details: {
      fullOutputPath: path,
      truncation: {
        truncated: true,
        truncatedBy: "lines",
        outputLines: 6,
        totalLines: 20,
      },
    },
    isError: false,
  });
  const warning = plain(second, 100);
  assert.match(warning, /Truncated: showing 6 of 20 lines/u);
  assert.equal(warning.split(path).length, 2, "Pi shows the full-output path exactly once");
  second.updateResult({ content: [], isError: false, durationMs: 10 });
  const empty = second
    .render(100)
    .map((row) => stripTerminalSequences(row).trim())
    .filter(Boolean);
  assert.equal(empty.length, 2, "An empty result still shows one usage row");
  assert.equal(empty[0], "$ cat output.txt");
  assert.match(empty[1] ?? "", /^≈\d+ tokens$/u);
});

await test("shell previews report only rows they actually hide", async (t) => {
  const { component } = await conversationFixture(t);
  const shell = component("shell_command", { command: "cat report" });
  shell.setArgsComplete();
  const lines = Array.from({ length: 9 }, (_, i) => `result ${String(i + 1)}`);
  for (const length of [4, 9]) {
    const output = lines.slice(0, length);
    shell.updateResult({
      content: [{ type: "text", text: output.join("\n") }],
      isError: false,
    });
    for (const expanded of [false, true]) {
      shell.setExpanded(expanded);
      const rows = shell
        .render(80)
        .map((row) => stripTerminalSequences(row).trim())
        .filter(Boolean);
      const [heading, metadata, ...shown] = rows;
      assert.equal(heading, "$ cat report");
      assert.ok(metadata !== undefined);
      if (!expanded && length === 9) {
        assert.match(metadata, /^4 more lines · ≈\d+ tokens$/u);
        assert.deepEqual(shown, output.slice(-5));
      } else {
        assert.match(metadata, /^result 1 {2,}≈\d+ tokens$/u);
        assert.deepEqual(shown, output.slice(1));
      }
    }
  }
});

await test("resizing shell results keeps the natural command rows and exactly one separator", async (t) => {
  const { component } = await conversationFixture(t);
  const argument = "Q".repeat(44) + "界";
  const shell = component("shell_command", { command: `ls ${argument}\n` });
  shell.setArgsComplete();
  const exactFit = visibleWidth(`$ ls ${argument}`) + 2;
  const widths = [160, 80, exactFit, exactFit - 1, 32, 16, 12, 9, 8, 6, 5, 160];
  shell.updateResult({ content: [{ type: "text", text: "O1" }], isError: false }, true);
  const natural = new Map(
    widths.map((width) => {
      const rows = shell.render(width).map((row) => stripTerminalSequences(row).trimEnd());
      const firstOutput = rows.findIndex((row) => row.trim() === "O1");
      assert.ok(firstOutput > 0);
      assert.equal(rows[firstOutput - 1], "", "A partial one-line result has a blank separator");
      return [width, rows.slice(0, firstOutput - 1)];
    }),
  );
  shell.updateResult({
    content: [{ type: "text", text: "O1\nO2\nO3\nO4\nO5\nO6" }],
    isError: false,
    durationMs: 1250,
  });
  for (const expanded of [false, true]) {
    shell.setExpanded(expanded);
    for (const width of widths) {
      const rendered = shell.render(width);
      assert.ok(rendered.every((row) => visibleWidth(row) <= width));
      const rows = rendered.map((row) => stripTerminalSequences(row).trimEnd());
      const firstOutput = rows.findIndex((row) => /^O\d$/u.test(row.trim()));
      assert.ok(firstOutput > 0);
      assert.deepEqual(
        rows.slice(0, firstOutput - 1),
        natural.get(width),
        `Preserve the full command at ${String(width)} columns`,
      );
      const statusRow = rows[firstOutput - 1] ?? "";
      const status = statusRow.trim();
      if (status !== "")
        assert.equal(visibleWidth(statusRow), width - 1, "Right-align metadata to the last content cell");
      assert.doesNotMatch(status, /ctrl\+|to expand/u);
      if (width >= exactFit - 1) {
        assert.match(status, /≈\d+ tokens/u);
        assert.match(status, /1\.3s/u);
        assert.equal(status.includes("1 more line"), !expanded);
      }
      if (width === 6) assert.equal(status, "1.3s", "Four content cells fit the full duration");
      if (width === 5) assert.equal(status, "", "Three content cells cannot fit a whole field");
      assert.deepEqual(
        rows
          .slice(firstOutput)
          .map((row) => row.trim())
          .filter(Boolean),
        expanded ? ["O1", "O2", "O3", "O4", "O5", "O6"] : ["O2", "O3", "O4", "O5", "O6"],
      );
    }
  }
});

// Compare the colored rows so this also covers syntax/token colors and gutter alignment.
function codeRows(component: ToolExecutionComponent, width: number) {
  return component
    .render(width)
    .filter((row) => /computeRate|value \+=|return value/u.test(stripTerminalSequences(row)));
}

function assertPatchTitle(view: string) {
  assert.match(view.trimStart(), /^apply_patch\b/u);
  assert.equal(view.match(/\bapply_patch\b/gu)?.length, 1);
  assert.doesNotMatch(view, /^\s*(?:edit|Edit)\s/mu);
}

await test("apply_patch and Edit show the invoked name above the same contextual diff", processDeadline, async (t) => {
  const { cwd, ctx, component } = await conversationFixture(t);
  const path = "rates.ts";
  const before = "  value += 25;";
  const after = "  value += 50;";
  const original = [
    "export function computeRate(value: number) {",
    ...Array.from({ length: 7 }, (_, i) => `  value += ${String(i + 1)};`),
    before,
    "  return value;",
    "}",
    "",
  ].join("\n");
  const file = join(cwd, path);
  await writeFile(file, original);
  const replacement = {
    file_path: path,
    old_string: before,
    new_string: after,
    reason: "Apply the new rate.",
  };
  const claude = component("Edit", replacement);
  const edit = await replaceText(ctx, {
    path,
    oldText: before,
    newText: after,
    replaceAll: false,
    reason: replacement.reason,
  });
  assert.equal(edit.isError, false);
  claude.setArgsComplete();
  claude.updateResult(edit);
  assert.equal(await readFile(file, "utf8"), original.replace(before, after));
  await writeFile(file, original);
  const patch = [
    "*** Begin Patch",
    `*** Update File: ${path}`,
    `*** Reason: ${replacement.reason}`,
    "@@",
    `-${before}`,
    `+${after}`,
    "*** End Patch",
  ].join("\n");
  const codex = component("apply_patch", {
    patch: "*** Begin Patch\n*** Update File: rates.ts\n@@",
  });
  codex.setExpanded(true);
  const preview = plain(codex, 62);
  assertPatchTitle(preview);
  assert.match(preview, /rates\.ts/u);
  assert.doesNotMatch(preview, /\*\*\* (?:Begin Patch|Update File)|25 → 50/u);
  codex.updateArgs({ patch });
  assert.match(plain(codex, 62), /rates\.ts[^\n]+Apply the new rate\./u);
  codex.setArgsComplete();
  const patched = await applyPatch(ctx, patch);
  assert.equal(patched.isError, false);
  assert.equal(await readFile(file, "utf8"), original.replace(before, after));
  // Rendering a retained transcript must use the change that ran even after the file disappears.
  await rm(file);
  codex.updateResult(patched);
  for (const expanded of [false, true]) {
    claude.setExpanded(expanded);
    codex.setExpanded(expanded);
    for (const width of [62, 132]) {
      const view = plain(codex, width);
      const canonical = plain(claude, width);
      assertPatchTitle(view);
      assert.match(view, /rates\.ts[^\n]+Apply the new rate\./u);
      assert.match(canonical.trimStart(), /^Edit\s+rates\.ts/u);
      assert.match(canonical, /rates\.ts[^\n]+Apply the new rate\./u);
      assert.match(canonical, /╭ function computeRate/u);
      assert.match(canonical, /~\s*9 .*25 → 50/u);
      assert.match(canonical, /10 +return value/u);
      assert.deepEqual(codeRows(codex, width), codeRows(claude, width));
      assert.ok(codex.render(width).every((row) => visibleWidth(row) <= width));
      assert.doesNotMatch(view, /\*\*\* (?:Begin Patch|Update File|End Patch)/u);
    }
  }

  const issue = {
    path: file,
    state: "received",
    diagnostics: [
      {
        line: 9,
        column: 12,
        endLine: 9,
        endColumn: 14,
        severity: "warning",
        message: "Rate exceeds limit",
      },
    ],
  };
  const annotation = JSON.stringify({
    lsp: { files: [issue], omittedFiles: 0 },
  });
  const diagnostic = component("apply_patch", { patch });
  diagnostic.setArgsComplete();
  diagnostic.updateResult({
    ...patched,
    content: [...patched.content, { type: "text", text: annotation }],
    details: {
      ...patched.details,
      studioPatchDiagnostics: {
        files: [issue],
        contentIndex: patched.content.length,
        omittedFiles: 0,
      },
    },
  });
  const editDetails: unknown = edit.details;
  assert.ok(typeof editDetails === "object" && editDetails !== null);
  const annotatedEdit = component("Edit", replacement);
  annotatedEdit.setArgsComplete();
  annotatedEdit.updateResult({
    ...edit,
    content: [...edit.content, { type: "text", text: annotation }],
    details: {
      ...editDetails,
      studioDiagnostics: {
        snapshot: issue,
        contentIndex: edit.content.length,
      },
    },
  });
  for (const width of [62, 132]) {
    assert.deepEqual(codeRows(diagnostic, width), codeRows(annotatedEdit, width));
  }
  assert.match(plain(diagnostic, 132), /-\s*9 .*25;.*│.*\+\s*9 .*50;/u);
  assert.doesNotMatch(plain(diagnostic, 62), /│/u);
  const annotated = plain(diagnostic, 100);
  assert.equal(annotated.match(/Rate exceeds limit/gu)?.length, 1);
  assert.match(annotated, /value \+= 50;[\s\S]*Rate exceeds limit[\s\S]*return value/u);
  assert.doesNotMatch(annotated, /"lsp":/u);
});

await test(
  "multi-file patch rendering shows added and deleted source and preserves preflight errors",
  processDeadline,
  async (t) => {
    const { cwd, ctx, component } = await conversationFixture(t);
    const multiFile = [
      "*** Begin Patch",
      "*** Add File: active.ts",
      "*** Reason: Enable the active flag.",
      "+export const active = true;",
      "*** Delete File: archived.ts",
      "*** Reason: Retire the archived flag.",
      "*** End Patch",
    ].join("\n");
    await writeFile(join(cwd, "archived.ts"), "export const archived = false;\n");
    const multi = component("apply_patch", { patch: multiFile });
    assert.match(plain(multi, 100), /\+\s+active\.ts[^\n]+Enable the active flag\./u);
    multi.setArgsComplete();
    multi.setExpanded(true);
    const multiple = await applyPatch(ctx, multiFile);
    assert.equal(multiple.isError, false);
    assert.doesNotMatch(JSON.stringify(multiple.content), /export const archived/u);
    multi.updateResult(multiple);
    const applied = plain(multi, 100);
    assertPatchTitle(applied);
    assert.match(applied, /2 files *\n *\n *\+ active\.ts[^\n]+Enable the active flag\./u);
    assert.match(applied, /export const active = true; *\n *\n *archived\.ts/u);
    assert.match(applied, /^ *archived\.ts[^\n]+Retire the archived flag\./mu);
    assert.match(applied, /^ +1 +export const active = true/mu);
    assert.doesNotMatch(applied, /Added file|\+\s*1 +export const active/u);
    assert.match(applied, /export const archived = false/u);
    assert.doesNotMatch(applied, /\*\*\* (?:Add File|Delete File|End Patch)/u);

    const legacy = component("apply_patch", {
      patch: multiFile.replaceAll(/^\*\*\* Reason: .*\n/gmu, ""),
    });
    legacy.setArgsComplete();
    legacy.updateResult({ ...multiple, details: undefined });
    const replay = plain(legacy, 100);
    assertPatchTitle(replay);
    assert.match(replay, /\+\s+active\.ts/u);
    assert.doesNotMatch(replay, /Enable the active flag|\*\*\* Reason/u);

    // Replay the request after the deletion. Its failed preflight must stay visible.
    const failed = await applyPatch(ctx, multiFile);
    assert.equal(failed.isError, true);
    const error = component("apply_patch", { patch: multiFile });
    error.setArgsComplete();
    error.updateResult(failed);
    const failure = plain(error, 100);
    assertPatchTitle(failure);
    assert.match(failure, /archived\.ts[^\n]+Retire the archived flag\./u);
    assert.match(failure, /Cannot delete missing file 'archived\.ts'/u);
    assert.doesNotMatch(failure, /Success\. Updated|export const archived = false/u);
  },
);

await test(
  "the creation glyph follows the committed change, including edits without a preview",
  processDeadline,
  async (t) => {
    const { cwd, ctx, component } = await conversationFixture(t);
    await writeFile(join(cwd, "existing.txt"), "retained\n");
    const patch = [
      "*** Begin Patch",
      "*** Add File: generated.txt",
      "*** Reason: Store the generated sample.",
      `+${"x".repeat(70_000)}`,
      "*** Add File: existing.txt",
      "*** Reason: Include the missing example.",
      "+retained",
      "+example",
      "*** End Patch",
    ].join("\n");
    const output = await applyPatch(ctx, patch);
    assert.equal(output.isError, false, JSON.stringify(output.content));
    const card = component("apply_patch", { patch });
    card.setArgsComplete();
    card.updateResult(output);
    const view = plain(card, 100);
    assert.match(view, /^ +existing\.txt[^\n]+Include the missing example\./mu);
    assert.doesNotMatch(view, /\+\s+existing\.txt/u);
    assert.match(view, /\+\s*2 +example/u);
    assert.match(view, /^ +\+ generated\.txt[^\n]+Store the generated sample\./mu);
    assert.match(view, /2 files *\n *\n *\+ generated\.txt/u);
    assert.match(view, /Diff unavailable *\n *\n *existing\.txt/u);
    assert.doesNotMatch(view, /Added file/u);
  },
);
