import assert from "node:assert/strict";
import { test } from "node:test";
import { create, clone, fromJson, toJson } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { createHash, randomUUID } from "node:crypto";
import { serveConversation, receiptFor, renderSubmission, validateSubmission } from "../src/conversation.js";
import {
  ConversationService,
  ConversationSubmissionSchema,
  SessionDescriptionSchema,
  SessionIdentitySchema,
  SubmissionState,
  type ConversationSubmission,
  type SubmissionReceipt,
} from "../src/generated/conversation/v1/conversation_pb.js";

await test("typed conversation input, exact identity, ordered snapshots and private native transport", async () => {
  const identity = create(SessionIdentitySchema, {
    provider: "indie",
    project: "/tmp/worktree",
    conversationId: "thread",
    generation: randomUUID(),
  });
  const submissions: ConversationSubmission[] = [];
  const receipts = new Map<string, SubmissionReceipt>();
  const endpoint = await serveConversation({
    describe: () => ({
      $typeName: "conversation.v1.SessionDescription",
      identity,
      title: "Fixture",
      available: true,
      reason: "",
    }),
    submit: (submission) => {
      submissions.push(clone(ConversationSubmissionSchema, submission));
      const receipt = receiptFor(submission, SubmissionState.QUEUED);
      receipts.set(submission.requestId, receipt);
      return receipt;
    },
    receipt: (id) => {
      const receipt = receipts.get(id);
      if (!receipt) throw new Error("No such receipt");
      return receipt;
    },
  });
  try {
    const client = createClient(
      ConversationService,
      createConnectTransport({
        baseUrl: "http://localhost",
        httpVersion: "1.1",
        nodeOptions: { socketPath: endpoint.socketPath, agent: false },
        useBinaryFormat: true,
      }),
    );
    assert.deepEqual((await client.getSession({})).session?.identity, identity);
    const capturedText = "const unsaved = 42;";
    const submission = create(ConversationSubmissionSchema, {
      target: identity,
      requestId: "request",
      messages: [
        {
          text: "Explain this",
          references: [
            {
              path: "src/a.ts",
              capturedText,
              digest: createHash("sha256").update(capturedText).digest("hex"),
              dirty: true,
              range: { startLine: 2, endLine: 2 },
            },
          ],
        },
        { text: "Also check the caller" },
      ],
    });
    assert.equal((await client.submitMessages({ submission })).receipt?.state, SubmissionState.QUEUED);
    assert.deepEqual(submissions, [submission]);
    assert.ok(renderSubmission(submission).includes(capturedText));
    assert.equal(
      (await client.getSubmission({ requestId: "request", target: identity })).receipt?.requestId,
      "request",
    );
    await assert.rejects(
      client.submitMessages({ submission: { ...submission, target: { ...identity, generation: "other" } } }),
    );
    const invalid = clone(ConversationSubmissionSchema, submission);
    const reference = invalid.messages[0]?.references[0];
    assert.ok(reference);
    reference.digest = "a".repeat(64);
    await assert.rejects(client.submitMessages({ submission: invalid }));
    assert.equal(submissions.length, 1);
  } finally {
    await endpoint.close();
  }
});

await test("immutable ordered message snapshots validate without transport", () => {
  const text = "unsaved line";
  const identity = create(SessionIdentitySchema, {
    provider: "indie",
    project: "/tmp/worktree",
    conversationId: "thread",
    generation: "activation",
  });
  const submission = create(ConversationSubmissionSchema, {
    target: identity,
    requestId: "request",
    messages: [
      {
        text: "First",
        references: [
          {
            path: "src/a.ts",
            capturedText: text,
            digest: createHash("sha256").update(text).digest("hex"),
            dirty: true,
            range: { startLine: 2, endLine: 2 },
          },
        ],
      },
      { text: "Second" },
    ],
  });
  assert.doesNotThrow(() => {
    validateSubmission(submission);
  });
  assert.ok(renderSubmission(submission).includes(text));
  assert.ok(renderSubmission(submission).indexOf("First") < renderSubmission(submission).indexOf("Second"));
  const invalid = clone(ConversationSubmissionSchema, submission);
  const reference = invalid.messages[0]?.references[0];
  assert.ok(reference);
  reference.path = "../outside";
  assert.throws(() => {
    validateSubmission(invalid);
  });
  reference.path = "src/a.ts";
  reference.digest = "0".repeat(64);
  assert.throws(() => {
    validateSubmission(invalid);
  });
  invalid.messages = [];
  assert.throws(() => {
    validateSubmission(invalid);
  });
});

await test("optional Zellij location is display context, not routing identity", () => {
  const identity = create(SessionIdentitySchema, {
    provider: "indie",
    project: "/tmp/worktree",
    conversationId: "thread",
    generation: "activation",
  });
  const session = create(SessionDescriptionSchema, {
    identity,
    title: "Review",
    available: true,
    zellij: { session: "shipping", pane: "4" },
  });
  const roundtrip = fromJson(SessionDescriptionSchema, toJson(SessionDescriptionSchema, session));
  assert.deepEqual(roundtrip.identity, identity);
  assert.equal(roundtrip.zellij?.session, "shipping");
  assert.equal(roundtrip.zellij.pane, "4");
  const standalone = create(SessionDescriptionSchema, { identity, title: "Standalone", available: true });
  assert.equal(fromJson(SessionDescriptionSchema, toJson(SessionDescriptionSchema, standalone)).zellij, undefined);
});
