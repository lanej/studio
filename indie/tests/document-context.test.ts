import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { renderPlan } from "../planning/codec.ts";
import {
  baselineType,
  documentUpdates,
  planSaveReceipt,
  positionDocumentBaselines,
} from "../planning/document-context.ts";
import { DocumentKind, DocumentOwnerKind, type DocumentSnapshot } from "../planning/model.ts";
import { draftSchema } from "../planning/plan.ts";

type Message = ContextEvent["messages"][number];
const ref = {
  ownerKind: DocumentOwnerKind.Discovery,
  ownerId: "plan-owner",
  conversationId: "session",
  project: "/project",
  kind: DocumentKind.Plan,
};
const draft = draftSchema.parse({
  summary: "A plan",
  tasks: Array.from({ length: 8 }, (_, index) => ({
    key: `task-${String(index)}`,
    title: `Work ${String(index)}`,
    description: `Implementation details ${String(index)} `.repeat(20),
    acceptance: `Verified result ${String(index)}`,
  })),
});
const initial: DocumentSnapshot = { ref, revision: "a".repeat(64), markdown: renderPlan(draft), writable: true };
const revised: DocumentSnapshot = {
  ...initial,
  revision: "b".repeat(64),
  markdown: initial.markdown.replace("Verified result 3", "Verified changed result 3"),
};
function baseline(content: string | undefined): Message {
  assert.ok(content);
  return { role: "custom", customType: baselineType, display: false, timestamp: 0, content };
}

test("unchanged content is not reinjected; deltas require a visible exact base", () => {
  const first = baseline(documentUpdates([], [initial]));
  assert.equal(documentUpdates([first], [initial]), undefined);
  const change = documentUpdates([first], [revised]);
  assert.ok(change);
  assert.ok(change?.includes("Verified changed result 3"));
  assert.ok(change?.includes("baseRevision"));
  assert.ok(change.length < initial.markdown.length / 3);
  assert.equal(documentUpdates([first, baseline(change)], [revised]), undefined);
  // Compaction or branch navigation can leave a delta without its base.
  const recovery = documentUpdates([baseline(change)], [revised]);
  assert.ok(recovery?.includes(JSON.stringify(revised.markdown)));
  assert.ok(
    documentUpdates([first], [{ ...initial, ref: { ...ref, ownerId: "other" } }])?.includes(
      initial.markdown.slice(0, 10),
    ),
  );
  const protectedDocument = { ...revised, revision: "c".repeat(64), writable: false };
  const metadata = documentUpdates([first, baseline(change)], [protectedDocument]);
  assert.ok(metadata?.includes('"patch":""'));
  assert.equal(documentUpdates([first, baseline(change), baseline(metadata)], [protectedDocument]), undefined);
});

test("a plan save receipt is compact and read history retains the baseline only if visible", () => {
  assert.ok(planSaveReceipt(initial).includes(initial.revision));
  assert.ok(planSaveReceipt(initial).length < 500);
  const read: Message = {
    role: "toolResult",
    toolCallId: "read",
    toolName: "read_planning_documents",
    content: [{ type: "text", text: JSON.stringify([initial]) }],
    isError: false,
    timestamp: 0,
    details: {},
  };
  assert.equal(documentUpdates([read], [initial]), undefined);
  assert.ok(documentUpdates([{ ...read, content: [{ type: "text", text: "Output omitted" }] }], [initial]));
  assert.ok(documentUpdates([{ ...read, isError: true }], [initial]));
  assert.equal(documentUpdates([{ ...read, toolName: "read_studio_documents" }], [initial]), undefined);
  const user: Message = { role: "user", content: [{ type: "text", text: "Work now" }], timestamp: 1 };
  const context = baseline(documentUpdates([], [initial]));
  assert.deepEqual(positionDocumentBaselines([user, context]), [context, user]);
});
