import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import sage from "../resources/sage-midnight.json" with { type: "json" };
import terminalTheme from "../resources/sage-terminal-ui.json" with { type: "json" };
import { sageFixture } from "./markdown-theme.ts";
import { outputArgument, PiTerminal, seedSession, temporary } from "./pi-terminal-fixture.ts";

const commands = [
  'expected=729c3fa; gh pr checks 15 --repo lanej/studio --watch --fail-fast --interval 10 > /tmp/checks.log 2>&1 && test "$expected" = "$(gh pr view 15 --json headRefOid --jq .headRefOid)"; tail -15 /tmp/checks.log',
  "gh run list --limit 15 --json databaseId --jq '.[].databaseId' | tail -15 || gh run view --log",
  "rg -n run . x",
];
const retainedOutput = "Retained fixture output; command was not executed.";
const heredocExamples = [
  ["PY", "allow_tag", "repo:EasyPost/tagged"],
  ["EOF", "allow_file", "repo:EasyPost/filename"],
] as const;
const heredocCommands = heredocExamples.map(
  ([marker, name, subject]) =>
    `cat >> /private/tmp/atlantis-live-wif-policy.py <<'${marker}'\ndef ${name}(subject):\n    return subject == "${subject}"\n${marker}`,
);
const failedOutput = [
  "./src/tasks.ts:5:export function run() {",
  "./src/tasks.ts:9:  return runner.start();",
  "./src/check.ts:1:import { run } from './tasks';",
  "./src/check.ts:8:  await run();",
  "./src/watch.ts:2:import { run } from './tasks';",
  "./src/watch.ts:4:watch(run);",
  "rg: x: No such file or directory (os error 2)",
];

function checkMetadata(terminal: PiTerminal, folded: boolean): void {
  const physical = terminal.screen.display;
  const lines = physical.map((line) => line.trim());
  const starts = lines.flatMap((line, index) => (line.startsWith("$ ") ? [index] : []));
  assert.equal(starts.length, commands.length, terminal.text());
  assert(!terminal.text().includes("Command exited with code"), terminal.text());
  for (const [index, start] of starts.entries()) {
    const failed = index === 2;
    const result = failed ? failedOutput.slice(folded ? 2 : 0) : [retainedOutput];
    const first = lines.indexOf(result[0] ?? "", start + 1);
    assert(first > start, terminal.text());
    assert.deepEqual(lines.slice(first, first + result.length), result);
    const row = physical[first - 1]?.trimEnd() ?? "";
    const metadata = row.match(
      failed ? /exit 2 · 1\.3s · (?:2 more lines · )?≈\d+ tokens$/u : /≈\d+ tokens(?: · 1\.3s)?$/u,
    );
    assert(metadata !== null, row);
    assert.equal(row.length, terminal.screen.columns - 1, row);
    const header = lines.slice(start, first - 1);
    const beforeMetadata = row.slice(0, metadata.index).trim();
    if (beforeMetadata !== "") header.push(beforeMetadata);
    const command = commands[index];
    assert(command !== undefined);
    const expected = `$ ${command}${failed ? "" : " (timeout 30s)"}`;
    assert.equal(header.join("").replaceAll(" ", ""), expected.replaceAll(" ", ""), terminal.text());
    assert.equal(metadata[0].includes("exit 2"), failed, row);
    assert.equal(metadata[0].includes("2 more lines"), failed && folded, row);
    assert.equal(metadata[0].includes("1.3s"), index > 0, row);
    const lastCommandLine = header.at(-1);
    assert(lastCommandLine !== undefined);
    const fits = lastCommandLine.length + 2 + metadata[0].length <= terminal.screen.columns - 2;
    assert.equal(beforeMetadata !== "", fits, terminal.text());
  }
}

