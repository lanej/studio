import { requireIntegration } from "../integrations/availability.ts";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { Attempts, Phase, type Attempt } from "./interactive-attempts.ts";
import { stateDirectory } from "../config/state.ts";
import { publisher } from "../integrations/publisher-cli.ts";
import { PublicationState, PublicationTracking } from "../generated/publisher/submissions_pb.ts";
import { publicationRequest, publisherClient } from "../integrations/publisher-api.ts";
import { LeadMode } from "../planning/plan.ts";
import { loadConfig } from "../config.ts";
import { run } from "../process.ts";
import { TaskBeads } from "../tasks/service.ts";

import { identifier, prUrl, sha } from "./delivery-record.ts";

function publicationState(state: PublicationState): string {
  if (state === PublicationState.UNSPECIFIED) {
    throw new Error("Publisher returned an unknown publication state");
  }

  switch (state) {
    case PublicationState.PENDING:
      return "pending";
    case PublicationState.PUBLISHED:
      return "published";
    case PublicationState.FAILED:
      return "failed";
    case PublicationState.UNCERTAIN:
      return "uncertain";
    default:
      throw new Error("Publisher returned an unknown publication state");
  }
}

export async function refreshPublication(db: Attempts, record: Attempt): Promise<Attempt> {
  const delivery = record.delivery;
  if (!delivery || record.checkout === null) {
    throw new Error("No Publisher publication is recorded");
  }

  if (delivery.octoSubmission === undefined) {
    throw new Error("Retry the same publish request to retrieve its Publisher receipt");
  }

  await requireIntegration(await loadConfig(), "publisher");
  if (delivery.agent !== undefined && delivery.pr !== undefined && delivery.url !== undefined) {
    return record;
  }

  const cwd = record.checkout.path;
  const current = await publicationRequest(cwd, {
    case: "receiptId",
    value: delivery.octoSubmission,
  });
  if (current.id !== delivery.octoSubmission) {
    throw new Error("Publisher returned a different publication");
  }

  const state = publicationState(current.state);
  if (
    state !== "published" ||
    current.tracking !== PublicationTracking.ACTIVE ||
    current.url === undefined
  ) {
    return record;
  }

  const url = prUrl.parse(current.url);
  const publisher = await publisherClient();
  const { agent } = await publisher.registerAgent({
    target: { harness: "pi", endpoint: "local", sessionId: record.id },
  });
  if (
    agent?.target?.sessionId !== record.id ||
    agent.target.harness !== "pi" ||
    agent.target.endpoint !== "local"
  ) {
    throw new Error("Publisher registered a different Pi session");
  }

  const { pr } = await publisher.getTrackedPullRequest({ id: url });
  if (pr?.url !== url || pr.ownerAgentId !== agent.id) {
    throw new Error("Publisher publication and lead ownership do not match");
  }

  return db.change(record.id, (row) => {
    const saved = row.delivery;
    if (saved?.requestId !== delivery.requestId) {
      throw new Error("The Publisher publication changed during reconciliation");
    }

    if (
      (saved.url !== undefined && saved.url !== url) ||
      (saved.pr !== undefined && saved.pr !== pr.id) ||
      (saved.agent !== undefined && saved.agent !== agent.id)
    ) {
      throw new Error("Publisher returned a different delivery binding");
    }

    row.delivery = { ...saved, url, pr: pr.id, agent: agent.id };
    row.message = `Publisher is tracking ${url}`;
  });
}

