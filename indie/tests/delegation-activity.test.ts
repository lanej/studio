import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { AgentRole, configSchema } from "../config.ts";
import { DelegateActivity, inBackground } from "../delegation/activity.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  belongsToLead,
  chooseName,
  matchesSpecialist,
  specialistName,
  specialistRoster,
  filterSpecialists,
  filterSpecialistPaths,
} from "../delegation/specialists.ts";
import { State, type Attempt } from "../delegation/contracts.ts";

await test("background delivery applies to ordinary TUI assignments only", () => {
  const defaults = configSchema.parse({}).delegation;
  assert.equal(inBackground(true, false, defaults.background), true);
  assert.equal(inBackground(true, false, defaults.background, true), false);
  assert.equal(inBackground(true, false, false), false);
  assert.equal(inBackground(true, false, false, false), true);
  assert.equal(inBackground(true, true, true, false), false);
  assert.equal(inBackground(false, false, true, false), false);
});

await test("parallel tool output stays with its call and only safe, bounded text reaches the native tool renderer", () => {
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
    agent.observe({
      type: "tool_execution_start",
      toolCallId: id,
      toolName: "read",
      args: { path: id + ".ts" },
    });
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
    agent.entries.flatMap((entry) => [entry.text, entry.tool?.result?.text]),
    ["read first.ts", "first output", "read second.ts", "second output"],
  );
  agent.observe({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "private" },
        { type: "text", text: "**Check** the timeout." },
      ],
      api: "openai-completions",
      model: "fixture",
      provider: "fixture",
      stopReason: "stop",
      timestamp: 0,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  });
  assert.deepEqual(agent.entries.at(-1)?.assistant?.content, [
    { type: "text", text: "**Check** the timeout." },
  ]);
  for (let i = 0; i < 50; i++) {
    start("more");
    finish("more", "line\n".repeat(100));
  }
  assert.equal(agent.entries.length, 48);
  assert.equal(agent.entries.at(-1)?.tool?.result?.text, "line\n".repeat(100).trimEnd());
  start("huge");
  finish("huge", "x".repeat(300000));
  assert.equal(agent.entries.at(-1)?.tool?.result?.text.length, 256 * 1024);
  agent.attempt.state = State.Uncertain;
  agent.finish("Missing receipt");
  assert.equal(agent.state, State.Uncertain);
  assert.equal(agent.entries.at(-1)?.kind, "error");
});

await test("specialist names survive lookup, collisions and legacy receipts", () => {
  const attempt: Attempt = {
    id: randomUUID(),
    parent: randomUUID(),
    role: AgentRole.Reviewer,
    model: "fixture/reviewer",
    reasoning: "off",
    source: "b".repeat(40),
    state: State.Complete,
    repository: "/project",
    name: chooseName([], AgentRole.Reviewer),
  };
  assert.equal(attempt.name, "reviewer");
  const second = chooseName([attempt], AgentRole.Reviewer);
  assert.equal(second, "reviewer_2");
  assert.equal(
    chooseName([attempt, { ...attempt, name: "REVIEWER_2" }], AgentRole.Reviewer),
    "reviewer_3",
  );
  assert.equal(chooseName([attempt], AgentRole.Explorer), "explorer");
  assert.equal(chooseName([attempt], AgentRole.Reviewer, "retry_analyst"), "retry_analyst");
  assert.equal(chooseName([attempt], AgentRole.Explorer, "My-Agent"), "My-Agent");
  assert.throws(() => chooseName([attempt], AgentRole.Explorer, "REVIEWER"), /resume_agent/u);
  for (const invalid of ["stop", "Stop", "bad name", "123", "x".repeat(33)]) {
    assert.throws(() => chooseName([], AgentRole.Reviewer, invalid));
  }
  assert.ok(matchesSpecialist({ ...attempt, name: "Atlas" }, "aTlAs"));
  assert.ok(matchesSpecialist(attempt, attempt.id.slice(0, 4)));
  assert.ok(!matchesSpecialist(attempt, attempt.id.slice(0, 3)));
  assert.equal(specialistName({ ...attempt, name: undefined }), "Agent-" + attempt.id.slice(0, 8));
  const parent = SessionManager.inMemory(attempt.repository);
  const ctx = { sessionManager: parent, cwd: attempt.repository };
  assert.ok(!belongsToLead(attempt, ctx));
  attempt.parent = parent.getSessionId();
  attempt.origin = parent.appendMessage({
    role: "user",
    content: "Review the queue",
    timestamp: Date.now(),
  });
  assert.ok(belongsToLead(attempt, ctx));
  assert.ok(!belongsToLead(attempt, { ...ctx, cwd: "/another" }));
  const running = new DelegateActivity(
    { ...attempt, state: State.Allocating },
    "Review the timeout",
  );
  const secondRecord = {
    ...attempt,
    id: randomUUID(),
    name: "timeout_analyst",
    assignment: "Investigate caller",
  };
  const records = [
    attempt,
    secondRecord,
    { ...attempt, id: randomUUID(), parent: "another" },
    { ...attempt, id: randomUUID(), repository: "/another" },
  ];
  const rows = specialistRoster(records, ctx, [running]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.running, true);
  assert.equal(rows[1]?.resumable, false);
  assert.equal(rows[0].assignment, "Review the timeout");
  assert.equal(filterSpecialists(rows, "TIMEOUT analyst")[0]?.name, "timeout_analyst");
  assert.equal(filterSpecialistPaths(rows, "/root/reviewer").length, 1);
  assert.equal(filterSpecialistPaths(rows, "/root/review").length, 0);
  parent.resetLeaf();
  assert.ok(!belongsToLead(attempt, ctx));
  assert.equal(specialistRoster(records, ctx, [running]).length, 0);
});
