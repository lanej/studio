import assert from "node:assert/strict";
import { test } from "node:test";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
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
const initial: DocumentSnapshot = {
  ref,
  revision: "a".repeat(64),
  markdown: renderPlan(draft),
  writable: true,
};
const revised: DocumentSnapshot = {
  ...initial,
  revision: "b".repeat(64),
  markdown: initial.markdown.replace("Verified result 3", "Verified changed result 3"),
};

function baseline(content: string | undefined): Message {
  assert(content !== undefined);
  return { role: "custom", customType: baselineType, display: false, timestamp: 0, content };
}

await test("unchanged content is not reinjected; deltas require a visible exact base", () => {
  const first = baseline(documentUpdates([], [initial]));
  assert.equal(documentUpdates([first], [initial]), undefined);
  const change = documentUpdates([first], [revised]);
  assert(change !== undefined);
  assert.ok(change.includes("Verified changed result 3"));
  assert.ok(change.includes("baseRevision"));
  assert.ok(change.length < initial.markdown.length / 3);
  assert.equal(documentUpdates([first, baseline(change)], [revised]), undefined);
  // Compaction or branch navigation can leave a delta without its base.
  const recovery = documentUpdates([baseline(change)], [revised]);
  assert(recovery?.includes(JSON.stringify(revised.markdown)) === true);
  assert.ok(
    documentUpdates([first], [{ ...initial, ref: { ...ref, ownerId: "other" } }])?.includes(
      initial.markdown.slice(0, 10),
    ) === true,
  );
  const protectedDocument = { ...revised, revision: "c".repeat(64), writable: false };
  const metadata = documentUpdates([first, baseline(change)], [protectedDocument]);
  assert(metadata?.includes('"patch":""') === true);
  assert.equal(
    documentUpdates([first, baseline(change), baseline(metadata)], [protectedDocument]),
    undefined,
  );
});

await test("a plan save receipt is compact and read history retains the baseline only if visible", () => {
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
  // The current turn can hold the only visible base after the fallback insertion point.
  const fallback = documentUpdates([read], [revised], 0);
  assert(fallback?.includes(JSON.stringify(revised.markdown)) === true);
  assert.equal(documentUpdates([read], [initial], 0), undefined);
  assert.notEqual(
    documentUpdates([{ ...read, content: [{ type: "text", text: "Output omitted" }] }], [initial]),
    undefined,
  );
  assert.notEqual(documentUpdates([{ ...read, isError: true }], [initial]), undefined);
  assert.equal(
    documentUpdates([{ ...read, toolName: "read_studio_documents" }], [initial]),
    undefined,
  );
  const user: Message = {
    role: "user",
    content: [{ type: "text", text: "Work now" }],
    timestamp: 1,
  };
  const context = baseline(documentUpdates([], [initial]));
  assert.deepEqual(positionDocumentBaselines([user, context]), [context, user]);
});

await test("a saved baseline precedes the custom turn that triggered it", () => {
  const trigger: Message = {
    role: "custom",
    customType: "fixture:frozen-discovery",
    display: false,
    timestamp: 1,
    content: "The operator froze the Morris specification.",
  };
  const context = baseline(documentUpdates([], [initial]));
  assert.deepEqual(positionDocumentBaselines([trigger, context]), [context, trigger]);
});

await test("current and historical draft calls both recover their accepted plan text", () => {
  for (const name of ["draft_plan", "draft_implementation_plan"]) {
    const call: Message = {
      role: "assistant",
      api: "openai-completions",
      provider: "fixture",
      model: "fixture",
      stopReason: "toolUse",
      timestamp: 0,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      content: [
        {
          type: "toolCall",
          id: "draft",
          name,
          arguments: z
            .record(z.string(), z.json())
            .parse({ ...draft, expectedRevision: "earlier" }),
        },
      ],
    };
    const receipt: Message = {
      role: "toolResult",
      toolCallId: "draft",
      toolName: name,
      content: [{ type: "text", text: "Draft saved." + planSaveReceipt(initial) }],
      details: {},
      isError: false,
      timestamp: 1,
    };
    assert.equal(documentUpdates([call, receipt], [initial]), undefined, name);
    assert.notEqual(
      documentUpdates([call, { ...receipt, isError: true }], [initial]),
      undefined,
      name,
    );
  }
});
