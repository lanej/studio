import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { discoverySchema, HandoffPhase } from "../discovery/model.ts";
import { supervisionRows } from "../discovery/supervision-panel.ts";
import { reserveSupervisionNotice, supervisionContext, supervisionStatus } from "../discovery/supervision.ts";
import { ExecutionPhase } from "../execution/phase.ts";
import { executionSchema, VerificationPhase } from "../execution/store.ts";

const project = crypto.randomUUID();
const revision = crypto.randomUUID();
const session = crypto.randomUUID();
const operation = crypto.randomUUID();
const record = discoverySchema.parse({
  id: crypto.randomUUID(),
  title: "Approved work",
  project: "/fixture",
  conversation: session,
  revision,
  leadPlan: {
    mode: "planning",
    draft: {
      summary: "Two approved tasks",
      tasks: [
        { key: "one", title: "First file", description: "Write it", acceptance: "Check it" },
        { key: "two", title: "Second file", description: "Write it", acceptance: "Check it", delivery: "pull-request" },
      ],
    },
  },
  approved: "approved",
  graph: { root: "work-root", one: "work-one", two: "work-two" },
  handoff: {
    operation,
    revision,
    digest: "approved",
    phase: HandoffPhase.Complete,
    target: {
      id: project,
      root: "/fixture",
      source: { projectId: project, url: "http://127.0.0.1:8080" },
      base: "main",
      beadsWorkspace: "/fixture",
      beadsDatabase: "fixture",
      profile: "work",
    },
    supervision: { session },
  },
});

function completed(bead: string) {
  return executionSchema.parse({
    id: crypto.randomUUID(),
    project,
    profile: "work",
    phase: ExecutionPhase.Complete,
    bead: {
      id: bead,
      title: "Completed file",
      status: "closed",
      revision: "latest",
      metadata: { "studio.graph": revision, "studio.approval": "approved" },
    },
    verification: { summary: "", check: ["/usr/bin/true"], exitCode: 0, gitHead: "old", gitState: "state", output: "" },
    check: ["/usr/bin/true"],
    verifier: { phase: VerificationPhase.Complete },
    integration: "integration",
    review: "reviewed",
    message: "Beads closure confirmed",
  });
}

await test("supervision excludes discovery dialogue but keeps the live notice and tool receipts", () => {
  const context = [
    { role: "user", content: "Design an event API with every assumption from this interview." },
    { role: "assistant", content: "Long discovery transcript and planning notes." },
    { role: "custom", customType: "unrelated", content: "Other agent state" },
    { role: "custom", customType: "studio:supervision", content: "Approved handoff notification" },
    { role: "assistant", content: "Inspect the approved graph", toolCallId: "inspect" },
    { role: "toolResult", content: "Current Beads receipts", toolCallId: "inspect" },
  ];
  assert.deepEqual(supervisionContext(context), context.slice(3));
});

await test("a fresh operator message supersedes older supervision context", () => {
  const context = [
    { role: "user", content: "Old discovery brief" },
    { role: "custom", customType: "studio:supervision", content: "Prior supervisor notice" },
    { role: "assistant", content: "Previous supervisor reply" },
    { role: "user", content: "Please inspect the currently blocked bead" },
    { role: "assistant", content: "Inspecting", toolCallId: "inspect" },
    { role: "toolResult", content: "Current Beads status", toolCallId: "inspect" },
  ];
  assert.deepEqual(supervisionContext(context), context.slice(3));
});

await test("supervision fails closed when no current operator input or trusted notice is present", () => {
  const context = [
    { role: "assistant", content: "Discovery-only answer" },
    { role: "toolResult", content: "Old result" },
    { role: "custom", customType: "unrelated", content: "Not a supervision notice" },
  ];
  assert.deepEqual(supervisionContext(context), []);
});

