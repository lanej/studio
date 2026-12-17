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

### No leaks <a id="r1"></a>

A rejected change must leave the queue empty.

**Acceptance**

- Two consecutive rejections leave zero events.

## Decisions

### Publish the worker <a id="d1"></a>

Publish the second task for review.

**Why** The worker changes the public interface.

**Uncertainty** The interface may change.

**Pull requests** selected

**Publish** [Dispatch](plan.md#dispatch)

**Merge** manual
`;
const task = `### Check grants <a id="grant"></a>

Read the current grant.

**Covers** [No leaks](spec.md#r1)

**Owns** \`api\`

**Done when** Rejections leave zero events.

**Verify** Inspect queue length.`;
const plan = `# Queue tests

Validate, then dispatch.

## Tasks

${task}

### Dispatch <a id="dispatch"></a>

Send accepted work.

**Covers** [No leaks](spec.md#r1)

**After** [Check grants](#grant)

**Owns** \`worker\`, \`test/queue\`

**Done when** Only authorized work reaches the consumer.

**Verify** Inspect all calls.

**Hold** Yes
`;
const parse = (text: string) => parseMorrisPlan(text, parseMorrisSpec(spec).requirements, ReasoningLevel.Medium);

await test("Markdown keeps stable links and derives ordered work, holds and selected delivery", () => {
  const draft = parse(plan);
  assert.deepEqual(parseMorrisSpec(spec).deliveryPolicy, {
    decisionId: "D1",
    pullRequests: "selected",
    publish: ["dispatch"],
    merge: "manual",
  });
  assert.deepEqual(draft.tasks[1]?.blockedBy, ["grant"]);
  assert.equal(draft.tasks[1].hold, true);
  assert.equal(draft.tasks[0]?.assignment?.reasoning, ReasoningLevel.Medium);
  assert.equal(draft.tasks[1].check, undefined);
  assert.equal(taskWaves(draft.tasks).get("dispatch"), 2);
  assert.deepEqual(parse(plan.replace("Check grants", "Refresh grants")).tasks[1], draft.tasks[1]);
  assert.deepEqual(parse(plan.replaceAll("\n", "\r\n")), draft);
});

await test("Only top-level Markdown controls work and invalid graphs fail validation", () => {
  const example = spec.replace("## Scope", "~~~md\n## Requirements\n### Example\n~~~\n\n## Scope");
  assert.deepEqual(parseMorrisSpec(example).requirements, parseMorrisSpec(spec).requirements);
  assert.throws(() => parse(plan.replace('id="dispatch"', 'id="grant"')), /Duplicate anchor/u);
  assert.throws(() => parse(plan.replace("**After**", "**Afer**")), /Unknown or repeated/u);
  assert.throws(() => parse(plan.replace("**Owns**", "**After** [Dispatch](#dispatch)\n\n**Owns**")), /cycle/u);
  assert.throws(() => parse(plan.replace("spec.md#r1", "spec.md#r2")), /plan.md:.*Check grants.*r2/u);
  assert.throws(
    () => parseMorrisSpec(spec.replace("Two consecutive rejections leave zero events.", "Verify it")),
    /observable/u,
  );
});
