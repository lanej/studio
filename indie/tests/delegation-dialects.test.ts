import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentRole } from "../config.ts";
import {
  contactInput,
  delegationTools,
  listPrefix,
  spawnInput,
} from "../model-tools/dialects/delegation.ts";
import { socratesGuidance } from "../socrates/guidance.ts";

const codex = delegationTools("openai.gpt-6.1-sol");
const claude = delegationTools("us.anthropic.claude-sonnet-4-6");

await test("native assignments use one read-only profile despite different naming and scheduling controls", () => {
  const task = {
    task_name: "retry_analyst",
    message: "Find the limit",
    agent_type: "reviewer",
    wait: false,
  };
  const assignment = {
    name: "retry_analyst",
    description: "Review retries",
    prompt: "Find the limit",
    subagent_type: "reviewer",
    run_in_background: true,
  };
  assert.equal(spawnInput(codex.spawn, task).role, AgentRole.Reviewer);
  assert.deepEqual(spawnInput(claude.spawn, assignment), spawnInput(codex.spawn, task));
  assert.equal(spawnInput(claude.spawn, { ...assignment, run_in_background: false }).wait, true);
  assert.equal(
    spawnInput(claude.spawn, { description: "Trace", prompt: "Inspect" }).role,
    AgentRole.Explorer,
  );
  assert.equal(spawnInput(codex.spawn, { task_name: "trace", message: "Inspect" }).wait, undefined);
  assert.throws(() => spawnInput(claude.spawn, { ...assignment, wait: true }), /disagree/u);
  assert.throws(() => spawnInput(codex.spawn, { ...task, agent_type: "worker" }));
  assert.throws(() => spawnInput(claude.spawn, { ...assignment, mode: "bypassPermissions" }));
  assert.throws(() => spawnInput(claude.spawn, task));
  assert.throws(() => spawnInput(codex.spawn, assignment));
  assert.throws(() => spawnInput(codex.spawn, { ...task, message: undefined }));
});

await test("a named follow-up addresses the same specialist across models", () => {
  const message = "Check the caller.";
  assert.deepEqual(
    contactInput(codex.followup, { target: "/root/retry_analyst", message }),
    contactInput(claude.followup, { to: "retry_analyst", summary: "Check caller", message }),
  );
  assert.throws(() => contactInput(claude.followup, { target: "retry_analyst", message }));
  assert.throws(() => contactInput(codex.followup, { target: " ", message }));
  const fallback = delegationTools("other");
  assert.equal(fallback.followup.name, "resume_agent");
  assert.equal(
    spawnInput(fallback.spawn, { role: "explorer", brief: "Inspect" }).role,
    AgentRole.Explorer,
  );
});

await test("both Morris examples follow the selected lead dialect", async () => {
  for (const family of [claude, codex]) {
    const prompt = await socratesGuidance(true, family.research);
    assert.ok(family.research !== undefined);
    assert.equal(prompt.split(family.research).length, 3);
    assert.doesNotMatch(prompt, /role: ?"explorer"|self-contained `brief`/u);
    if (family === claude) {
      assert.doesNotMatch(prompt, /spawn_agent/u);
    }
  }
});

await test("list tools expose native names and filter parameters", () => {
  assert.equal(codex.list.name, "list_agents");
  assert.equal(claude.list.name, "ListAgents");
  assert.equal(listPrefix(codex.list, {}), "");
  assert.equal(
    listPrefix(codex.list, { path_prefix: "/root/retry_analyst" }),
    "/root/retry_analyst",
  );
  assert.equal(listPrefix(claude.list, {}), "");
  assert.throws(() => listPrefix(claude.list, { path_prefix: "/root" }));
});
