import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  fixtureHome,
  outputArgument,
  PiTerminal,
  readJson,
  seedSession,
  temporary,
  writeJson,
} from "./pi-terminal-fixture.ts";

// This command and its timeout occupy 57 of the 58 content cells in the narrow pane.
const fullRowCommand = "printf " + "x".repeat(34);
const commands = [
  'expected=729c3fa; gh pr checks 15 --repo lanej/studio --watch --fail-fast --interval 10 > /tmp/checks.log 2>&1 && test "$expected" = "$(gh pr view 15 --json headRefOid --jq .headRefOid)"; tail -15 /tmp/checks.log',
  "gh run list --limit 15 --json databaseId --jq '.[].databaseId' | tail -15 || gh run view --log",
  fullRowCommand,
];
const retainedOutput = "Retained fixture output; command was not executed.";
const heading = `$ ${fullRowCommand} (timeout 30s)`;
const heredocExamples = [
  ["PY", "allow_tag", "repo:EasyPost/tagged"],
  ["EOF", "allow_file", "repo:EasyPost/filename"],
] as const;
const heredocCommands = heredocExamples.map(
  ([marker, name, subject]) =>
    `cat >> /private/tmp/atlantis-live-wif-policy.py <<'${marker}'\ndef ${name}(subject):\n    return subject == "${subject}"\n${marker}`,
);

function checkMetadata(terminal: PiTerminal, folded: boolean): void {
  const physical = terminal.screen.display;
  const lines = physical.map((line) => line.trim());
  const headings = lines.flatMap((line, index) => (line.endsWith("30s)") ? [index] : []));
  assert.equal(headings.length, commands.length, terminal.text());
  const last = headings.at(-1);
  assert(last !== undefined);
  assert.equal(lines[last], heading, terminal.text());
  headings.forEach((row, index) => {
    let metrics = lines[row + 1];
    let firstResult = lines[row + 2];
    assert(metrics !== undefined);
    assert.equal(physical[row + 1]?.trimEnd().length, terminal.screen.columns - 1, physical[row + 1]);
    if (index === 0 && terminal.screen.columns === 128) {
      [firstResult, metrics] = metrics.split(/ {2,}(?=≈)/u);
      assert(metrics !== undefined, terminal.text());
    }
    const fields = metrics.split(" · ");
    const tokens = fields.filter((field) => /^≈\d+ tokens$/u.test(field));
    assert.equal(tokens.length, 1, metrics);
    const expected = [...tokens, ...(index > 0 ? ["1.3s"] : []), ...(index === 2 && folded ? ["2 more lines"] : [])];
    assert.deepEqual(fields.toSorted(), expected.toSorted(), metrics);
    assert.equal(firstResult, index === 2 ? (folded ? "Retained line 3" : "Retained line 1") : retainedOutput);
  });
}

const output = outputArgument();
const home = await temporary("st-sh-");
try {
  const { agent, project, env } = await fixtureHome(home);
  const session = (
    await seedSession(
      `
import { SessionManager } from "@earendil-works/pi-coding-agent";
const session = SessionManager.create(${JSON.stringify(project)});
session.appendMessage({ role: "user", content: "Inspect these retained tool headers. No commands run during this check.", timestamp: Date.now() });
const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
for (const [index, command] of ${JSON.stringify(commands)}.entries()) {
  const call = { type: "toolCall", id: "shell-" + index, name: "bash", arguments: { command, timeout: 30 } };
  session.appendMessage({ role: "assistant", content: [call], api: "openai-completions", provider: "fixture", model: "tiny", usage, stopReason: "toolUse", timestamp: Date.now() });
  const text = index === 2 ? Array.from({ length: 7 }, (_, i) => "Retained line " + (i + 1)).join("\\n") : ${JSON.stringify(retainedOutput)};
  session.appendMessage({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text }], isError: false, durationMs: index === 0 ? 249 : 1250, timestamp: Date.now() });
}
console.log(session.getSessionFile());`,
      env,
    )
  ).trim();
  for (const columns of [128, 60]) {
    const terminal = new PiTerminal({ project, env, output, session, mode: "regular", columns, rows: 44 });
    try {
      await terminal.contains(retainedOutput);
      await terminal.contains("timeout 30s");
      await terminal.contains("1.3s");
      await terminal.contains("tokens");
      assert(!terminal.text().includes("Took ") && !terminal.text().includes("0.2s"), terminal.text());
      terminal.assertStyledText("≈", { fg: "#b1b1b1" });
      await terminal.contains(heading);
      await terminal.contains("Retained line 7");
      checkMetadata(terminal, true);
      for (const word of ["gh", "tail"]) terminal.assertStyledText(word, { fg: "syntaxFunction", bold: true });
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
        terminal.assertStyledText(word, { fg: "syntaxKeyword" });
      await terminal.capture("shell-header");
      await terminal.send("\x0f");
      await terminal.contains("Retained line 1");
      checkMetadata(terminal, false);
    } finally {
      await terminal.close();
    }
  }
  const settings = await readJson(join(agent, "settings.json"));
  assert(settings !== null && typeof settings === "object" && !Array.isArray(settings));
  await writeJson(join(agent, "settings.json"), { ...settings, theme: "sage-midnight" });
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
    const terminal = new PiTerminal({ project, env, output, session: heredocSession, mode: "regular", columns, rows: 44 });
    try {
      await terminal.contains("Retained example; command was not executed.");
      await terminal.pump(500);
      for (const [index, [marker, name, subject]] of heredocExamples.entries()) {
        await terminal.contains(`def ${name}(subject):`);
        await terminal.contains(`return subject == "${subject}"`);
        terminal.assertStyledText(name, { fg: "#8CC5CC" });
        terminal.assertStyledText(`"${subject}"`, { fg: "#B7CB91" });
        assert(!terminal.screen.display.some((line) => line.trim() === marker), terminal.text());
        await terminal.contains(heredocCommands[index]!.split("\n")[0]);
      }
      terminal.assertStyledText("return", { fg: "#ACC8B7" });
      await terminal.capture("shell-heredoc");
      await terminal.send("\x0f");
      await terminal.wait(
        () => heredocExamples.every(([marker]) => terminal.screen.display.some((line) => line.trim() === marker)),
        "Expanded calls lost their closing delimiters",
      );
      for (const command of heredocCommands) for (const line of command.split("\n")) await terminal.contains(line);
      await terminal.capture("shell-heredoc-expanded");
      await terminal.send("\x0f");
      await terminal.wait(
        () => heredocExamples.every(([marker]) => !terminal.screen.display.some((line) => line.trim() === marker)),
        "Heredoc previews did not return after collapsing",
      );
      for (const [, name] of heredocExamples) terminal.assertStyledText(name, { fg: "#8CC5CC" });
    } finally {
      await terminal.close();
    }
  }
  console.log(
    "Native Pi retained Bash headers wrap across full-width rows and align metadata at 128 and 60 columns. Heredoc language tags and file destinations select Python colors in Sage Midnight and preserve the expanded source; no rendered commands executed.",
  );
} finally {
  await rm(home, { recursive: true, force: true });
}