const output = outputArgument();
const home = await temporary("st-sh-");
try {
  const { project, env } = await sageFixture(home);
  const session = (
    await seedSession(
      `
import { SessionManager } from "@earendil-works/pi-coding-agent";
const session = SessionManager.create(${JSON.stringify(project)});
session.appendMessage({ role: "user", content: "Inspect these retained tool headers. No commands run during this check.", timestamp: Date.now() });
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
for (const [index, command] of ${JSON.stringify(commands)}.entries()) {
  const call = { type: "toolCall", id: "shell-" + index, name: "bash", arguments: index === 2 ? { command } : { command, timeout: 30 } };
  session.appendMessage({ role: "assistant", content: [call], api: "openai-completions", provider: "fixture", model: "tiny", usage, stopReason: "toolUse", timestamp: Date.now() });
  const failed = index === 2;
  const stdout = failed ? ${JSON.stringify(failedOutput.join("\n"))} : ${JSON.stringify(retainedOutput)};
  const text = failed ? stdout + "\\n\\nCommand exited with code 2" : stdout;
  session.appendMessage({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text }],
    structuredContent: { output: stdout, truncated: false, exit_code: failed ? 2 : 0 }, isError: failed,
    durationMs: index === 0 ? 249 : 1250, timestamp: Date.now() });
}
console.log(session.getSessionFile());`,
      env,
    )
  ).trim();
  for (const columns of [128, 60]) {
    const terminal = new PiTerminal({
      project,
      env,
      output,
      session,
      mode: "regular",
      columns,
      rows: 44,
      captureColors: {
        foreground: sage.colors.text,
        background: sage.export.pageBg,
        ansiPalette: terminalTheme.ansi,
      },
    });
    try {
      await terminal.contains(retainedOutput);
      await terminal.contains("timeout 30s");
      await terminal.contains("1.3s");
      await terminal.contains("tokens");
      assert(!terminal.text().includes("Took ") && !terminal.text().includes("0.2s"), terminal.text());
      terminal.assertStyledText("≈", { fg: "#b1b1b1" });
      await terminal.contains("exit 2");
      checkMetadata(terminal, true);
      for (const word of ["gh", "tail"])
        terminal.assertStyledText(word, { fg: sage.colors.syntaxFunction, bold: true });
      for (const word of [
        "--repo",
        "--watch",
        "--fail-fast",
        "--interval",
        "--json",
        "--jq",
        "--limit",
        "-15",
        "--log",
      ])
        terminal.assertStyledText(word, { fg: sage.colors.syntaxKeyword });
      const firstRow = terminal.screen.display.findIndex((line) => line.trimStart().startsWith("$ "));
      const lastRow = terminal.screen.display.findIndex((line) => line.trimStart().startsWith("rg: x:"));
      assert(firstRow >= 0 && lastRow > firstRow, terminal.text());
      await terminal.capture("shell-header", { firstRow: firstRow - 1, lastRow: lastRow + 2 });
      await terminal.send("\x0f");
      await terminal.contains("./src/tasks.ts:5:");
      checkMetadata(terminal, false);
    } finally {
      await terminal.close();
    }
  }
  const heredocSession = (
    await seedSession(
      `
import { SessionManager } from "@earendil-works/pi-coding-agent";
const session = SessionManager.create(${JSON.stringify(project)});
session.appendMessage({ role: "user", content: "Highlight both heredoc bodies as Python.", timestamp: Date.now() });
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
for (const [index, command] of ${JSON.stringify(heredocCommands)}.entries()) {
  const call = { type: "toolCall", id: "heredoc-" + index, name: "bash", arguments: { command } };
  session.appendMessage({ role: "assistant", content: [call], api: "openai-completions", provider: "fixture", model: "tiny", usage, stopReason: "toolUse", timestamp: Date.now() });
  session.appendMessage({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "Retained example; command was not executed." }], isError: false, timestamp: Date.now() });
}
console.log(session.getSessionFile());`,
      env,
    )
  ).trim();
  for (const columns of [128, 60]) {
    const terminal = new PiTerminal({
      project,
      env,
      output,
      session: heredocSession,
      mode: "regular",
      columns,
      rows: 44,
      captureColors: {
        foreground: sage.colors.text,
        background: sage.export.pageBg,
        ansiPalette: terminalTheme.ansi,
      },
    });
    try {
      const showsClosingMarker = (marker: string) =>
        terminal.screen.display.some((line) => line.trimStart().split(/\s/u, 1)[0] === marker);
      await terminal.contains("Retained example; command was not executed.");
      await terminal.pump(500);
      for (const [index, [marker, name, subject]] of heredocExamples.entries()) {
        await terminal.contains(`def ${name}(subject):`);
        await terminal.contains(`return subject == "${subject}"`);
        terminal.assertStyledText(name, { fg: sage.colors.syntaxFunction });
        terminal.assertStyledText(`"${subject}"`, { fg: sage.colors.syntaxString });
        assert(!showsClosingMarker(marker), terminal.text());
        const header = heredocCommands[index]?.split("\n")[0];
        assert(header !== undefined);
        await terminal.contains(header);
      }
      terminal.assertStyledText("return", { fg: sage.colors.syntaxExit });
      await terminal.capture("shell-heredoc");
      await terminal.send("\x0f");
      await terminal.wait(
        () => heredocExamples.every(([marker]) => showsClosingMarker(marker)),
        "Expanded calls lost their closing delimiters",
      );
      for (const command of heredocCommands)
        for (const line of command.split("\n")) await terminal.contains(line.trimStart());
      await terminal.capture("shell-heredoc-expanded");
      await terminal.send("\x0f");
      await terminal.wait(
        () => heredocExamples.every(([marker]) => !showsClosingMarker(marker)),
        "Heredoc previews did not return after collapsing",
      );
      for (const [, name] of heredocExamples) terminal.assertStyledText(name, { fg: sage.colors.syntaxFunction });
    } finally {
      await terminal.close();
    }
  }
  console.log(
    "Native Pi retained Bash headers keep commands and metadata together when they fit at 128 and 60 columns. Heredoc language tags and file destinations select Python colors in Sage Midnight and preserve the expanded source; no rendered commands executed.",
  );
} finally {
  await rm(home, { recursive: true, force: true });
}
