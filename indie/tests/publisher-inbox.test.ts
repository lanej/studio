import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { connectNodeAdapter } from "@connectrpc/connect-node";
import { SchedulerService } from "../generated/publisher/scheduler_pb.ts";
import { Attempts, attemptSchema, Phase } from "../execution/interactive-attempts.ts";
import { publicationRequest } from "../integrations/publisher-api.ts";
import { PublicationState } from "../generated/publisher/submissions_pb.ts";
import { readDeliveryInbox } from "../execution/interactive-delivery.ts";

await test("Indie saves each Publisher notice before acknowledgment and resumes with the socket cursor", async () => {
  const root = await mkdtemp("/tmp/studio-inbox-");
  const config = join(root, "config.json");
  const socket = join(root, "run.sock");
  const priorState = process.env["PUBLISHER_STATE"];
  const priorConfig = process.env["STUDIO_CONFIG"];
  process.env["PUBLISHER_STATE"] = root;
  process.env["STUDIO_CONFIG"] = config;
  const db = new Attempts(root);
  const id = randomUUID();
  const recipient = "fixture-lead";
  const prId = "fixture-pr";
  const url = "https://github.com/fixture/repo/pull/1";
  const head = "a".repeat(40);
  const first = {
    id: "notice-1",
    actionId: "action-1",
    recipientAgentId: recipient,
    body: "Changes reviewed",
    applicable: true,
  };
  const second = {
    id: "notice-2",
    workflowPrId: prId,
    recipientAgentId: recipient,
    body: "Ready for merge",
    readyHead: head,
    applicable: true,
  };
  const cursor = 9007199254740993n;
  const acknowledgments: string[] = [];
  const server = createServer(
    connectNodeAdapter({
      routes(router) {
        router.service(SchedulerService, {
          getServerInfo: () => ({ apiVersion: 2 }),
          getTrackedPullRequest: () => ({ pr: { id: prId, url, ownerAgentId: recipient } }),
          getAction: () => ({ action: { id: first.actionId, prId } }),
          listAgentMessages({ afterSequence, agentId }) {
            assert.equal(agentId, recipient);
            if (afterSequence === 0n) {
              return { messages: [first], hasMore: true, nextSequence: cursor };
            }

            assert.equal(afterSequence, cursor);
            return { messages: [second] };
          },
          acknowledgeMessage({ id: notice, agentId }) {
            assert.equal(agentId, recipient);
            assert.equal(db.get(id).delivery?.inbox[notice]?.acknowledged, false);
            acknowledgments.push(notice);
            return {};
          },
        });
      },
    }),
  );
  try {
    await writeFile(
      config,
      JSON.stringify({
        integrations: { publisher: { enabled: true, executable: process.execPath } },
      }),
    );
    server.listen(socket);
    await once(server, "listening");
    await chmod(socket, 0o600);
    const attempt = attemptSchema.parse({
      id,
      source: { url: "http://127.0.0.1:1", projectId: randomUUID() },
      bead: { id: "task", title: "Task", status: "in_progress", revision: "1" },
      revision: "1",
      check: [],
      profile: "personal",
      model: { provider: "openai-codex", model: "fixture", reasoning: "off" },
      live: false,
      processStarted: null,
      session: "fixture",
      pane: null,
      pid: null,
      transcript: null,
      phase: Phase.Verified,
      verification: null,
      message: "Published",
      reservation: {
        primary: root,
        root,
        holder: id,
        agent: "pi",
        branch: "task",
        baseRef: "main",
        baseCommit: head,
        attempted: true,
      },
      checkout: {
        primary: root,
        root,
        path: root,
        task_id: "task",
        owner_id: id,
        agent: "pi",
        branch: "task",
        created_at: "",
        base_ref: "main",
      },
      delivery: {
        requestId: "request",
        requestDigest: "digest",
        head,
        octoSubmission: "publication",
        url,
        pr: prId,
        agent: recipient,
      },
    });
    assert.equal(db.reserve(attempt), true);
    const inbox = await readDeliveryInbox(db, attempt);
    assert.deepEqual(
      inbox.receipts.map(({ id: notice }) => notice),
      [first.id, second.id],
    );
    assert.match(inbox.text, /Ready · a{40}/u);
    assert.deepEqual(await readDeliveryInbox(db, attempt), inbox);
    assert.deepEqual(acknowledgments, [first.id, second.id]);
  } finally {
    if (server.listening) {
      server.close();
      await once(server, "close");
    }

    db.close();
    if (priorState === undefined) {
      delete process.env["PUBLISHER_STATE"];
    } else {
      process.env["PUBLISHER_STATE"] = priorState;
    }

    if (priorConfig === undefined) {
      delete process.env["STUDIO_CONFIG"];
    } else {
      process.env["STUDIO_CONFIG"] = priorConfig;
    }

    await rm(root, { recursive: true, force: true });
  }
});

