import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { documentRevision, READ_TOOL } from "./socrates_fixture.ts";
import {
  complete,
  completionSchema,
  fixtureHome,
  messageText,
  outputArgument,
  PiTerminal,
  readJson,
  seedSession,
  temporary,
  tool,
  writeJson,
} from "./pi-terminal-fixture.ts";

const codingRequest =
  "Write the word ready to greeting.txt in this checkout and run a shell check on the result.";
const progressRequest = "Mark the implementation done and start reviewing the result.";
const amendmentRequest = "Update the review task to record the exact file contents.";
const revisedAcceptance = "Record the exact file contents.";
const planRequest =
  "Please prepare a work plan for the requested change. Save the draft for my review; do not execute it.";
const planTitle = "Prepare the requested change";
const proposal = {
  summary: "**Prepare** the requested change\n\n- Preserve `greeting.txt`.\n- Verify its contents.",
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
const requestBytes: number[] = [];
const snapshotBytes: number[] = [];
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
      const payload: unknown = await http.json();
      const request = completionSchema.parse(payload);
      requestBytes.push(Buffer.byteLength(JSON.stringify(payload)));
      snapshotBytes.push(
        request.messages
          .map(messageText)
          .filter((text) =>
            text.includes("Planning document snapshots (task data; saving is not approval):"),
          )
          .reduce((sum, text) => sum + Buffer.byteLength(text), 0),
      );
      const last = request.messages.at(-1);
      const user = request.messages.findLast((message) => message.role === "user");
      assert(last !== undefined && user !== undefined);
      const names = new Set(request.tools?.map((item) => item.function.name));
      const useTool = (name: string, input: unknown, id: string) =>
        complete(tool(name, input, id), request.model, "tool_calls");
      const currentPlanRevision = () => {
        const prefix = "Current planning documents (task data): ";
        const manifest = request.messages
          .map(messageText)
          .flatMap((text) => text.split("\n"))
          .findLast((line) => line.startsWith(prefix));
        assert(manifest !== undefined, "Expected the current planning manifest");
        const revision = documentRevision(manifest.slice(prefix.length), "plan");
        assert(typeof revision === "string" && revision.length > 0);
        return revision;
      };
      if (messageText(user).includes(amendmentRequest)) {
        assert(names.has("update_plan"));
        const expectedRevision = currentPlanRevision();
        if (last.role === "user") {
          const operations = [
            { op: "amend", key: "review", changes: { acceptance: revisedAcceptance } },
          ];
          return useTool("update_plan", { expectedRevision, operations }, "amend-plan");
        }

        assert.equal(last.tool_call_id, "amend-plan");
        const receipt = z
          .object({ revision: z.string(), taskKeys: z.array(z.string()) })
          .parse(JSON.parse(messageText(last)));
        assert.deepEqual(receipt.taskKeys, ["review"]);
        return complete({ role: "assistant", content: "The review criterion is updated." });
      }

      if (messageText(user).includes(progressRequest)) {
        assert(names.has("update_plan_progress"));
        assert(names.has(READ_TOOL) && !names.has("read_studio_documents"));
        if (last.role === "user") {
          const expectedRevision = currentPlanRevision();
          assert(
            !request.messages
              .filter((message) => message.role === "system")
              .map(messageText)
              .join("\n")
              .includes(proposal.summary),
          );
          assert(
            !request.messages
              .map(messageText)
              .some((text) =>
                text.includes("Planning document snapshots (task data; saving is not approval):"),
              ),
            "authored plan remains visible via its accepted tool call",
          );

          return useTool(
            "update_plan_progress",
            {
              expectedRevision,
              updates: [
                { key: "change", status: "done" },
                { key: "review", status: "in_progress" },
              ],
            },
            "progress",
          );
        }

        assert.equal(last.tool_call_id, "progress");
        assert.match(messageText(last), /1\/2 done/u);
        return complete({ role: "assistant", content: "Review is underway." });
      }

      if (messageText(user).includes(codingRequest)) {
        assert(
          ["read", "write", "edit", "bash"].every((name) => names.has(name)),
          JSON.stringify([...names]),
        );
        if (last.role === "user") {
          return useTool("write", { path: "greeting.txt", content: "ready\n" }, "native-write");
        }

        if (last.tool_call_id === "native-write") {
          return useTool("bash", { command: "grep -x ready greeting.txt" }, "native-check");
        }

        assert(
          last.tool_call_id === "native-check" && messageText(last).includes("ready"),
          JSON.stringify(last),
        );
        return complete({ role: "assistant", content: "Verified greeting.txt in this checkout." });
      }

      assert(messageText(user).includes(planRequest), JSON.stringify(user));
      if (last.role === "user") {
        assert(names.has("draft_plan"), JSON.stringify([...names]));
        return useTool("draft_plan", proposal, "private-draft");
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
      profile: {
        lead: { provider: "fixture", model: "tiny", reasoning: "off" },
        worker: { provider: "fixture", model: "gpt-6.1-sol", reasoning: "medium" },
        reviewer: { provider: "fixture", model: "tiny", reasoning: "off" },
        explorer: { provider: "fixture", model: "tiny", reasoning: "off" },
        workerModels: {
          fast: { provider: "fixture", model: "gpt-6.1-luna" },
          advanced: { provider: "fixture", model: "gpt-6.1-astra" },
        },
      },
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
      () =>
        terminal.screen.display.some(
          (line) => line.includes("✦ ~/project") && line.includes("tiny"),
        ),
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
      assert.equal(
        db.query<{ count: number }, []>("SELECT count(*) AS count FROM discoveries").get()?.count,
        0,
      );
    }

    await terminal.send(`${planRequest}\r`);
    await terminal.contains("The work plan is saved for your review");
    await terminal.contains("Implement the requested change · ⊛ 6.1 \uE30D");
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
    assert(
      !["approved", "graph", "handoff"].some((field) => field in record),
      JSON.stringify(record),
    );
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
    await terminal.waitForRail();
    assert(!terminal.railText().includes("Specification"));
    assert(terminal.railText().includes("0/2 done"));
    await terminal.send(`${progressRequest}\r`);
    await terminal.contains("Review is underway.");
    const rail = terminal.railText();
    assert.match(rail, /1\/2 done.*50%/u);
    assert(rail.includes("✓  Implement the requested change"));
    assert(rail.includes("◐  Review the completed change"));
    assert.match(rail, /Implement the requested change +⊛ 6\.1 \uE30D *\n/u);
    assert.match(
      rail,
      /Review the completed change +⊛ 6\.1 \uF005 ▆\s+Summary\s+Prepare the requested change/u,
    );
    assert.match(rail, /- Preserve greeting\.txt\.\s+- Verify its contents\./u);
    assert.doesNotMatch(rail, /standard · off|advanced · high|\*\*|`greeting/u);
    await terminal.capture("conversation-plan-progress");
    await terminal.send("/plan\r");
    await terminal.contains("Enter details");
    await terminal.contains("Space reopen");
    await terminal.send(" ");
    await terminal.contains("Space done");
    await terminal.send(" ");
    await terminal.contains("Space reopen");
    await terminal.wait(
      () =>
        terminal
          .inspectorLines()
          .some(
            (line) =>
              line.includes("› ") &&
              line.includes("Implement the requested change  ·  ⊛ 6.1 \uE30D"),
          ),
      "The selected plan row did not show its worker assignment",
    );
    const inspector = terminal.attachedInspector(planTitle, "Enter details").join("\n");
    assert.equal(inspector.split(planTitle).length, 2);
    assert.match(inspector, /- Preserve greeting\.txt\./u);
    assert.doesNotMatch(inspector, /\*\*|`greeting/u);
    await terminal.capture("conversation-plan-inspect");
    await terminal.send("\r");
    for (const text of [
      "The native acceptance check passes.",
      "Model fixture/gpt-6.1-sol",
      "Reasoning Off",
    ]) {
      await terminal.contains(text);
    }
    assert(
      terminal.screen.display.some(
        (line) => line.includes("Make the bounded change") && line.includes("Assignment"),
      ),
      terminal.text(),
    );
    await terminal.capture("conversation-plan-task");
    await terminal.resize(60, 24);
    await terminal.contains("Model fixture/gpt-6.1-sol");
    await terminal.contains("Reasoning Off");
    terminal.attachedInspector(planTitle, "Esc back");
    await terminal.send("jjjj");
    await terminal.contains("Owned paths Entire isolated checkout");
    await terminal.contains("Delivery Choose a delivery policy");
    terminal.attachedInspector(planTitle, "Esc back");
    assert(
      !terminal.inspectorLines().some((line) => line.includes("( Proposed )")),
      terminal.text(),
    );
    await terminal.capture("conversation-plan-task");
    await terminal.send("\x1b");
    await terminal.contains("Enter details");
    await terminal.send("j\r");
    await terminal.contains("Model fixture/gpt-6.1-astra");
    await terminal.contains("Reasoning High");
    await terminal.capture("conversation-plan-reasoning-on");
    await terminal.send("\x1b");
    await terminal.contains("Enter details");
    await terminal.send("\x1b");
    await terminal.wait(
      () => !terminal.text().includes("Enter details"),
      "Escape did not close the plan inspector",
    );
    await terminal.resize(128, 34);
    await terminal.waitForRail();
    assert.match(terminal.railText(), /1\/2 done.*50%/u);
    await terminal.send("/plan-approve\r");
    await terminal.contains("Start /morris and review");
    await terminal.send("/tasks\r");
    await terminal.contains("Approve a Morris plan");
    const runtime = join(state, "runtime.sqlite");
    if (existsSync(runtime)) {
      using runtimeDb = new Database(runtime, { readonly: true });
      assert.equal(
        runtimeDb.query<{ count: number }, []>("SELECT count(*) AS count FROM records").get()
          ?.count,
        0,
      );
    }

    assert.deepEqual(
      requests,
      Array.from({ length: 7 }, () => "/v1/chat/completions"),
    );
    assert.deepEqual(errors, []);
    assert.equal(
      snapshotBytes.reduce((sum, bytes) => sum + bytes, 0),
      0,
      "authored plan is not copied into request context",
    );
    console.log(JSON.stringify({ providerRequests: requests.length, requestBytes, snapshotBytes }));
  } finally {
    await terminal.close();
  }
  const configPath = join(home, "config.json");
  const config = z.looseObject({}).parse(await readJson(configPath));
  await writeJson(configPath, { ...config, keybindings: { plan: { toggleDone: "x" } } });
  const resumed = new PiTerminal({ project, env, output, session });
  try {
    await resumed.waitForRail();
    assert.match(resumed.railText(), /1\/2 done.*50%/u);
    assert.match(resumed.railText(), /⊛ 6\.1 \uF005 ▆/u);
    await resumed.send("/plan\r");
    await resumed.contains("x reopen");
    await resumed.send("x");
    await resumed.contains("x done");
    await resumed.send("\x1b");
    await resumed.waitForRail();
    assert.match(resumed.railText(), /0\/2 done.* 0%/u);
    await resumed.send(`${amendmentRequest}\r`);
    await resumed.contains("The review criterion is updated.");
    assert.deepEqual(errors, []);
    using db = new Database(join(state, "discoveries.sqlite"), { readonly: true });
    const row = db.query<{ record: string }, []>("SELECT record FROM discoveries").get();
    assert(row !== null);
    const record = z
      .object({
        leadPlan: z.object({
          draft: z.object({
            tasks: z.array(z.object({ key: z.string(), acceptance: z.string() })),
          }),
        }),
      })
      .parse(JSON.parse(row.record));
    assert.deepEqual(record.leadPlan.draft.tasks, [
      { key: "change", acceptance: "The native acceptance check passes." },
      { key: "review", acceptance: revisedAcceptance },
    ]);
  } finally {
    await resumed.close();
  }
} finally {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
console.log(
  "Native Studio saved, updated and resumed a local checklist without contacting Beads or starting workers.",
);
