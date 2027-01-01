import assert from "node:assert/strict";
import { test } from "node:test";
import { create, clone, fromJson, toJson } from "@bufbuild/protobuf";
import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { createHash, randomUUID } from "node:crypto";
import { renameSync } from "node:fs";
import { createServer } from "node:http";
import { chmod, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { codexSubmission, listCodexSessions, probeCodexSession } from "../src/codex.js";
import {
  conversationDirectory,
  serveConversation,
  receiptFor,
  renderSubmission,
  validateSubmission,
} from "../src/conversation.js";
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
      if (!receipt) {
        throw new Error("No such receipt");
      }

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
    assert.equal(endpoint.editorAttached(), false, "Discovery alone must not signal attachment");
    await client.getSession({}, { headers: { "Copydesk-Attach": "previous-generation" } });
    assert.equal(endpoint.editorAttached(), false, "An old generation must not signal attachment");
    await client.getSession({}, { headers: { "Copydesk-Attach": identity.generation } });
    assert.equal(endpoint.editorAttached(), true, "Attachment must be visible to the host");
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
    assert.equal(
      (await client.submitMessages({ submission })).receipt?.state,
      SubmissionState.QUEUED,
    );
    assert.deepEqual(submissions, [submission]);
    assert.ok(renderSubmission(submission).includes(capturedText));
    assert.equal(
      (await client.getSubmission({ requestId: "request", target: identity })).receipt?.requestId,
      "request",
    );
    await assert.rejects(
      client.submitMessages({
        submission: { ...submission, target: { ...identity, generation: "other" } },
      }),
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
  assert.ok(
    renderSubmission(submission).indexOf("First") < renderSubmission(submission).indexOf("Second"),
  );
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
  const standalone = create(SessionDescriptionSchema, {
    identity,
    title: "Standalone",
    available: true,
  });
  assert.equal(
    fromJson(SessionDescriptionSchema, toJson(SessionDescriptionSchema, standalone)).zellij,
    undefined,
  );
});

