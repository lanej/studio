import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { recordSchema } from "../delegation/contracts.ts";
import { AgentRole } from "../config.ts";
import { run } from "../process.ts";
import {
  complete,
  completionSchema,
  fixtureHome,
  messageText,
  outputArgument,
  PiTerminal,
  temporary,
  tool,
  writeJson,
} from "./pi-terminal-fixture.ts";

const codex = "gpt-5-lead";
const claude = "claude-lead";
const steer = "Confirm the retry limit and cite the path.";
const home = await temporary("indie-delegation-ui-");
const reading = Promise.withResolvers<undefined>();
const explorer = Promise.withResolvers<undefined>();
const reviewer = Promise.withResolvers<undefined>();
const held = Promise.withResolvers<undefined>();
let cancelId = "";
const seen = new Set<string>();
const reports: string[] = [];
const reference = "attempt  elapsed_ms  outcome\n" + "      3        1540  timeout\n".repeat(8900);
let summaryRequests = 0;
const assignments = ["Trace the retry limit in queue.ts", "Review the retry policy in queue.ts"];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(http) {
    const request = completionSchema.parse(await http.json());
    const last = request.messages.at(-1);
    assert(last !== undefined);
    const text = messageText(last);
    const model = request.model;
    assert(model !== undefined);
    if (model !== "lead" && model !== codex && model !== claude) {
      const history = request.messages.map(messageText).join("\n");
      if (!request.tools || request.tools.length === 0) {
        assert.equal(model, "reviewer");
        summaryRequests++;

        return complete(
          {
            role: "assistant",
            content: "Summary of the retry review. Preserve jitter in the caller.",
          },
          model,
        );
      }

      if (text === "Read the reference" || text === "Repeat the read") {
        return complete(
          tool(
            "read",
            { path: "reference.txt" },
            text === "Read the reference" ? "reference" : "repeat",
          ),
          model,
          "tool_calls",
        );
      }

      if (last.tool_call_id === "reference" || last.tool_call_id === "repeat") {
        assert.equal(text, reference);

        return complete(
          {
            role: "assistant",
            content:
              last.tool_call_id === "reference" ? "Reference loaded." : "Exact read recovered.",
          },
          model,
        );
      }

      if (text === "Keep first note" || text === "Keep second note") {
        assert.ok(history.includes(reference));

        return complete(
          {
            role: "assistant",
            content: text === "Keep first note" ? "First saved." : "Second saved.",
          },
          model,
        );
      }

      if (text === "Check after expiry" || text === "Check the warm prefix") {
        assert.ok(!history.includes(reference));
        assert.match(history, /Older file read omitted/u);
        assert.match(history, /First saved/u);

        return complete(
          {
            role: "assistant",
            content: text === "Check after expiry" ? "Expired read trimmed." : "Stable prefix.",
          },
          model,
        );
      }

      if (text === "Check after idle") {
        assert.ok(summaryRequests > 0);
        assert.match(history, /Summary of the retry review/u);
        return complete({ role: "assistant", content: "Idle summary verified." }, model);
      }

      if (text === steer) {
        assert.equal(model, "explorer");
        assert.match(history, /maxAttempts = 3/u);
        return complete({ role: "assistant", content: "Three attempts in queue.ts." }, model);
      }

      const followups = new Map([
        [
          "What happens if all clients retry together?",
          "They retry in lockstep. Add jitter to spread the next attempt.",
        ],
        [
          "Where would you add jitter?",
          "Add it in the caller, before scheduling the next attempt.",
        ],
        ["Do you still have the retry context?", "Yes. We discussed jitter in the caller."],
        ["Summarize the review for the lead", "The limit is three. Add jitter in the caller."],
      ]);
      const answer = followups.get(text);
      if (answer !== undefined) {
        assert.equal(model, "reviewer");
        assert.deepEqual(
          new Set(request.tools.map(({ function: fn }) => fn.name)),
          new Set(["read", "ls", "find", "grep"]),
        );
        assert.match(history, /maxAttempts = 3/u);
        assert.match(history, /No delay between retries/u);
        assert.doesNotMatch(history, /Also check the timeout path/u);
        if (text.startsWith("Do you still")) {
          assert.match(history, /before scheduling the next attempt/u);
        }

        return complete({ role: "assistant", content: answer }, model);
      }

      if (last.role !== "tool") {
        return complete(tool("read", { path: "queue.ts" }, "read_" + model), model, "tool_calls");
      }

      assert.match(text, /maxAttempts = 3/u);
      if (
        request.messages.some((message) => messageText(message).includes("Hold for cancellation"))
      ) {
        seen.add("held");
        await held.promise;
      }

      seen.add(model);
      if (model === "explorer") {
        reading.resolve(undefined);
      }

      await (model === "explorer" ? explorer : reviewer).promise;

      return complete(
        {
          role: "assistant",
          content: model === "explorer" ? "I checked the queue." : "No delay between retries.",
        },
        model,
      );
    }

    assert.doesNotMatch(
      request.messages.map(messageText).join("\n"),
      /Do you still have the retry context/u,
    );
    if (text === "Which limit should we keep?") {
      const history = request.messages.map(messageText).join("\n");
      assert.match(history, /Older file read omitted/u);
      assert.ok(!history.includes(reference));

      return complete(
        { role: "assistant", content: "Keep the three-attempt limit and add jitter." },
        model,
      );
    }

    if (!request.tools || request.tools.length === 0) {
      return complete(
        {
          role: "assistant",
          content: "The review confirmed a three-attempt limit. Add jitter before retrying.",
        },
        model,
      );
    }

    const tools = request.tools.map((entry) => entry.function.name);
    const instructions = request.messages
      .filter((entry) => ["system", "developer"].includes(entry.role))
      .map(messageText)
      .join("\n");
    if (model === codex) {
      for (const name of ["spawn_agent", "send_message", "followup_task", "list_agents"]) {
        assert.ok(tools.includes(name));
      }
      assert.ok(
        !tools.some((name) =>
          ["Agent", "SendMessage", "ListAgents", "resume_agent"].includes(name),
        ),
      );
      assert.match(instructions, /Use followup_task/u);
    }

    if (model === claude) {
      assert.ok(
        tools.includes("Agent") && tools.includes("SendMessage") && tools.includes("ListAgents"),
      );
      assert.ok(
        !tools.some((name) =>
          ["spawn_agent", "send_message", "followup_task", "resume_agent", "list_agents"].includes(
            name,
          ),
        ),
      );
      assert.match(instructions, /Use SendMessage/u);
    }

    if (text === "Try messaging the idle analyst") {
      return complete(
        tool(
          "send_message",
          { target: "retry_analyst", message: "Do not start another turn." },
          "idle",
        ),
        model,
        "tool_calls",
      );
    }

    if (last.tool_call_id === "idle") {
      assert.match(text, /idle.*followup_task/u);

      return complete(
        tool(
          "followup_task",
          {
            target: "/root/retry_analyst",
            message: "Summarize the review for the lead",
            wait: true,
          },
          "continue",
        ),
        model,
        "tool_calls",
      );
    }

    if (last.tool_call_id === "continue") {
      assert.match(text, /Add jitter in the caller/u);
      return complete({ role: "assistant", content: "Codex follow-up confirmed." }, model);
    }

    if (text === "Ask the retry analyst to summarize") {
      return complete(tool("ListAgents", {}, "retained"), model, "tool_calls");
    }

    if (last.tool_call_id === "retained") {
      assert.match(text, /"name":"retry_analyst"/u);
      assert.match(text, /"assignment":"Review the retry policy in queue.ts"/u);
      assert.match(text, /"agent_status":"complete"/u);
      assert.match(text, /"resumable":true/u);

      return complete(
        tool(
          "SendMessage",
          {
            to: "retry_analyst",
            summary: "Review findings",
            message: "Summarize the review for the lead",
            wait: true,
          },
          "resume",
        ),
        model,
        "tool_calls",
      );
    }

    if (last.tool_call_id === "resume") {
      assert.match(text, /Add jitter in the caller/u);

      return complete(
        { role: "assistant", content: "The retry analyst resumed with context." },
        model,
      );
    }

    if (text === "Check the foreground setting") {
      assert.equal(model, claude);

      return complete(
        tool(
          "Agent",
          {
            description: "Read the queue",
            prompt: "Read queue.ts",
            subagent_type: "Explore",
            run_in_background: false,
          },
          "foreground",
        ),
        model,
        "tool_calls",
      );
    }

    if (last.tool_call_id === "foreground") {
      assert.match(text, /I checked the queue/u);
      return complete({ role: "assistant", content: "Foreground report confirmed." }, model);
    }

    if (text === "Override the setting") {
      return complete(
        tool(
          "Agent",
          {
            description: "Test cancellation",
            prompt: "Hold for cancellation",
            run_in_background: true,
          },
          "cancel",
        ),
        model,
        "tool_calls",
      );
    }

    if (last.tool_call_id === "cancel") {
      const id = /^Started explorer ([a-f0-9]{8})/u.exec(text)?.[1];
      assert(id !== undefined);
      cancelId = id;

      return complete(
        tool("SendMessage", { to: id, message: "Keep waiting for cancellation." }, "live"),
        model,
        "tool_calls",
      );
    }

    if (last.tool_call_id === "live") {
      assert.match(text, /Queued a message/u);
      return complete({ role: "assistant", content: "Waiting for cancellation." }, model);
    }

    if (text.startsWith("Inspect the retry")) {
      return complete(
        tool("spawn_agent", { task_name: "queue_explorer", message: assignments[0] }, "inspect"),
        model,
        "tool_calls",
      );
    }

    if (last.tool_call_id === "inspect") {
      assert.match(text, /Started explorer .* named queue_explorer on /u);

      return complete(
        tool(
          "spawn_agent",
          { agent_type: "reviewer", task_name: "retry_analyst", message: assignments[1] },
          "review",
        ),
        model,
        "tool_calls",
      );
    }

    if (last.tool_call_id === "review") {
      assert.match(text, /Started reviewer .* named retry_analyst on /u);
      await reading.promise;

      return complete(
        tool("list_agents", { path_prefix: "/root/queue_explorer" }, "roster"),
        model,
        "tool_calls",
      );
    }

    if (last.tool_call_id === "roster") {
      assert.match(text, /"agent_name":"\/root\/queue_explorer"/u);
      assert.match(text, /"agent_status":"running"/u);
      assert.match(text, /"assignment":"Trace the retry limit in queue.ts"/u);
      assert.doesNotMatch(text, /retry_analyst/u);

      return complete(
        tool("send_message", { target: "queue_explorer", message: steer }, "steer"),
        model,
        "tool_calls",
      );
    }

    if (last.tool_call_id === "steer") {
      assert.match(text, /Queued a message for queue_explorer/u);

      return complete(
        {
          role: "assistant",
          content: "I’ll check the caller while both agents inspect the queue.",
        },
        model,
      );
    }

    if (text.includes("Three attempts in queue.ts.")) {
      reports.push("explorer");
    }

    if (text.includes("No delay between retries.")) {
      reports.push("reviewer");
    }

    return complete({ role: "assistant", content: "Report received." }, model);
  },
});

