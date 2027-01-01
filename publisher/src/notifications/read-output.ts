import { toJson } from "@bufbuild/protobuf";
import { DomainReceiptTargetMethod } from "../gen/octomanager/v2/domain_pb.js";
import { record } from "../api/codec.js";
import {
  ReadNotificationMessageResponseSchema,
  NotificationMessageSchema,
  NotificationItemSchema,
  type NotificationItem,
  type ReadNotificationMessageResponse,
} from "../gen/octomanager/v2/notifications_pb.js";
import { failedCheckConclusion } from "../tracking/checks.js";
import { assessmentAdvice, checkRow, failedCheckItem, failureRow } from "./check-output.js";

const bookkeeping = new Set([
  "recipientAgentId",
  "ownerAgentId",
  "openedObservationId",
  "sourceKey",
  "createdAtMs",
  "updatedAtMs",
  "progressAtMs",
  "history",
  "untrustedEvidence",
  "profile",
]);

function strip(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    return items.map(strip);
  }

  if (typeof value !== "object" || value === null) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !bookkeeping.has(key))
      .map(([key, item]) => [key, strip(item)]),
  );
}

const knownMethods: Partial<Record<DomainReceiptTargetMethod, string>> = {
  [DomainReceiptTargetMethod.SQUASH]: "squash",
  [DomainReceiptTargetMethod.MERGE]: "merge",
  [DomainReceiptTargetMethod.REBASE]: "rebase",
};

function singleReadyRead(response: ReadNotificationMessageResponse, mergeCommand?: string) {
  const { message, readyOffer } = response;
  if (!readyOffer || message?.items.length !== 1) {
    return undefined;
  }

  const item = message.items[0];
  if (
    item?.applicable !== true ||
    item.source.case !== "action" ||
    item.source.value.assessment !== undefined
  ) {
    return undefined;
  }

  const action = item.source.value.action;
  const method = knownMethods[readyOffer.method];
  if (
    method === undefined ||
    action?.blocker.case !== "checkResults" ||
    action.blocker.value.headSha !== readyOffer.head
  ) {
    return undefined;
  }

  return {
    status: "ready",
    summary: message.summary,
    prUrl: readyOffer.prUrl,
    head: readyOffer.head,
    checkedAtMs: readyOffer.checkedAtMs.toString(),
    checks: action.blocker.value.checks.map((check) => checkRow(check, readyOffer.head)),
    method,
    mergeCommand,
    itemId: item.id,
    acknowledgedAtMs: item.acknowledgedAtMs?.toString(),
  };
}

function itemOutput(item: NotificationItem, agent: boolean) {
  const failure = agent ? failedCheckItem(item) : undefined;
  if (failure) {
    return { id: item.id, applicable: true, ...failure };
  }

  const json: Record<string, unknown> = {
    ...record(toJson(NotificationItemSchema, item)),
    applicable: item.applicable,
  };
  if (!agent || item.source.case !== "action") {
    return json;
  }

  const { action, assessment } = item.source.value;
  const blocker = action?.blocker;
  if (blocker?.case !== "checkResults" && blocker?.case !== "checkFailed") {
    return json;
  }

  const { headSha } = blocker.value;
  const evidence = assessment?.headSha === headSha ? assessment : undefined;
  let rows;
  if (blocker.case === "checkResults") {
    rows = {
      checks: blocker.value.checks.map((check) =>
        failedCheckConclusion(check.conclusion ?? "")
          ? failureRow(check, evidence, headSha)
          : checkRow(check, headSha),
      ),
    };
  } else {
    const check = blocker.value.check;
    if (!check) {
      return json;
    }

    rows = {
      check:
        check.id === blocker.value.sourceId && check.headSha === headSha
          ? failureRow(check, evidence, headSha)
          : checkRow(check, headSha),
    };
  }

  const source = record(json["action"]);
  const detail = record(source["action"]);

  return {
    ...json,
    action: {
      ...source,
      action: { ...detail, [blocker.case]: { ...record(detail[blocker.case]), ...rows } },
      ...(assessment === undefined ? {} : { assessment: assessmentAdvice(assessment) }),
    },
  };
}

export function readOutput(
  response: ReadNotificationMessageResponse,
  agent: boolean,
  mergeCommand?: string,
): unknown {
  const message = response.message;
  if (agent && message?.items.length === 1) {
    const item = message.items[0];
    const projection =
      response.readyOffer === undefined && item
        ? failedCheckItem(item)
        : singleReadyRead(response, mergeCommand);
    if (projection) {
      return strip({
        ...projection,
        ...(response.objectUrl === undefined
          ? { receiptId: message.id }
          : {
              objectUrl: response.objectUrl,
              coveredThroughSequence: response.coveredThroughSequence?.toString(),
              hasMore: response.hasMore,
              ...(response.mergeReceiptId === undefined
                ? {}
                : { receiptId: response.mergeReceiptId, mergeReceiptId: response.mergeReceiptId }),
            }),
        instructions: response.instructions.map(({ itemIds, instructions }) => ({
          itemIds,
          instructions,
        })),
        evidenceWarning: response.evidenceWarning,
      });
    }
  }

  const json = record(toJson(ReadNotificationMessageResponseSchema, response));
  if (message !== undefined) {
    json["message"] = {
      ...record(toJson(NotificationMessageSchema, message)),
      items: message.items.map((item) => itemOutput(item, agent)),
    };
  }

  const offer = response.readyOffer;
  if (offer === undefined) {
    return agent ? strip(json) : json;
  }

  const { readyOffer, ...details } = json;
  const method = knownMethods[offer.method];
  const output = {
    readyOffer: method === undefined ? readyOffer : { ...record(readyOffer), method, mergeCommand },
    ...details,
  };
  return agent ? strip(output) : output;
}