await test("native Codex WebSocket queue admission and receipt reconciliation never replay input", async () => {
  const directory = await mkdtemp(
    join(process.platform === "darwin" ? "/private/tmp" : tmpdir(), "copydesk-codex-"),
  );
  const project = await realpath(directory);
  const socket = join(directory, "control.sock");
  const alias = join(directory, "advertised.sock");
  const replacementSocket = join(directory, "replacement.sock");
  const replacementAlias = join(directory, "replacement-alias.sock");
  const replacement = createServer();
  const requestId = randomUUID();
  const journal = join(
    conversationDirectory(),
    "codex-" + createHash("sha256").update(requestId).digest("hex") + ".json",
  );
  const http = createServer();
  const ws = new WebSocketServer({ server: http });
  const thread = {
    id: "codex-thread",
    cwd: project,
    name: "Fixture",
    status: { type: "idle" },
    archived: false,
  };
  let queued: Record<string, unknown> | undefined;
  let answered = false;
  let adds = 0;
  let retargetOnRead = false;
  ws.on("connection", (connection) => {
    connection.on("message", (data) => {
      const bytes = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      const message: unknown = JSON.parse(bytes.toString("utf8"));
      const req = isRecord(message) ? message : {};
      if (typeof req["id"] !== "number") {
        return;
      }

      const params = isRecord(req["params"]) ? req["params"] : {};
      let result: unknown;
      switch (req["method"]) {
        case "initialize":
          result = {};
          break;
        case "thread/list":
          result = { data: [thread], nextCursor: null };
          break;
        case "thread/read":
          if (retargetOnRead) {
            retargetOnRead = false;
            renameSync(replacementAlias, alias);
          }

          result = { thread };
          break;
        case "thread/queue/list":
          result = { data: queued && !answered ? [queued] : [] };
          break;
        case "thread/queue/add":
          adds++;
          queued = { clientUserMessageId: params["clientUserMessageId"], input: params["input"] };
          result = { queuedSubmission: queued };
          break;
        case "thread/turns/list":
          result = {
            data:
              answered && queued
                ? [
                    {
                      status: "completed",
                      items: [
                        {
                          type: "userMessage",
                          clientId: queued["clientUserMessageId"],
                          content: queued["input"],
                        },
                        { type: "agentMessage", id: "response", text: "Acknowledged." },
                      ],
                    },
                  ]
                : [],
          };
          break;
        default:
          connection.send(
            JSON.stringify({ id: req["id"], error: { code: -32601, message: "Unknown method" } }),
          );
          return;
      }
      connection.send(JSON.stringify({ id: req["id"], result }));
    });
  });

  function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  try {
    await new Promise<void>((resolve, reject) => {
      http.once("error", reject);
      http.listen(socket, () => {
        http.off("error", reject);
        resolve();
      });
    });
    const [direct] = await listCodexSessions(socket);
    await symlink(socket, alias);
    const [session] = await listCodexSessions(alias);
    assert.ok(session?.identity);
    assert.deepEqual(session.identity, direct?.identity);
    await rm(alias);
    await symlink("control.sock", alias);
    assert.deepEqual((await listCodexSessions(alias))[0]?.identity, session.identity);
    assert.equal(session.identity.project, project);
    assert.equal(session.identity.conversationId, thread.id);
    await probeCodexSession(session.identity, alias);
    await assert.rejects(
      probeCodexSession({ ...session.identity, generation: "stale" }, alias),
      /generation changed/u,
    );
    assert.equal(adds, 0, "A connection probe must not enqueue input");
    const submission = create(ConversationSubmissionSchema, {
      target: session.identity,
      requestId,
      messages: [
        { text: "First", references: [] },
        { text: "Second", references: [] },
      ],
    });
    assert.equal((await codexSubmission(submission, true, alias)).state, SubmissionState.QUEUED);
    assert.equal(adds, 1);
    assert.ok(queued);
    assert.deepEqual(queued["input"], [
      { type: "text", text: renderSubmission(submission), text_elements: [] },
    ]);
    assert.equal((await codexSubmission(submission, true, socket)).state, SubmissionState.QUEUED);
    assert.equal(adds, 1);
    answered = true;
    const receipt = await codexSubmission(submission, false, alias);
    assert.equal(receipt.state, SubmissionState.ANSWERED);
    assert.equal(receipt.responseId, "response");
    assert.equal(adds, 1);
    await assert.rejects(
      codexSubmission(
        { ...submission, target: { ...session.identity, generation: "stale" } },
        true,
        socket,
      ),
    );
    assert.equal(adds, 1);

    await new Promise<void>((resolve, reject) => {
      replacement.once("error", reject);
      replacement.listen(replacementSocket, () => {
        replacement.off("error", reject);
        resolve();
      });
    });
    let replacementConnections = 0;
    replacement.on("connection", () => {
      replacementConnections++;
    });
    await symlink(replacementSocket, replacementAlias);
    retargetOnRead = true;
    await assert.rejects(codexSubmission(submission, true, alias), /endpoint generation changed/u);
    for (const send of [true, false]) {
      await assert.rejects(
        codexSubmission(submission, send, alias),
        /endpoint generation changed/u,
      );
    }
    assert.equal(replacementConnections, 0);
    assert.equal(adds, 1);

    await rm(alias);
    await symlink(socket, alias);
    await chmod(directory, 0o770);
    try {
      await assert.rejects(listCodexSessions(alias), /target directory is not protected/u);
    } finally {
      await chmod(directory, 0o700);
    }
  } finally {
    if (replacement.listening) {
      await new Promise<void>((resolve) => {
        replacement.close(() => {
          resolve();
        });
      });
    }

    for (const client of ws.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => {
      ws.close(() => {
        resolve();
      });
    });
    if (http.listening) {
      await new Promise<void>((resolve) => {
        http.close(() => {
          resolve();
        });
      });
    }

    await rm(directory, { recursive: true, force: true });
    await rm(journal, { force: true });
  }
});

await test("Codex discovery rejects non-socket and dangling rendezvous paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "copydesk-path-"));
  const regular = join(directory, "not-a-socket");
  const alias = join(directory, "advertised.sock");
  try {
    await writeFile(regular, "");
    await assert.rejects(listCodexSessions(regular), /endpoint is not a Unix socket/u);
    await symlink(regular, alias);
    await assert.rejects(listCodexSessions(alias), /target is not a Unix socket/u);
    await rm(regular);
    await assert.rejects(listCodexSessions(alias), /ENOENT/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
