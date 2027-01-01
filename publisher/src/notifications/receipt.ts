import { wire } from "../api/codec.js";
import { DomainDigestReceiptSchema } from "../gen/octomanager/v2/domain_pb.js";
import type { DigestService } from "./service.js";
import type { TrackingStore } from "../tracking/store.js";
import type { AgentMessage } from "../tracking/inbox.js";
import { noticeLabel } from "../security/notifications.js";

export function digestReceipt(
  service: DigestService,
  tracking: TrackingStore,
  id: string,
  number: number,
  messages: AgentMessage[],
) {
  const value = service.store.get(id),
    receipt = service.store.receipt(value.id, number);
  if (!receipt) {
    throw new Error("Digest receipt not found");
  }

  return {
    receipt: wire(DomainDigestReceiptSchema, {
      id: value.id,
      revision: number,
      currentRevision: value.revision,
      agentId: value.agentId,
      receivedAtMs: receipt.at,
    }),
    messages: messages.map((message) => {
      const action = message.actionId === "" ? undefined : tracking.action(message.actionId);
      const pr = !action
        ? message.workflowPRId !== undefined
          ? tracking.pr(message.workflowPRId)
          : message.participantPRId === undefined
            ? undefined
            : tracking.pr(message.participantPRId)
        : tracking.pr(action.prId);

      return {
        messageId: message.id,
        actionId: message.actionId,
        submissionId: message.submissionId,
        applicable: service.applicable(message),
        acknowledgedAtMs:
          message.acknowledgedAt === undefined ? undefined : BigInt(message.acknowledgedAt),
        summary: noticeLabel(
          tracking.inbox.automatic(message).notice ?? {
            version: 1,
            kind: "update",
            assessment: "not_required",
          },
        ),
        prUrl: pr?.url ?? "",
        recipientRole: !pr
          ? ""
          : pr.ownerAgentId === message.recipientAgentId
            ? "owner"
            : "observer",
        ownerAgentId: pr?.ownerAgentId ?? "",
      };
    }),
  };
}