await test("unretained supervision notices can be retried while retained receipts stay acknowledged", () => {
  const ownership = discoverySchema.parse(record).handoff?.supervision;
  assert.ok(ownership);
  ownership.dispatched.push("approved", "earlier");
  ownership.received.push("earlier");
  const receipts = ["approved", "earlier", "new"];
  const first = reserveSupervisionNotice(ownership, receipts, 0);
  assert.ok(first);
  assert.deepEqual(first.receipts, ["approved", "new"]);
  assert.equal(reserveSupervisionNotice(ownership, receipts, 1), undefined);
  const retry = reserveSupervisionNotice(ownership, receipts, ownership.dispatch?.retryAt ?? 0);
  assert.ok(retry);
  assert.deepEqual(retry.receipts, first.receipts);
  assert.notEqual(retry.dispatch, first.dispatch);
  assert.deepEqual(ownership.dispatched, ["approved", "earlier", "new"]);
  ownership.received.push("approved", "new");
  assert.equal(reserveSupervisionNotice(ownership, receipts, ownership.dispatch?.retryAt ?? 0), undefined);
});

await test("a goal reports completion only from matching verification, review and delivery receipts", () => {
  const one = completed("work-one");
  const two = completed("work-two");
  const unrelated = completed("work-other");
  assert.equal(supervisionStatus(record, [unrelated])?.complete, 0);
  assert.equal(supervisionStatus(record, [one, { ...two, project: crypto.randomUUID() }])?.complete, 1);
  assert.equal(supervisionStatus(record, [one, two])?.state, "Attention needed");
  assert.equal(supervisionStatus(record, [one, { ...two, merged: "merge" }])?.state, "Complete");
  const manual = executionSchema.parse({
    ...one,
    check: [],
    verification: { ...one.verification, check: [], exitCode: null },
  });
  assert.equal(supervisionStatus(record, [manual, { ...two, merged: "merge" }])?.state, "Complete");
  assert.equal(
    supervisionStatus(record, [
      { ...manual, review: undefined },
      { ...two, merged: "merge" },
    ])?.state,
    "Attention needed",
  );
});

await test("a pending or uncertain handoff has no dispatchable supervision receipts", () => {
  const handoff = record.handoff;
  assert.ok(handoff !== undefined);
  for (const phase of [HandoffPhase.Pending, HandoffPhase.Uncertain]) {
    const goal = supervisionStatus({ ...record, handoff: { ...handoff, phase } }, []);
    assert.equal(goal?.state, "Queuing");
    assert.deepEqual(goal.receipts, []);
  }
  assert.equal(supervisionStatus({ ...record, handoff: { ...handoff, supervision: undefined } }, []), undefined);
});

await test("the supervision panel leads with the blocking evidence and wraps the whole message", () => {
  const waiting = completed("work-two");
  const status = supervisionStatus(record, [
    completed("work-one"),
    {
      ...waiting,
      phase: ExecutionPhase.Parked,
      reviewFinding: "The reviewer needs a second source to confirm the second file.",
      message: "Raw runtime diagnostics",
    },
  ]);
  assert.ok(status);
  for (const width of [34, 118]) {
    const { header, body } = supervisionRows(
      { ...status, title: record.title, root: record.graph?.["root"], noticePending: true },
      width,
      { fg: (_color, text) => text, bold: (text) => text },
    );
    assert.ok([...header, ...body].every((line) => visibleWidth(line) <= width));
    const text = stripTerminalSequences(body.join(" "));
    assert.match(
      text,
      /Needs attention.*Second file.*Changes requested.*work-two.*The reviewer needs a second source to confirm the second file.*Verified.*First file.*Commit integrat.*Root bead.*work-root/u,
    );
    assert.match(header.join(" "), /1\/2 verified.*1 needs attention/u);
    assert.doesNotMatch(text, /Raw runtime diagnostics/u);
  }
});

await test("the goal reports the verifier exit without printing raw launch diagnostics", () => {
  const attempt = completed("work-one");
  assert.ok(attempt.verification);
  const status = supervisionStatus(record, [
    {
      ...attempt,
      phase: ExecutionPhase.Parked,
      verification: {
        ...attempt.verification,
        exitCode: 2,
        reason: "Private launch command",
        output: "Raw verifier output",
      },
    },
  ]);
  const row = status?.beads.find(({ id }) => id === "work-one");
  assert.ok(row);
  assert.equal(row.status, "Check failed");
  assert.match(row.detail ?? "", /Verification exited 2.*Studio dashboard/u);
  assert.doesNotMatch(row.detail ?? "", /Private launch command|Raw verifier output/u);
});