try {
  assert(server.port !== undefined);
  const roles = Object.values(AgentRole);
  const configuration = (lead: string) => ({
    profile: Object.fromEntries(
      roles.map((role) => [
        role,
        { provider: "fixture", model: role === AgentRole.Lead ? lead : role, reasoning: "off" },
      ]),
    ),
    integrations: { worktrees: { enabled: true } },
    keybindings: { lead: { openAgents: "ctrl+;" } },
  });
  const config = configuration(claude);
  const { project, env } = await fixtureHome(home, {
    port: server.port,
    projectName: "queue",
    config: configuration(codex),
    models: [...roles, codex, claude].map((id) => ({ id, contextWindow: 400000, maxTokens: 4096 })),
  });
  env["XDG_STATE_HOME"] = join(home, "state");
  const git = (...args: string[]) => run("git", args, { cwd: project, env, timeout: 15_000 });
  await writeFile(
    join(project, "queue.ts"),
    "const maxAttempts = 3;\n\nexport function retry(attempt: number) {\n  return attempt < maxAttempts;\n}\n",
  );
  await writeFile(join(project, ".gitignore"), ".worktrees/\n");
  await writeFile(join(project, "reference.txt"), reference);
  await git("add", "queue.ts", ".gitignore", "reference.txt");
  await git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "Add retry policy",
  );
  const launch = (lead: string, session = join(home, "lead.jsonl")) =>
    new PiTerminal({
      project,
      env,
      session,
      model: "fixture/" + lead,
      output: outputArgument(),
      columns: 100,
      rows: 32,
    });
  let term = launch(codex);
  try {
    await term.wait(
      () => term.text().includes("~/queue") && term.text().includes("lead"),
      "Indie startup",
      30_000,
    );
    const footer = () => term.screen.display.at(-1) ?? "";
    assert.ok(!footer().includes("✧"));
    await term.keys(["Inspect the retry limit and review the policy independently.", "\r"]);
    await term.wait(
      () => seen.size === 2 && term.text().includes("both agents") && footer().includes("✧ 2"),
      "Lead should advance while two children are held",
      30_000,
    );
    await term.contains("Explorer Trace the retry limit in queue.ts");
    await term.contains("Reviewer Review the retry policy in queue.ts");
    assert.ok(!term.text().includes("Sub-agents"));
    assert.ok(!term.text().includes("read queue.ts"));
    assert.equal(term.text().split("✧ 2").length, 2);
    const captureFrom = async (name: string, prefix: string) => {
      const first = term.screen.display.findIndex((row) => row.includes(prefix));
      assert(first >= 0);
      await term.capture(name, { firstRow: Math.max(0, first - 1), lastRow: term.screen.rows });
    };
    await captureFrom("agents", "Inspect the retry");
    const draft = "Also check the timeout path.";
    await term.send(draft);
    await term.keys(["\x1b[59;5u"]);
    await term.contains("Search specialists");
    await term.contains("queue_explorer");
    await term.contains("retry_analyst");
    await term.capture("agents-picker");
    await term.send("missing");
    await term.contains("No matching specialists");
    await term.send("\x1b");
    await term.contains(draft);
    await term.keys(["\x1b[59;5u"]);
    await term.contains("Search specialists");
    await term.keys(["queue_explorer", "\r"]);
    await term.contains("↳ queue_explorer");
    await term.resize(100, 27);
    assert.ok(footer().includes("↳ queue_explorer"));
    await term.contains("read queue.ts");
    assert.ok(!term.text().includes("maxAttempts = 3"));
    await term.send("\x0f");
    await term.contains("maxAttempts = 3");
    await term.send("\x0f");
    await term.keys(["Keep looking at the caller.", "\x1b[13;5u", "Check **timeouts** too."]);
    await term.contains("Check **timeouts** too.");
    await term.send("\t");
    await term.contains("↳ retry_analyst");
    await term.contains("Review the retry policy");
    assert.ok(!term.text().includes("Keep looking"));
    await term.keys(["What happens if all clients retry together?", "\r"]);
    await term.contains("Follow-up:");
    reviewer.resolve(undefined);
    await term.contains("They retry in lockstep.");
    await term.send("Where would you add jitter?");
    assert.ok(footer().includes("↳ retry_analyst"));
    assert.ok(!term.text().includes("Tab switch") && !term.text().includes("Assignment"));
    await term.capture("specialist");
    await term.send("\x1b[Z");
    await term.contains("Keep looking at the caller.");
    await term.contains("Check **timeouts** too.");
    await term.send("\t");
    await term.contains("Where would you add jitter?");
    await term.send("\r");
    await term.contains("before scheduling the next attempt.");
    await term.resize(48, 22);
    await term.contains("↳ retry_analyst");
    assert.ok(footer().includes("↳ retry_analyst") && footer().includes("✧ 1"));
    await term.capture("narrow");
    await term.send("\x1b");
    await term.contains(draft);
    assert.ok(footer().includes("✧ 1") && !footer().includes("↳"));
    await term.resize(100, 27);
    await term.send("\x15");
    await term.keys(["/agents queue_explorer", "\r"]);
    await term.contains("Keep looking at the caller.");
    await term.contains("Check **timeouts** too.");
    await term.send("\x1b");
    explorer.resolve(undefined);
    await term.wait(
      () => reports.includes("explorer") && !footer().includes("✧"),
      "Explorer report was not delivered",
      15_000,
    );
    assert.deepEqual(reports, ["reviewer", "explorer"]);
    await term.contains("Reviewer ✓ complete");
    await term.contains("Explorer ✓ complete");
    await term.capture("finished");
    await term.keys(["Try messaging the idle analyst", "\r"]);
    await term.contains("Codex follow-up confirmed.");
    await writeJson(join(home, "config.json"), { ...config, delegation: { background: false } });
    await term.keys(["/studio-profile", "\r"]);
    await term.wait(
      async () => (await readFile(join(home, "lead.jsonl"), "utf8")).includes(claude),
      "Switch the lead to Claude",
    );
    await term.keys(["Check the foreground setting", "\r"]);
    await term.contains("Foreground report confirmed.");
    await term.keys(["Override the setting", "\r"]);
    await term.wait(
      () => seen.has("held") && cancelId !== "" && footer().includes("✧ 1"),
      "A per-call override should start a background job",
      15_000,
    );
    await term.contains("Waiting for cancellation.");
    await term.keys(["/agents " + cancelId, "\r"]);
    await term.contains("Hold for cancellation");
    await term.keys(["Try again later", "\r"]);
    await term.contains("Follow-up:");
    await term.send("\x1b");
    await term.keys(["/agents stop " + cancelId, "\r"]);
    await term.wait(
      () => term.text().includes("cancelled") && !footer().includes("✧"),
      "Agent did not stop",
    );
    await term.keys(["/agents " + cancelId, "\r"]);
    await term.contains("Child cancelled");
    await term.contains("Try again later");
    await term.contains("Follow-up not sent");
    await term.send("\x1b");
    await term.close();
    term.screen.dispose();
    const attempts = join(home, "state/studio/attempts");
    const savedAnalyst = async () => {
      for (const file of await readdir(attempts)) {
        if (!file.endsWith(".json")) {
          continue;
        }

        const attempt = recordSchema.parse(
          JSON.parse(await readFile(join(attempts, file), "utf8")),
        );
        if (attempt.name === "retry_analyst") {
          return attempt;
        }
      }
      throw new Error("Missing named agent");
    };
    const before = await savedAnalyst();
    await writeFile(join(project, "reference.txt"), "newer revision");
    await git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-am",
      "Change reference",
    );
    term = launch(claude);
    await term.contains("~/queue");
    await term.keys(["/agents", "\r"]);
    await term.contains("Search specialists");
    await term.contains("retry_analyst");
    await term.resize(48, 22);
    await term.send("RETRY_ANALYST");
    await term.wait(
      () => term.text().includes("RETRY_ANALYST") && !term.text().includes("queue_explorer"),
      "Filter retained specialists at narrow width",
    );
    await term.capture("agents-picker-narrow");
    await term.send("\r");
    await term.resize(100, 27);
    await term.contains("↳ retry_analyst");
    await term.contains("before scheduling the next attempt.");
    await term.keys(["Do you still have the retry context?", "\r"]);
    await term.contains("We discussed jitter in the caller.");
    await term.capture("resumed");
    await term.send("\x1b");
    await term.keys(["Ask the retry analyst to summarize", "\r"]);
    await term.contains("The retry analyst resumed with context.");
    await captureFrom("claude", "Ask the retry analyst to summarize");
    const after = await savedAnalyst();
    assert.equal(after.sessionFile, before.sessionFile);
    assert.equal(after.session, before.session);
    assert.deepEqual(after.worktree, before.worktree);
    const cachePolicy = (ttlMs: number) => ({
      ...config,
      idleTrim: { cacheTtlMsByRoute: { "fixture/reviewer": ttlMs } },
    });
    await writeJson(join(home, "config.json"), cachePolicy(2000));
    await term.keys(["/agents retry_analyst", "\r"]);
    await term.contains("↳ retry_analyst");
    const follow = async (prompt: string, answer: string) => {
      await term.keys([prompt, "\r"]);
      await term.contains(answer);
      await term.wait(() => !footer().includes("✧ 1"), "Specialist did not settle");
    };
    await follow("Read the reference", "Reference loaded.");
    await follow("Keep first note", "First saved.");
    await follow("Keep second note", "Second saved.");
    await term.contains("Trim eligible in");
    await term.contains("Trim next turn");
    await writeJson(join(home, "config.json"), cachePolicy(60000));
    await follow("Check after expiry", "Expired read trimmed.");
    await term.contains("Trimmed 1 read");
    await term.capture("trimmed");
    await follow("Check the warm prefix", "Stable prefix.");

    await writeJson(join(home, "config.json"), {
      ...cachePolicy(60000),
      idleCompaction: { idleMs: 2000, minimumContextPercent: 1 },
    });
    await follow("Repeat the read", "Exact read recovered.");
    await term.contains("Compact eligible in");
    await term.contains("Compact on resume");
    assert.equal(summaryRequests, 0);
    await follow("Check after idle", "Idle summary verified.");
    await term.contains("Compacted ~");
    await term.capture("compacted");
    assert.ok(after.worktree && after.sessionFile !== undefined);
    const saved = await readFile(after.sessionFile, "utf8");
    assert.ok(saved.includes(JSON.stringify(reference)));
    assert.equal(saved.split('"type":"compaction"').length, 2);
    await rename(after.worktree.path, join(home, "retired-checkout"));
    await term.keys(["Recover this draft", "\r"]);
    await term.contains("original checkout is unavailable");
    await term.contains("Recover this draft");
    assert.equal((await readdir(attempts)).length, 4);
    await term.close();
    term.screen.dispose();
    await writeJson(join(home, "config.json"), {
      ...configuration("lead"),
      idleCompaction: { idleMs: 7000, minimumContextPercent: 10 },
      idleTrim: { cacheTtlMsByRoute: { "fixture/lead": 2000 } },
    });
    term = launch("lead", seedLead(project));
    await term.contains("Compact in");
    await term.contains("Trim next turn");
    await term.capture("lead-idle");
    await term.keys(["Which limit should we keep?", "\r"]);
    await term.contains("Keep the three-attempt limit and add jitter.");
    await term.contains("Trimmed 1 read");
    await term.capture("lead-trim");
    await term.wait(
      () => term.text().includes("Compacted ~"),
      "Lead idle compaction should report estimated context size",
      20000,
    );
    await term.capture("lead-compact");
    console.log(
      "Named specialists, cancellation, restart, pinned reads, warm reuse and idle policies in both sessions verified.",
    );
  } finally {
    await term.close();
    term.screen.dispose();
  }
} finally {
  explorer.resolve(undefined);
  reviewer.resolve(undefined);
  held.resolve(undefined);
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}

