import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  complete,
  completionSchema,
  fixtureHome,
  messageText,
  outputArgument,
  PiTerminal,
  seedSession,
  temporary,
  tool,
} from "./pi-terminal-fixture.ts";

const codingRequest = "Write the word ready to greeting.txt in this checkout and run a shell check on the result.";
const planRequest =
  "Please prepare a work plan for the requested change. Save the draft for my review; do not execute it.";
const proposal = {
  summary: "Prepare the requested change",
  tasks: [
    {
      key: "change",
      title: "Implement the requested change",
      description: "Make the bounded change after operator approval.",
      acceptance: "The native acceptance check passes.",
      assignment: { capability: "standard", reasoning: "off" },
    },
    {
      key: "review",
      title: "Review the completed change",
      description: "Inspect the result against the agreed requirement.",
      acceptance: "Record the observed result.",
      assignment: { capability: "advanced", reasoning: "high" },
      blockedBy: ["change"],
    },
  ],
};

const requests: string[] = [];
const errors: unknown[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(http) {
    const path = new URL(http.url).pathname;
    requests.push(path);
    try {
      assert(
        http.method === "POST" && path === "/v1/chat/completions",
        `Unexpected fixture request ${http.method} ${path}`,
      );
      const request = completionSchema.parse(await http.json());
      const last = request.messages.at(-1);
      const user = request.messages.findLast((message) => message.role === "user");
      assert(last !== undefined && user !== undefined);
      const names = new Set(request.tools?.map((item) => item.function.name));
      const useTool = (name: string, input: unknown, id: string) =>
        complete(tool(name, input, id), request.model, "tool_calls");
      if (messageText(user).includes(codingRequest)) {
        assert(
          ["read", "write", "edit", "bash"].every((name) => names.has(name)),
          JSON.stringify([...names]),
        );
        if (last.role === "user") return useTool("write", { path: "greeting.txt", content: "ready\n" }, "native-write");
        if (last.tool_call_id === "native-write")
          return useTool("bash", { command: "grep -x ready greeting.txt" }, "native-check");
        assert(last.tool_call_id === "native-check" && messageText(last).includes("ready"), JSON.stringify(last));
        return complete({ role: "assistant", content: "Verified greeting.txt in this checkout." });
      }
      assert(messageText(user).includes(planRequest), JSON.stringify(user));
      if (last.role === "user") {
        assert(names.has("draft_implementation_plan"), JSON.stringify([...names]));
        return useTool("draft_implementation_plan", proposal, "private-draft");
      }
      assert(
        last.role === "tool" &&
          messageText(last).includes("Draft saved") &&
          !messageText(last).includes("/plan-approve"),
        JSON.stringify(last),
      );
      return complete({
        role: "assistant",
        content: "The work plan is saved for your review. Use /plan to inspect it.",
      });
    } catch (error) {
      errors.push(error);
      return new Response(String(error), { status: 500 });
    }
  },
});
const home = await temporary("st-plan-");
const output = outputArgument();
try {
  assert(server.port !== undefined);
  const { project, env, state } = await fixtureHome(home, {
    port: server.port,
    config: {
      beadsService: {
        url: `http://127.0.0.1:${String(server.port)}`,
        projectId: "a937016c-0f84-46a8-b579-333cbf926866",
      },
    },
  });
  const session = (
    await seedSession(
      `
import {SessionManager} from '@earendil-works/pi-coding-agent';
const session=SessionManager.create(process.argv[1]);
session.appendMessage({role:'user',content:'Fresh conversation',timestamp:Date.now()});
console.log(session.getSessionFile());
`,
      env,
      [project],
    )
  ).trim();
  const terminal = new PiTerminal({ project, env, output, session });
  try {
    await terminal.wait(
      () => terminal.screen.display.some((line) => line.includes("\u{F0104} ~/project") && line.includes("tiny")),
      "Native lead did not initialize",
    );
    await terminal.contains("Fresh conversation");
    await terminal.send(`${codingRequest}\r`);
    await terminal.contains("Verified greeting.txt in this checkout.");
    assert.equal(await readFile(join(project, "greeting.txt"), "utf8"), "ready\n");
    if (output !== undefined) {
      await terminal.resize(100, 26);
      await terminal.capture("direct-coding");
      await terminal.resize(128, 34);
    }
    const database = join(state, "discoveries.sqlite");
    if (existsSync(database)) {
      using db = new Database(database, { readonly: true });
      assert.equal(db.query<{ count: number }, []>("SELECT count(*) AS count FROM discoveries").get()?.count, 0);
    }
    await terminal.send(`${planRequest}\r`);
    await terminal.contains("The work plan is saved for your review");
    await terminal.contains("Implement the requested change · standard · off");
    assert.deepEqual(errors, []);
    using db = new Database(database, { readonly: true });
    const records = db.query<{ record: string }, []>("SELECT record FROM discoveries").all();
    assert.equal(records.length, 1);
    const row = records[0];
    assert(row !== undefined);
    const record = z
      .object({
        id: z.string(),
        project: z.string(),
        conversation: z.string(),
        leadPlan: z.object({ draft: z.object({ summary: z.string() }) }),
      })
      .loose()
      .parse(JSON.parse(row.record));
    assert.equal(record.project, project);
    assert.equal(record.leadPlan.draft.summary, proposal.summary);
    assert(!["approved", "graph", "handoff"].some((field) => field in record), JSON.stringify(record));
    const entries = (await readFile(session, "utf8"))
      .trim()
      .split("\n")
      .map((line) =>
        z
          .object({
            id: z.string().optional(),
            customType: z.string().optional(),
            data: z.unknown().optional(),
          })
          .parse(JSON.parse(line)),
      );
    const markers = entries.filter((entry) => entry.customType === "studio:discovery");
    assert.equal(markers.length, 1);
    assert.equal(z.object({ id: z.string() }).parse(markers[0]?.data).id, record.id);
    assert.equal(record.conversation, entries[0]?.id);
    await terminal.send("/plan\r");
    await terminal.contains("Enter details");
    await terminal.wait(
      () =>
        terminal
          .inspectorLines()
          .some((line) => line.includes("› ") && line.includes("Implement the requested change  ·  standard · off")),
      "The selected plan row did not show its worker assignment",
    );
    terminal.attachedInspector(proposal.summary, "Enter details");
    await terminal.capture("conversation-plan-inspect");
    await terminal.send("\r");
    for (const text of ["The native acceptance check passes.", "Capability Standard", "Reasoning Off"])
      await terminal.contains(text);
    assert(
      terminal.screen.display.some((line) => line.includes("Make the bounded change") && line.includes("Assignment")),
      terminal.text(),
    );
    await terminal.capture("conversation-plan-task");
    await terminal.resize(60, 24);
    await terminal.contains("Capability Standard");
    await terminal.contains("Reasoning Off");
    terminal.attachedInspector(proposal.summary, "Esc back");
    await terminal.send("jjjj");
    await terminal.contains("Owned paths Entire isolated checkout");
    await terminal.contains("Delivery Choose a delivery policy");
    terminal.attachedInspector(proposal.summary, "Esc back");
    assert(!terminal.inspectorLines().some((line) => line.includes("( Proposed )")), terminal.text());
    await terminal.capture("conversation-plan-task");
    await terminal.send("\x1b");
    await terminal.contains("Enter details");
    await terminal.send("j\r");
    await terminal.contains("Capability Advanced");
    await terminal.contains("Reasoning High");
    await terminal.capture("conversation-plan-reasoning-on");
    await terminal.send("\x1b");
    await terminal.contains("Enter details");
    await terminal.send("\x1b");
    await terminal.wait(() => !terminal.text().includes("Enter details"), "Escape did not close the plan inspector");
    await terminal.resize(128, 34);
    await terminal.send("/plan-approve\r");
    await terminal.contains("Start /socrates and review");
    await terminal.send("/tasks\r");
    await terminal.contains("Approve a Socrates plan");
    const runtime = join(state, "runtime.sqlite");
    if (existsSync(runtime)) {
      using runtimeDb = new Database(runtime, { readonly: true });
      assert.equal(runtimeDb.query<{ count: number }, []>("SELECT count(*) AS count FROM records").get()?.count, 0);
    }
    assert.deepEqual(
      requests,
      Array.from({ length: 5 }, () => "/v1/chat/completions"),
    );
    assert.deepEqual(errors, []);
  } finally {
    await terminal.close();
  }
} finally {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
console.log(
  "Native Studio wrote and checked a file, then saved and inspected a private plan without contacting Beads or starting workers.",
);
