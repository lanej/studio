import assert from "node:assert/strict";
import { test } from "node:test";
import { ReasoningLevel } from "../config.ts";
import { parseMorrisPlan, parseMorrisSpec } from "../planning/markdown.ts";
import { taskWaves } from "../planning/graph.ts";

const spec = `# Queue isolation

Keep pending changes separate.

## Scope

- The local queue.

## Requirements

### No leaks

A rejected change must leave the queue empty.

**Acceptance**

- Two consecutive rejections leave zero events.

## Decisions

### Publish the worker

Publish the second task for review.

**Why** The worker changes the public interface.

**Uncertainty** The interface may change.

**Pull requests** selected

**Publish** [Dispatch](plan.md#dispatch)

**Merge** manual
`;
const task = `### Check grants

Read the current grant.

**Covers** [No leaks](spec.md#no-leaks)

**Owns** \`api\`

**Done when** Rejections leave zero events.

**Verify** Inspect queue length.`;
const plan = `# Queue tests

Validate, then dispatch.

## Tasks

${task}

### Dispatch

Send accepted work.

**Covers** [No leaks](spec.md#no-leaks)

**After** [Check grants](#check-grants)

**Owns** \`worker\`, \`test/queue\`

**Done when** Only authorized work reaches the consumer.

**Verify** Inspect all calls.

**Hold** Yes
`;
const parse = (text: string) => parseMorrisPlan(text, parseMorrisSpec(spec), ReasoningLevel.Medium);

await test("Markdown resolves heading links and derives ordered work, holds and selected delivery", () => {
  const draft = parse(plan);
  assert.deepEqual(parseMorrisSpec(spec).draft.deliveryPolicy, {
    decisionId: "D1",
    pullRequests: "selected",
    publish: ["dispatch"],
    merge: "manual",
  });
  assert.deepEqual(draft.tasks[1]?.blockedBy, ["check-grants"]);
  assert.equal(draft.tasks[1].hold, true);
  assert.equal(draft.tasks[0]?.assignment?.reasoning, ReasoningLevel.Medium);
  assert.equal(draft.tasks[1].check, undefined);
  assert.equal(taskWaves(draft.tasks).get("dispatch"), 2);
  const renamed = plan.replace("Check grants", "Refresh grants");
  assert.throws(() => parse(renamed), /After.*#check-grants/u);
  assert.deepEqual(parse(renamed.replace("#check-grants", "#refresh-grants")).tasks[1]?.blockedBy, [
    "refresh-grants",
  ]);
  assert.deepEqual(parse(plan.replaceAll("\n", "\r\n")), draft);
});

await test("Only top-level Markdown controls work and invalid graphs fail validation", () => {
  const example = spec.replace("## Scope", "~~~md\n## Requirements\n### Example\n~~~\n\n## Scope");
  assert.deepEqual(
    parseMorrisSpec(example).draft.requirements,
    parseMorrisSpec(spec).draft.requirements,
  );
  assert.throws(() => parse(plan.replace("### Dispatch", "### Check grants!")), /ambiguous/u);
  assert.throws(() => parse(plan.replace("**After**", "**Afer**")), /Unknown or repeated/u);
  assert.throws(
    () => parse(plan.replace("**Owns**", "**After** [Dispatch](#dispatch)\n\n**Owns**")),
    /cycle/u,
  );
  assert.throws(
    () => parse(plan.replace("spec.md#no-leaks", "spec.md#r2")),
    /plan.md:.*Check grants.*r2/u,
  );
  assert.throws(
    () =>
      parseMorrisSpec(spec.replace("Two consecutive rejections leave zero events.", "Verify it")),
    /observable/u,
  );
});

await test("Long headings use full links even when the runtime needs shorter task keys", () => {
  const long = plan
    .replace("### Check grants", "### Check grants before dispatching any work")
    .replace("#check-grants", "#check-grants-before-dispatching-any-work");
  const draft = parse(long);
  const first = draft.tasks[0];
  assert.ok(first);
  assert.ok(first.key.length <= 32);
  assert.deepEqual(draft.tasks[1]?.blockedBy, [first.key]);
  assert.throws(() => parse(plan.replace("### Dispatch", "### Send work")), /Publish.*#dispatch/u);
});

await test("Decision successors refer to headings, and a stale decision link fails closed", () => {
  const revised = spec
    .replace(
      "**Pull requests** selected",
      `**Status** superseded

### Keep changes local

Use fixtures only.

**Why** Avoid remote writes.

**Uncertainty** None

**Supersedes** [Publish the worker](#publish-the-worker)

**Pull requests** none`,
    )
    .split("**Publish**")[0];
  assert.ok(revised !== undefined);
  const result = parseMorrisSpec(revised);
  assert.equal(result.draft.decisions[1]?.supersedes, "D1");
  assert.equal(result.draft.deliveryPolicy?.decisionId, "D2");
  assert.throws(
    () => parseMorrisSpec(revised.replace("#publish-the-worker", "#missing")),
    /Supersedes/u,
  );
});
