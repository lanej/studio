import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { loadConfig } from "../config.ts";
import { fixtureHome, outputArgument, PiTerminal, readJson, temporary } from "./pi-terminal-fixture.ts";

const home = await temporary("studio-idle-settings-");
try {
  const { project, agent, env } = await fixtureHome(home, {
    config: {
      idleTrim: { enabled: true },
      idleCompaction: { enabled: true },
      integrations: { conversationApi: { enabled: false } },
    },
  });
  const path = join(home, "config.json");
  const output = outputArgument();
  const terminal = new PiTerminal({ project, env, output, columns: 100, rows: 35 });
  const settings = async (term: PiTerminal) => {
    await term.send("/settings\r");
    await term.contains("Auto-compact");
    await term.contains("Idle compaction");
    await term.contains("Auto-trim");
  };
  const value = (term: PiTerminal, label: string, expected: boolean) =>
    term.wait(
      () =>
        term
          .text()
          .split("\n")
          .some((row) => row.includes(label) && row.trim().endsWith(String(expected))),
      label + " should be " + String(expected),
    );
  try {
    await terminal.contains("Attended");
    await terminal.pump(1200);
    await settings(terminal);
    for (const label of ["Auto-compact", "Idle compaction", "Auto-trim"]) {
      await value(terminal, label, true);
    }
    await terminal.capture("idle-policies-enabled", { firstRow: 18, lastRow: 35 });
    await terminal.send("\r");
    await value(terminal, "Auto-compact", false);
    await terminal.send("\x1b[B\r");
    await value(terminal, "Idle compaction", false);
    await terminal.send("\x1b[B\r");
    await value(terminal, "Auto-trim", false);
    assert.equal((await loadConfig(path)).idleCompaction.enabled, false);
    assert.equal((await loadConfig(path)).idleTrim.enabled, false);
    await terminal.capture("idle-policies-disabled", { firstRow: 18, lastRow: 35 });
    await terminal.send("\x1b");
    await settings(terminal);
    await value(terminal, "Auto-compact", false);
    await value(terminal, "Idle compaction", false);
    await value(terminal, "Auto-trim", false);
  } finally {
    await terminal.close();
  }
  const native = z
    .object({ compaction: z.object({ enabled: z.boolean() }) })
    .parse(await readJson(join(agent, "settings.json")));
  assert.equal(native.compaction.enabled, false);
  const reopened = new PiTerminal({ project, env, output, columns: 80, rows: 30 });
  try {
    await reopened.contains("Attended");
    await reopened.pump(1200);
    await settings(reopened);
    for (const label of ["Auto-compact", "Idle compaction", "Auto-trim"]) await value(reopened, label, false);
    await reopened.send("\r\x1b[B\r\x1b[B\r");
    for (const label of ["Auto-compact", "Idle compaction", "Auto-trim"]) await value(reopened, label, true);
    assert.equal((await loadConfig(path)).idleCompaction.enabled, true);
    assert.equal((await loadConfig(path)).idleTrim.enabled, true);
  } finally {
    await reopened.close();
  }
  console.log("Native Indie settings toggles persist and reopen independently.");
} finally {
  await rm(home, { recursive: true, force: true });
}
