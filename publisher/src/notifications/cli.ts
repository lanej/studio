import { publisherState } from "../paths.js";
import { toJson } from "@bufbuild/protobuf";
import { NotificationMessageSchema } from "../gen/octomanager/v2/notifications_pb.js";
import { checked } from "../merging/contracts.js";
import { ReceiptTargetSchema } from "../merging/receipt-types.js";
import { unwire, record } from "../api/codec.js";
import {
  DomainMergeReceiptResultSchema,
  DomainDigestInspectionSchema,
  DomainAgentDigestSchema,
  DomainReceiptTargetSchema,
} from "../gen/octomanager/v2/domain_pb.js";
import { printResult } from "../cli/output.js";
import { shortId } from "../tracking/identifiers.js";
import { receiptOutput, agentReceiptOutput } from "./receipt-output.js";
import { receiptCommand, quoteReceiptArgument, renderTerminalNotice } from "./render.js";
import { readOutput } from "./read-output.js";
import type { parseCommand } from "../cli/arguments.js";
import { schedulerClient } from "../client.js";
import { sessionTarget } from "../cli/session-identity.js";

export async function notificationsCLI(parsed: ReturnType<typeof parseCommand>): Promise<boolean> {
  const { values, positionals } = parsed,
    [command, id] = positionals;
  if (
    command !== "read" &&
    command !== "merge" &&
    command !== "ack" &&
    command !== "message" &&
    command !== "digest" &&
    command !== "digests" &&
    command !== "acknowledge-digest" &&
    command !== "acknowledge-message"
  ) {
    return false;
  }

  const directory = publisherState(values.state),
    client = schedulerClient(directory);
  if (command === "ack" || command === "merge" || command === "read") {
    if (id === undefined || id === "") {
      throw new Error(
        `${command} requires ${command === "read" ? "a PR or issue URL or a receipt ID" : "a message receipt ID"}`,
      );
    }

    const agentId = values["agent-id"];
    const request = agentId === undefined ? { agentTarget: sessionTarget(values) } : { agentId };
    if (command === "read") {
      const after = values.after;
      if (after !== undefined && (!/^\d+$/u.test(after) || !Number.isSafeInteger(Number(after)))) {
        throw new Error("Invalid inbox sequence");
      }

      const response = await client.readNotificationMessage({
        id,
        ...request,
        ...(after === undefined ? {} : { afterSequence: BigInt(after) }),
      });
      if (response.message === undefined) {
        throw new Error("Missing message read result");
      }

      let mergeCommand: string | undefined;
      const receiptId =
        response.objectUrl === undefined ? response.message.id : response.mergeReceiptId;
      if (response.readyOffer !== undefined && receiptId !== undefined) {
        const options = ["agent-id", "harness", "endpoint", "thread-id"].flatMap((key) => {
          const value = values[key];
          return typeof value === "string" ? [`--${key}`, quoteReceiptArgument(value)] : [];
        });
        mergeCommand = [receiptCommand("merge", receiptId, directory), ...options].join(" ");
      }

      printResult(
        { ...parsed, output: { ...parsed.output, full: true } },
        readOutput(response, parsed.output.agent, mergeCommand),
      );
      return true;
    }

    if (command === "merge") {
      const response = await client.mergeAgentMessage({
        receiptId: id,
        ...request,
        ...(typeof values["expected-pr"] === "string" ? { expectedPr: values["expected-pr"] } : {}),
        ...(typeof values["expected-head"] === "string"
          ? { expectedHead: values["expected-head"] }
          : {}),
      });
      if (response.result === undefined) {
        throw new Error("Missing merge result");
      }

      const result = unwire(DomainMergeReceiptResultSchema, response.result);
      printResult(parsed, result);
      return true;
    }

    const response = await client.acknowledgeNotificationMessage({
      id,
      ...request,
    });
    if (response.message === undefined) {
      throw new Error("Missing message receipt");
    }

    printResult(parsed, {
      receipt: { id: parsed.output.agent ? response.message.id : id },
      itemCount: response.message.items.length,
    });
    return true;
  }

  if (command === "message") {
    const terminal = values["terminal"] === true;
    const response = await client.getNotificationMessage({
      id: id ?? "",
      full: terminal || parsed.output.full,
    });
    const message = response.message;
    if (message === undefined) {
      throw new Error("Missing message inspection");
    }

    if (terminal) {
      if (message.untrustedBody === undefined) {
        throw new Error("Missing original message text");
      }

      console.log(renderTerminalNotice(message.untrustedBody));
      return true;
    }

    let merge: { pr: string; head: string; method: string } | undefined;
    if (message.mergeTarget !== undefined) {
      const target = checked(
        ReceiptTargetSchema,
        unwire(DomainReceiptTargetSchema, message.mergeTarget),
      );
      const tracked = await client.getTrackedPullRequest({ id: target.prId });
      if (tracked.pr === undefined) {
        throw new Error("Merge target PR not found");
      }

      merge = { pr: tracked.pr.url, head: target.head, method: target.method };
    }

    printResult(parsed, {
      ...record(toJson(NotificationMessageSchema, message)),
      id: id ?? message.id,
      ...(!merge ? {} : { merge }),
    });
    return true;
  }

  if (command === "acknowledge-message") {
    const response = await client.acknowledgeMessage({
      id: id ?? "",
      agentId: values["agent-id"] ?? "",
    });
    const message = response.message;
    if (message === undefined) {
      throw new Error("Missing message receipt");
    }

    printResult(parsed, {
      message: parsed.output.agent ? message.id : shortId(message.id),
      applicable: message.applicable,
      receivedAtMs:
        message.acknowledgedAtMs === undefined ? undefined : Number(message.acknowledgedAtMs),
    });
    return true;
  }

  const revision = values.revision === undefined ? undefined : Number(values.revision);
  if (
    revision !== undefined &&
    (!Number.isSafeInteger(revision) || revision < 1 || revision > 4294967295)
  ) {
    throw new Error("Invalid digest revision");
  }

  let result: unknown;
  if (command === "digests") {
    result = (await client.listAgentDigests({ agentId: values["agent-id"] })).digests.map((value) =>
      unwire(DomainAgentDigestSchema, value),
    );
  } else if (command === "digest") {
    const response = await client.getAgentDigest({ id: id ?? "", revision });
    if (response.inspection === undefined) {
      throw new Error("Missing digest inspection");
    }

    result = unwire(DomainDigestInspectionSchema, response.inspection);
  } else {
    if (revision === undefined) {
      throw new Error("acknowledge-digest requires --revision N");
    }

    const response = await client.acknowledgeAgentDigest({
      id: id ?? "",
      revision,
      agentId: values["agent-id"] ?? "",
    });
    printResult(
      parsed,
      parsed.output.agent ? agentReceiptOutput(response) : receiptOutput(response, directory),
    );
    return true;
  }

  printResult(parsed, result);
  return true;
}
