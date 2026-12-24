import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

const home = await temporary("indie-delegation-ui-");
const explorer = Promise.withResolvers<undefined>();
const reviewer = Promise.withResolvers<undefined>();
const held = Promise.withResolvers<undefined>();
let cancelId = "";
const seen = new Set<string>();
const reports: string[] = [];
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
    if (model !== "lead") {
      if (last.role !== "tool") {
        return complete(tool("read", { path: "queue.ts" }, "read_" + model), model, "tool_calls");
      }
      assert.match(text, /maxAttempts = 3/u);
      if (request.messages.some((message) => messageText(message).includes("Hold for cancellation"))) {
        seen.add("held");
        await held.promise;
      }
      seen.add(model);
      await (model === "explorer" ? explorer : reviewer).promise;
      return complete(
        {
          role: "assistant",
          content: model === "explorer" ? "Three attempts in queue.ts." : "No delay between retries.",
        },
        model,
      );
    }
    if (text === "Check the foreground setting") {
      return complete(
        tool("spawn_agent", { role: "explorer", brief: "Read queue.ts" }, "foreground"),
        model,
        "tool_calls",
      );
    }
    if (last.tool_call_id === "foreground") {
      assert.match(text, /Three attempts in queue.ts/u);
      return complete({ role: "assistant", content: "Foreground report confirmed." }, model);
    }
    if (text === "Override the setting") {
      return complete(
        tool("spawn_agent", { role: "explorer", wait: false, brief: "Hold for cancellation" }, "cancel"),
        model,
        "tool_calls",
      );
    }
    if (last.tool_call_id === "cancel") {
      const id = /^Started explorer ([a-f0-9]{8})/u.exec(text)?.[1];
      assert(id !== undefined);
      cancelId = id;
      return complete({ role: "assistant", content: "Waiting for cancellation." }, model);
    }
    if (text.startsWith("Inspect the retry")) {
      return complete(tool("spawn_agent", { role: "explorer", brief: assignments[0] }, "inspect"), model, "tool_calls");
    }
    if (last.tool_call_id === "inspect") {
      assert.match(text, /Started explorer/u);
      return complete(tool("spawn_agent", { role: "reviewer", brief: assignments[1] }, "review"), model, "tool_calls");
    }
    if (last.tool_call_id === "review") {
      assert.match(text, /Started reviewer/u);
      return complete(
        { role: "assistant", content: "I’ll check the caller while both agents inspect the queue." },
        model,
      );
    }
    if (text.includes("Three attempts in queue.ts.")) reports.push("explorer");
    if (text.includes("No delay between retries.")) reports.push("reviewer");
    return complete({ role: "assistant", content: "Report received." }, model);
  },
});

try {
  assert(server.port !== undefined);
  const roles = Object.values(AgentRole);
  const config = {
    profile: Object.fromEntries(roles.map((model) => [model, { provider: "fixture", model, reasoning: "off" }])),
    integrations: { worktrees: { enabled: true } },
    keybindings: { lead: { openAgents: "ctrl+;" } },
  };
  const { project, env } = await fixtureHome(home, {
    port: server.port,
    projectName: "queue",
    config,
    models: roles.map((id) => ({ id })),
  });
  env["XDG_STATE_HOME"] = join(home, "state");
  const git = (...args: string[]) => run("git", args, { cwd: project, env, timeout: 15_000 });
  await writeFile(
    join(project, "queue.ts"),
    "const maxAttempts = 3;\n\nexport function retry(attempt: number) {\n  return attempt < maxAttempts;\n}\n",
  );
  await writeFile(join(project, ".gitignore"), ".worktrees/\n");
  await git("add", "queue.ts", ".gitignore");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Add retry policy");
  const term = new PiTerminal({
    project,
    env,
    session: join(home, "lead.jsonl"),
    model: "fixture/lead",
    output: outputArgument(),
    columns: 100,
    rows: 27,
  });
  try {
    await term.wait(() => term.text().includes("~/queue") && term.text().includes("lead"), "Indie startup", 30_000);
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
    await term.contains("read only");
    await term.inspectorContains("maxAttempts = 3");
    await term.inspectorContains("› Explorer");
    await term.inspectorContains("Reviewer");
    await term.inspectorContains("Trace the retry limit");
    await term.send("\t");
    await term.inspectorContains("› Reviewer");
    await term.inspectorContains("fixture/reviewer");
    await term.inspectorContains("Review the retry policy");
    await captureFrom("reviewer", "I’ll check the caller");
    await term.resize(48, 22);
    await term.inspectorContains("maxAttempts = 3");
    assert.ok(footer().includes("✧ 2"));
    await term.capture("narrow");
    reviewer.resolve(undefined);
    await term.wait(
      () => reports.includes("reviewer") && term.text().includes("complete") && footer().includes("✧ 1"),
      "Reviewer should finish while being inspected",
      15_000,
    );
    await term.inspectorContains("No delay between retries.");
    await term.send("\x1b");
    await term.contains(draft);
    assert.ok(footer().includes("✧ 1"));
    await term.resize(100, 27);
    await term.send("\x15");
    await term.keys(["/agents", "\r"]);
    await term.inspectorContains("Trace the retry limit");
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
    await writeJson(join(home, "config.json"), { ...config, delegation: { background: false } });
    await term.keys(["Check the foreground setting", "\r"]);
    await term.contains("Foreground report confirmed.");
    await term.keys(["Override the setting", "\r"]);
    await term.wait(
      () => seen.has("held") && cancelId !== "" && footer().includes("✧ 1"),
      "A per-call override should start a background job",
      15_000,
    );
    await term.keys(["/agents stop " + cancelId, "\r"]);
    await term.wait(() => term.text().includes("cancelled") && !footer().includes("✧"), "Agent did not stop");
    await term.keys(["/agents " + cancelId, "\r"]);
    await term.inspectorContains("Child cancelled");
    await term.send("\x1b");
    console.log(
      "Concurrent delegation, footer counts, navigation, draft restoration, delivery, configuration and cancellation verified.",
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
