import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  complete,
  completionSchema,
  fixtureHome,
  flat,
  messageText,
  outputArgument,
  readJson,
  PiTerminal,
  temporary,
  tool,
} from "./pi-terminal-fixture.ts";
import sage from "../resources/sage-midnight.json" with { type: "json" };
import sageUI from "../resources/sage-terminal-ui.json" with { type: "json" };

const requestFields = {
  blockedReason: "Publishing outside the workspace requires your consent.",
  action: "Publish the draft release notes to the project’s public changelog.",
  rationale: "Make the migration steps available to users before the release.",
};
const notes = "Keep the draft private until the release date.";
const outcomes = {
  approve: { decision: "approved" },
  deny: { decision: "denied" },
  notes: { decision: "denied", notes },
  cancel: { decision: "cancelled" },
};
const approvalCase = z.enum(["approve", "deny", "notes", "cancel", "blank"]);
const sessionEntry = z.object({
  message: z
    .object({ role: z.string(), toolCallId: z.string().optional(), details: z.unknown().optional() })
    .optional(),
});

const home = await temporary("studio-user-approval-");
let requests = 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(http) {
    requests++;
    const request = completionSchema.parse(await http.json());
    const last = request.messages.at(-1);
    assert(last !== undefined);
    if (last.role === "user") {
      assert(
        request.tools?.some((entry) => entry.function.name === "user_approval") === true,
        "User Approval was not exposed",
      );
      const prompt = messageText(last);
      const prefix = "Review this request for ";
      assert(prompt.startsWith(prefix), prompt);
      const call = approvalCase.parse(prompt.slice(prefix.length));
      const params = call === "blank" ? { ...requestFields, action: "\u200B\u2060" } : requestFields;
      return complete(tool("user_approval", params, call), request.model, "tool_calls");
    }
    assert.equal(last.role, "tool");
    const call = approvalCase.parse(last.tool_call_id);
    if (call === "blank") assert.match(messageText(last), /Each approval field needs visible text/u);
    else assert.deepEqual(JSON.parse(messageText(last)), outcomes[call]);
    return complete({ role: "assistant", content: `Received result for ${call}.` }, request.model);
  },
});
try {
  assert(server.port !== undefined);
  const { project, agent, env } = await fixtureHome(home, { port: server.port, useInstalledTheme: true });
  const installed = z.object({ theme: z.string() }).parse(await readJson(join(agent, "settings.json")));
  assert.equal(installed.theme, "sage-midnight");
  const session = join(home, "conversation.jsonl");
  const terminal = new PiTerminal({
    project,
    env,
    session,
    output: outputArgument(),
    columns: 100,
    rows: 18,
    captureColors: { foreground: sage.colors.text, background: sage.export.pageBg, ansiPalette: sageUI.ansi },
  });
  try {
    await terminal.wait(
      () => terminal.screen.display.some((line) => line.includes("~/project") && line.includes("tiny")),
      "Studio lead did not initialize",
      30_000,
    );

    const open = async (choice: z.infer<typeof approvalCase>) => {
      const prompt = `Review this request for ${choice}`;
      await terminal.send(prompt);
      await terminal.contains(prompt);
      await terminal.send("\r");
      await terminal.contains("◇ User Approval");
      for (const label of ["Approve", "Deny", "Deny with notes"]) await terminal.contains(label);
    };

    await open("approve");
    for (const label of ["Proposed action", "Why it was blocked", "Why this action is needed"])
      await terminal.contains(label);
    const review = terminal.screen.display.join("\n");
    const actionAt = review.indexOf("Proposed action");
    const blockerAt = review.indexOf("Why it was blocked");
    const rationaleAt = review.indexOf("Why this action is needed");
    const choiceAt = review.indexOf("Choose a response");
    assert(
      actionAt >= 0 && actionAt < blockerAt && blockerAt < rationaleAt && rationaleAt < choiceAt,
      "Approval review lost the action-first hierarchy or anchored decision bar",
    );
    const fieldRow = terminal.screen.display.findIndex((row) => row.includes("Proposed action"));
    const fieldColumn = terminal.screen.display[fieldRow]?.indexOf("Proposed action") ?? -1;
    assert(fieldRow >= 0 && fieldColumn >= 0, "Missing proposed action");
    assert.equal(
      terminal.screen.cell(fieldRow, fieldColumn).bg,
      sage.colors.userMessageBg.slice(1).toLowerCase(),
      "Approval is not using the installed Sage Midnight surface",
    );
    const buttonsRow = terminal.screen.display.findIndex((row) => row.includes("Deny with notes"));
    const buttonText = terminal.screen.display[buttonsRow] ?? "";
    assert(
      buttonsRow >= 0 && buttonText.includes("✓") && buttonText.includes("✕") && buttonText.includes("✎"),
      "Approval actions need distinct symbols",
    );
    const actionColor = (name: string) => {
      const column = buttonText.indexOf(name);
      assert(column >= 0, `Missing action ${name}`);
      return terminal.screen.cell(buttonsRow, column).fg;
    };
    assert.equal(actionColor("Approve"), sage.colors.success.slice(1).toLowerCase());
    assert.equal(actionColor("Deny"), sage.colors.error.slice(1).toLowerCase());
    assert.equal(actionColor("Deny with notes"), sage.colors.error.slice(1).toLowerCase());
    for (const value of Object.values(requestFields)) await terminal.contains(value);
    await terminal.send("\r");
    assert.equal(requests, 1, "Enter with no choice submitted a result");
    await terminal.send("\t");
    await terminal.contains("› ✓ Approve");
    await terminal.capture("user-approval");
    await terminal.send("\r");
    await terminal.contains("Received result for approve.");

    await terminal.resize(36, 12);
    await open("notes");
    await terminal.contains("Scroll to review");
    await terminal.send("\t\r");
    await terminal.contains("› ✓ Approve");
    assert.equal(requests, 3, "Approval submitted before the full request was visible");
    for (let row = 0; row < 20 && terminal.text().includes("Scroll to review"); row++) await terminal.send("j");
    assert(!terminal.text().includes("Scroll to review"), terminal.text());
    await terminal.contains("release.");
    await terminal.send("\t\t");
    await terminal.contains("› ✎ Deny with notes");
    await terminal.capture("user-approval");
    await terminal.send("\r");
    await terminal.contains("Denial notes");
    await terminal.send("\r");
    await terminal.contains("Enter a note");
    await terminal.send(notes);
    await terminal.send("\x1b");
    await terminal.contains("› ✎ Deny with notes");
    await terminal.send("\r");
    await terminal.contains("release date.");
    await terminal.resize(80, 18);
    await terminal.contains(notes);
    await terminal.capture("user-approval-notes");
    await terminal.send("\r");
    await terminal.contains("Received result for notes.");

    await open("deny");
    await terminal.send("\t\t");
    await terminal.contains("› ✕ Deny");
    await terminal.send("\r");
    await terminal.contains("Received result for deny.");

    await open("cancel");
    await terminal.send("\x1b");
    await terminal.contains("Received result for cancel.");

    const messages = (await readFile(session, "utf8"))
      .trim()
      .split("\n")
      .flatMap((line) => {
        const { message } = sessionEntry.parse(JSON.parse(line));
        return message?.role === "toolResult" ? [message] : [];
      });
    assert.deepEqual(Object.fromEntries(messages.map((item) => [item.toolCallId, item.details])), outcomes);
    await terminal.send("Review this request for blank");
    await terminal.send("\r");
    await terminal.contains("Received result for blank.");
    assert(!flat(terminal.text()).includes("◇ User Approval"), "An invalid approval request opened a review");
  } finally {
    await terminal.close();
  }
} finally {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
console.log("Native User Approval verified all decisions, notes, cancellation, and narrow review.");
