import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentRole } from "../config.ts";
import {
  requireResearchDiscovery,
  researchAssignment,
  researchResponse,
} from "../delegation/research.ts";

await test("research requires a selected Morris discovery and the existing isolated Explorer role", () => {
  assert.equal(
    requireResearchDiscovery(AgentRole.Explorer, "research", "discovery-id"),
    "discovery-id",
  );
  assert.throws(
    () => requireResearchDiscovery(AgentRole.Reviewer, "research", "discovery-id"),
    /Explorer role/u,
  );
  assert.throws(
    () => requireResearchDiscovery(AgentRole.Explorer, "research", undefined),
    /Select a Morris/u,
  );
  assert.equal(requireResearchDiscovery(AgentRole.Reviewer, undefined, undefined), undefined);
});

await test("the child receives a standalone factual question and a fixed committed revision", () => {
  const question = "Why does task recovery sometimes duplicate a receipt?";
  const prompt = researchAssignment(question, "abc123");
  assert.match(prompt, /Morris independent research/u);
  assert.match(prompt, /Committed source revision: abc123/u);
  assert.match(prompt, /exact repository path and line numbers/u);
  assert.match(prompt, /uncommitted changes/u);
  assert.match(prompt, /Counterevidence or unresolved uncertainty/u);
  assert.match(prompt, /operator decision/u);
  assert.ok(!prompt.includes("prior conversation") && !prompt.includes("memory"));
});

await test("a delegated finding is revision-bound and never silently updates another discovery", () => {
  const answer = "Finding: receipt is deduplicated.\nEvidence: src/receipts.ts:40-53";
  const current = researchResponse("Receipt duplicates?", "deadbeef", answer, false);
  assert.match(current, /committed revision deadbeef/u);
  assert.match(current, /verify its source references/u);
  assert.match(current, /src\/receipts.ts:40-53/u);
  const stale = researchResponse("Receipt duplicates?", "deadbeef", answer, true);
  assert.match(stale, /selected discovery changed/u);
  assert.match(stale, /Do not apply this result/u);
});

await test("oversized child reports are explicitly truncated rather than mistaken for complete evidence", () => {
  const answer = researchResponse("Why?", "deadbeef", "A".repeat(6_200), false);
  assert.match(answer, /response truncated/u);
  assert.ok(answer.length < 7_000);
});
