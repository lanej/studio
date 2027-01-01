import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { quote, saveJson, type Fixture, type Report } from "./local_fixture.ts";
import {
  admittedModel,
  latch,
  textDelta,
  toolDelta,
  toolNames,
  type Delta,
} from "./local_provider.ts";
import { messageText, type CompletionRequest } from "./socrates_fixture.ts";
import type { ZellijTerminal } from "./zellij-terminal.ts";

const guidance = "Keep the change within the accepted path.";
const blocked = "Assigned worker: enter guidance or /quit.";

export class AssignmentProvider {
  readonly started = latch();
  readonly release = latch();
  requests = 0;
  async respond(request: CompletionRequest): Promise<Delta> {
    this.requests += 1;
    assert.deepEqual(toolNames(request), new Set(["assignment_probe"]));
    if (this.requests === 1) {
      this.started.open();
      await this.release.wait(45000, "Fixture did not release the first turn");
      return toolDelta("assignment-tool", "assignment_probe", {});
    }

    assert.equal(
      request.messages.filter(
        (message) => message.role === "user" && messageText(message) === guidance,
      ).length,
      1,
    );
    assert.ok(request.messages.some((message) => message.role === "tool"));
    return textDelta("Guidance applied in the assigned turn.");
  }
}

export async function exerciseAssignmentInput(
  fixture: Fixture,
  terminal: ZellijTerminal,
  lead: number,
  tab: number,
  report: Report,
  provider: AssignmentProvider,
): Promise<void> {
  const attempt = randomUUID();
  const work = fixture.options.work;
  const sessions = join(work, "assignment-sessions");
  const editorMarker = join(work, "external-editor-ran");
  const shellMarker = join(work, "shell-ran");
  const editor = join(work, "external-editor");
  await writeFile(editor, `#!/bin/sh\ntouch ${quote(editorMarker)}\n`, { mode: 0o700 });
  await saveJson(join(fixture.agent, "keybindings.json"), {
    "app.session.new": "f5",
    "app.session.resume": "f6",
  });
  const pane = Number(
    await terminal.request({
      action: "launch",
      tab,
      name: "assignment fixture",
      cwd: fixture.options.repository,
      args: [
        "PI_OFFLINE=1",
        `VISUAL=${editor}`,
        `EDITOR=${editor}`,
        process.execPath,
        join(fixture.options.root, "acceptance/assignment-input.ts"),
        attempt,
        sessions,
        admittedModel.provider,
        admittedModel.id,
      ],
    }),
  );
  const screen = async () => await terminal.capture(pane, { full: true });
  const typeLine = async (text: string, ...submit: number[]) => {
    await terminal.send(pane, text);
    await terminal.keys(pane, ...(submit.length === 0 ? [13] : submit));
  };
  const blockedCount = async () => (await screen()).split(blocked).length - 1;
  await terminal.until("Pi reached loopback provider", () => provider.started.opened);
  const matching = (await terminal.terminals()).filter((item) => item.tab_id === tab);
  assert.deepEqual(new Set(matching.map(({ id }) => id)), new Set([lead, pane]));
  assert.equal(matching.find(({ id }) => id === lead)?.is_focused, true);
  await typeLine(guidance);
  await terminal.until("native steer queue", async () => {
    const shown = await screen();
    return shown.includes("Steering:") && shown.includes(guidance);
  });
  const command = `touch ${quote(shellMarker)}`;
  for (const [index, text] of [
    `!${command}`,
    `!!${command}`,
    "/reload",
    "/resume",
    "/new",
    "/fork",
    "/tree",
  ].entries()) {
    await typeLine(text);
    await terminal.until(
      `blocked command ${String(index + 1)}`,
      async () => (await blockedCount()) === index + 1,
    );
    if (index === 0) {
      await writeFile(
        join(fixture.artifacts, "assignment-queued.ansi"),
        await terminal.capture(pane, { ansi: true }),
      );
    }
  }
  await typeLine(`!${command}`, ...Buffer.from("\x1b[13;3u"));
  await terminal.until(
    "blocked command through follow-up",
    async () => (await blockedCount()) === 8,
  );
  await terminal.keys(pane, 7);
  await terminal.keys(pane, ...Buffer.from("\x1b[15~"));
  await terminal.keys(pane, ...Buffer.from("\x1b[17~"));
  assert.match(await screen(), /Steering:/u);
  provider.release.open();
  await terminal.until("provider consumed guidance", async () =>
    (await screen()).includes("Guidance applied in the assigned turn."),
  );
  await terminal.keys(pane, 27);
  await terminal.pty.pty.pump(120);
  await terminal.keys(pane, 27);
  await terminal.pty.pty.pump(120);
  await typeLine("/quit");
  await terminal.until("assigned pane exited", async () =>
    (await terminal.terminals()).every((item) => item.id !== pane || item.exited),
  );
  const stale = "input for the exited pane";
  try {
    await terminal.send(pane, stale);
  } catch (error) {
    assert.match(String(error), /pane/iu);
  }
  assert.ok(!(await terminal.capture(lead, { full: true })).includes(stale));
  assert.equal(existsSync(editorMarker), false);
  assert.equal(existsSync(shellMarker), false);
  assert.equal(provider.requests, 2);
  const transcripts = (await readdir(sessions)).filter((path) => path.endsWith(".jsonl"));
  assert.equal(transcripts.length, 1);
  const [name] = transcripts;
  assert.ok(name !== undefined);
  const transcript = join(sessions, name);
  const entry = z.object({
    id: z.string().optional(),
    message: z
      .object({
        role: z.string(),
        content: z
          .union([z.string(), z.array(z.object({ text: z.string().optional() }))])
          .optional(),
      })
      .optional(),
  });
  const rows = (await readFile(transcript, "utf8"))
    .trim()
    .split("\n")
    .map((line) => entry.parse(JSON.parse(line)));
  assert.equal(rows[0]?.id, attempt);
  const inputs = rows.flatMap(({ message }) =>
    message?.role === "user" ? [messageText(message)] : [],
  );
  assert.deepEqual(inputs, ["Begin the assigned turn.", guidance]);
  await copyFile(transcript, join(fixture.artifacts, "assignment-transcript.jsonl"));
  report.assignment_input = { session: attempt, tab, pane, requests: 2 };
}