export async function publishLead(
  bead: string,
  title: string,
  bodyFile: string,
  base: string,
): Promise<Attempt> {
  const config = await loadConfig();
  await requireIntegration(config, "publisher");
  if (!config.beadsService) {
    throw new Error("Configure the Beads service");
  }

  const db = new Attempts(stateDirectory());
  try {
    const record = db.latest(config.beadsService.projectId, bead);
    if (
      record?.leadPlan?.mode !== LeadMode.Implementing ||
      record.checkout === null ||
      record.revision === null ||
      record.phase !== Phase.Verified ||
      record.verification?.exitCode !== 0
    ) {
      throw new Error("Verify the managed lead result before publishing");
    }

    await new TaskBeads(record.source).requireCurrent(record.bead, record.revision, record.id);
    const cwd = record.checkout.path;
    const output = async (...args: string[]) => (await run("git", args, { cwd })).trim();
    const head = sha.parse(await output("rev-parse", "HEAD"));
    if (
      head !== record.verification.gitHead ||
      (await output("rev-parse", "HEAD^{tree}")) !== record.verification.gitState ||
      (await output("symbolic-ref", "--short", "HEAD")) !== record.checkout.branch ||
      (await output("status", "--porcelain", "--untracked-files=all")) !== ""
    ) {
      throw new Error("Publish requires the clean, committed revision verified by this lead");
    }

    const body = await readFile(resolve(bodyFile));
    const digest = createHash("sha256")
      .update(JSON.stringify([head, title, base]))
      .update(body)
      .digest("hex");
    const requestId = `pi:${record.id}:${head}`;
    db.change(record.id, (row) => {
      if (
        row.leadPlan?.mode !== LeadMode.Implementing ||
        row.phase !== Phase.Verified ||
        row.revision !== record.revision ||
        row.verification?.gitHead !== head
      ) {
        throw new Error("The verified lead changed before publication");
      }

      if (row.delivery && row.delivery.requestDigest !== digest) {
        throw new Error(
          "Inspect the existing Publisher publication before supplying a different draft",
        );
      }

      row.delivery ??= { requestId, requestDigest: digest, head, inbox: {} };
    });
    const created = await publicationRequest(cwd, {
      case: "publish",
      value: {
        requestId,
        title,
        body: body.toString("utf8"),
        base,
        branch: record.checkout.branch,
        expectedHead: head,
        piSessionId: record.id,
      },
    });
    identifier.parse(created.id);
    const state = publicationState(created.state);
    const current = db.change(record.id, (row) => {
      if (
        row.delivery?.requestId !== requestId ||
        (row.delivery.octoSubmission !== undefined && row.delivery.octoSubmission !== created.id)
      ) {
        throw new Error("The Publisher submission no longer matches this lead");
      }

      row.delivery.octoSubmission = created.id;
      row.message =
        created.failure === undefined
          ? `Publisher publication ${state}`
          : `Publisher publication ${state}. ${created.failure.detail}`;
    });
    return await refreshPublication(db, current);
  } finally {
    db.close();
  }
}

export async function leadDeliveryDecision(
  bead: string,
  head: string,
  notice: string | undefined,
): Promise<unknown> {
  sha.parse(head);
  const config = await loadConfig();
  await requireIntegration(config, "publisher");
  if (!config.beadsService) {
    throw new Error("Configure the Beads service");
  }

  const db = new Attempts(stateDirectory());
  try {
    const record = db.latest(config.beadsService.projectId, bead);
    if (
      record === null ||
      record.leadPlan?.mode !== LeadMode.Implementing ||
      record.checkout === null ||
      record.revision === null ||
      record.phase !== Phase.Verified ||
      record.verification?.exitCode !== 0 ||
      record.verification.gitHead !== head ||
      (
        await run("git", ["status", "--porcelain", "--untracked-files=all"], {
          cwd: record.checkout.path,
        })
      ).trim() !== "" ||
      (await run("git", ["rev-parse", "HEAD"], { cwd: record.checkout.path })).trim() !== head
    ) {
      throw new Error("Verify and commit the current clean lead revision first");
    }

    await new TaskBeads(record.source).requireCurrent(record.bead, record.revision, record.id);
    const { delivery } = await refreshPublication(db, record);
    if (delivery?.url === undefined || delivery.agent === undefined) {
      throw new Error("Wait for Publisher to enroll the lead pull request");
    }

    const cwd = record.checkout.path;
    if (notice === undefined) {
      return await publisher(
        cwd,
        "pr",
        "ready",
        delivery.url,
        "--head",
        head,
        "--agent-id",
        delivery.agent,
      );
    }

    z.uuid().parse(notice);
    if (delivery.inbox[notice]?.id !== notice) {
      throw new Error("Inspect this PR's Ready notice in /publisher-inbox first");
    }

    const result = z
      .looseObject({
        state: z.string(),
        pr: prUrl,
        chain: identifier.optional(),
        entry: identifier.optional(),
      })
      .parse(
        await publisher(
          cwd,
          "merge",
          notice,
          "--expected-pr",
          delivery.url,
          "--expected-head",
          head,
          "--agent-id",
          delivery.agent,
        ),
      );
    if (result.pr !== delivery.url) {
      throw new Error("Publisher returned a different merge subject");
    }

    if (result.chain !== undefined && result.entry !== undefined) {
      const binding = {
        notice,
        head,
        chain: result.chain,
        entry: result.entry,
      };
      db.change(record.id, (row) => {
        if (row.delivery?.pr !== delivery.pr || !row.delivery) {
          throw new Error("The delivery binding changed during the merge request");
        }

        row.delivery.merge = binding;
      });
    }

    return result;
  } finally {
    db.close();
  }
}