// Seed a saved daily session large enough for both policies. Run the actual
// resume, model request, idle timer and summary through the terminal.
function seedLead(cwd: string): string {
  const session = SessionManager.create(cwd, home);
  const timestamp = Date.now() - 5000;
  const ask = (content: string) => session.appendMessage({ role: "user", content, timestamp });
  const reply = (content: AssistantMessage["content"]) =>
    session.appendMessage({
      role: "assistant",
      content,
      provider: "fixture",
      model: "lead",
      api: "openai-completions",
      timestamp,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: content[0]?.type === "toolCall" ? "toolUse" : "stop",
    });
  ask("Check the retry logs.");
  reply([{ type: "toolCall", name: "read", id: "read_log", arguments: { path: "reference.txt" } }]);
  session.appendMessage({
    role: "toolResult",
    toolName: "read",
    toolCallId: "read_log",
    content: [{ type: "text", text: reference }],
    isError: false,
    timestamp,
  });
  reply([{ type: "text", text: "Every timeout occurred on the third attempt." }]);
  ask("Does the retry policy have a delay?");
  reply([{ type: "text", text: "No. All clients retry immediately." }]);
  ask("How can we avoid that?");
  reply([{ type: "text", text: "Add jitter before scheduling the next attempt." }]);
  const path = session.getSessionFile();
  assert.ok(path !== undefined);
  return path;
}