await test("publication uses the legacy CLI only after the command parser rejects the typed entrypoint", async () => {
  const root = await mkdtemp("/tmp/studio-publication-compat-");
  const config = join(root, "config.json");
  const executable = join(root, "publisher");
  const accepted = join(root, "accepted.jsonl");
  const priorState = process.env["PUBLISHER_STATE"];
  const priorConfig = process.env["STUDIO_CONFIG"];
  process.env["PUBLISHER_STATE"] = root;
  process.env["STUDIO_CONFIG"] = config;
  const request = {
    case: "publish",
    value: {
      requestId: "stable-request",
      title: "feat: retained draft",
      body: "Trailing spaces  \n\n",
      base: "main",
      branch: "feature",
      expectedHead: "a".repeat(40),
      piSessionId: randomUUID(),
    },
  } as const;
  const fakePublisher = (detail: string) => `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
if (value("--state") !== ${JSON.stringify(root)}) throw new Error("Wrong Publisher state");
if (args[0] === "publication" && args[1] === "request") {
  console.error(${JSON.stringify(detail)});
  process.exit(1);
}
if (args[0] === "pr" && args[1] === "publish") {
  appendFileSync(${JSON.stringify(accepted)}, JSON.stringify({
    requestId: value("--request-id"), head: value("--expected-head"), body: readFileSync(value("--body-file"), "utf8")
  }) + ${JSON.stringify("\n")});
  console.log(JSON.stringify({ id: "legacy-receipt", state: "pending", tracking: "pending" }));
} else if (args[0] === "publication" && args[1] === "show" && args[2] === "legacy-receipt") {
  console.log(JSON.stringify({ id: "legacy-receipt", state: "published", tracking: "active" }));
} else { throw new Error("Unexpected command"); }
`;
  try {
    await writeFile(
      config,
      JSON.stringify({ integrations: { publisher: { enabled: true, executable } } }),
    );
    await writeFile(
      executable,
      fakePublisher(
        JSON.stringify({
          ok: false,
          command: "publication",
          error: { message: "error: unknown command 'request'" },
        }),
      ),
      { mode: 0o700 },
    );
    const first = await publicationRequest(root, request);
    assert.equal(first.id, "legacy-receipt");
    assert.equal(first.state, PublicationState.PENDING);
    const observed = await publicationRequest(root, { case: "receiptId", value: first.id });
    assert.equal(observed.state, PublicationState.PUBLISHED);
    const ledger = await readFile(accepted, "utf8");
    assert.equal(
      ledger,
      `${JSON.stringify({
        requestId: request.value.requestId,
        head: request.value.expectedHead,
        body: request.value.body,
      })}\n`,
    );
    await writeFile(executable, fakePublisher("Publication reply was lost"));
    await assert.rejects(publicationRequest(root, request), /reply was lost/u);
    assert.equal(await readFile(accepted, "utf8"), ledger);
  } finally {
    if (priorState === undefined) {
      delete process.env["PUBLISHER_STATE"];
    } else {
      process.env["PUBLISHER_STATE"] = priorState;
    }

    if (priorConfig === undefined) {
      delete process.env["STUDIO_CONFIG"];
    } else {
      process.env["STUDIO_CONFIG"] = priorConfig;
    }

    await rm(root, { recursive: true, force: true });
  }
});