export async function readDeliveryInbox(
  db: Attempts,
  attempt: Attempt,
): Promise<{
  text: string;
  url?: string;
  receipts: { id: string; body: string }[];
}> {
  const record = await refreshPublication(db, db.get(attempt.id));
  const delivery = record.delivery;
  if (
    record.checkout === null ||
    delivery?.agent === undefined ||
    delivery.pr === undefined ||
    delivery.url === undefined
  ) {
    return { text: record.message, receipts: [] };
  }

  const publisher = await publisherClient();
  const { pr } = await publisher.getTrackedPullRequest({ id: delivery.pr });
  if (pr?.id !== delivery.pr || pr.url !== delivery.url || pr.ownerAgentId !== delivery.agent) {
    throw new Error("This Pi session no longer owns the tracked pull request");
  }

  const ready = new Map<string, string>();
  let after = 0n;
  for (;;) {
    const page = await publisher.listAgentMessages({
      agentId: delivery.agent,
      applicableOnly: true,
      includeAcknowledged: true,
      afterSequence: after,
    });
    for (const message of page.messages) {
      if (!message.applicable || message.recipientAgentId !== delivery.agent) {
        continue;
      }

      let prId = message.workflowPrId;
      if (prId === undefined && message.actionId !== "") {
        const { action } = await publisher.getAction({ id: message.actionId });
        if (action?.id !== message.actionId) {
          throw new Error("Publisher returned a different inbox action");
        }

        prId = action.prId;
      }

      if (prId !== delivery.pr) {
        continue;
      }

      const noticeId = identifier.parse(message.id);
      if (message.readyHead !== undefined) {
        ready.set(noticeId, sha.parse(message.readyHead));
      }

      if (db.get(record.id).delivery?.inbox[message.id]?.acknowledged === true) {
        continue;
      }

      db.change(record.id, (row) => {
        const saved = row.delivery;
        if (!saved || saved.pr !== delivery.pr || saved.agent !== delivery.agent) {
          throw new Error("The delivery binding changed");
        }

        const previous = saved.inbox[message.id];
        if (previous && previous.body !== message.body) {
          throw new Error("Publisher returned different text for an existing notice");
        }

        saved.inbox[message.id] ??= {
          id: message.id,
          body: message.body,
          acknowledged: false,
        };
      });
      if (message.acknowledgedAtMs === undefined) {
        await publisher.acknowledgeMessage({ id: noticeId, agentId: delivery.agent });
      }

      db.change(record.id, (row) => {
        const saved = row.delivery?.inbox[message.id];
        if (saved) {
          saved.acknowledged = true;
        }
      });
    }
    if (!page.hasMore) {
      break;
    }

    if (page.nextSequence <= after) {
      throw new Error("Publisher inbox cursor did not advance");
    }

    after = page.nextSequence;
  }
  const notices = Object.values(db.get(record.id).delivery?.inbox ?? {});
  const text = notices
    .map((notice) => {
      const head = ready.get(notice.id);

      return head === undefined
        ? `${notice.id}\n${notice.body}`
        : `Ready · ${head}\n${notice.id}\n${notice.body}`;
    })
    .join("\n\n");

  return {
    text,
    url: delivery.url,
    receipts: notices.filter((notice) => notice.acknowledged),
  };
}
