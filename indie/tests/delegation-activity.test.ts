import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { AgentRole, configSchema } from "../config.ts";
import { DelegateActivity, inBackground } from "../delegation/activity.ts";
import { State } from "../delegation/contracts.ts";

await test("background delivery applies to ordinary TUI assignments only", () => {
  const defaults = configSchema.parse({}).delegation;
  assert.equal(inBackground(true, false, defaults.background), true);
  assert.equal(inBackground(true, false, defaults.background, true), false);
  assert.equal(inBackground(true, false, false), false);
  assert.equal(inBackground(true, false, false, false), true);
  assert.equal(inBackground(true, true, true, false), false);
  assert.equal(inBackground(false, false, true, false), false);
});

await test("parallel tool output stays with its call and only safe, bounded text reaches the inspector", () => {
  const agent = new DelegateActivity(
    {
      id: randomUUID(),
      role: AgentRole.Explorer,
      parent: randomUUID(),
      model: "fixture/explorer",
      reasoning: "low",
      source: "a".repeat(40),
      repository: "/project",
      state: State.Launching,
    },
    "Trace the timeout",
  );
  assert.equal(agent.state, State.Launching);
  agent.attempt.session = randomUUID();
  assert.equal(agent.state, "running");
  const start = (id: string) => {
    agent.observe({ type: "tool_execution_start", toolCallId: id, toolName: "read", args: { path: id + ".ts" } });
  };
  const finish = (id: string, text: string) => {
    agent.observe({
      type: "tool_execution_end",
      toolCallId: id,
      toolName: "read",
      result: {
        content: [
          { type: "text", text },
          { type: "thinking", text: "private" },
        ],
      },
      isError: false,
    });
  };
  start("first");
  start("second");
  finish("second", "\x1b[2Jsecond output\u202e");
  assert.equal(agent.activity, "read first.ts");
  finish("first", "first output");
  assert.deepEqual(
    agent.entries.map((entry) => entry.text),
    ["read first.ts", "first output", "read second.ts", "second output"],
  );
  for (let i = 0; i < 30; i++) {
    start("more");
    finish("more", "line\n".repeat(100));
  }
  assert.equal(agent.entries.length, 48);
  assert.equal(agent.entries.at(-1)?.text, "line\n".repeat(6) + "…");
  agent.attempt.state = State.Uncertain;
  agent.finish("Missing receipt");
  assert.equal(agent.state, State.Uncertain);
  assert.equal(agent.entries.at(-1)?.kind, "error");
});
