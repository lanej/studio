import { resolveId } from "./identifiers.js";
import { trackingOperation } from "./rpc.js";
import { Code, ConnectError } from "@connectrpc/connect";
import type {
  AcknowledgeMessageRequest,
  ListAgentMessagesRequest,
} from "../gen/octomanager/v2/tracking_pb.js";
import type { AgentMessage } from "./inbox.js";
import type { TrackingStore } from "./store.js";

function wire(message: AgentMessage) {
  return {
    ...message,
    workflowPrId: message.workflowPRId,
    sequence: BigInt(message.sequence),
    createdAtMs: BigInt(message.createdAt),
    ...(message.acknowledgedAt === undefined
      ? {}
      : { acknowledgedAtMs: BigInt(message.acknowledgedAt) }),
  };
}

export function inboxRoutes(
  store: TrackingStore,
  readyHead?: (message: AgentMessage) => string | undefined,
  hookRecoveryAllowed?: (agentId: string) => boolean,
) {
  return {
    listAgentMessages(request: ListAgentMessagesRequest) {
      const agentId = resolveId(
        request.agentId,
        store.agents().map((agent) => agent.id),
      );
      if (agentId === undefined || !store.agents().some((agent) => agent.id === agentId)) {
        throw new ConnectError("Agent not found", Code.NotFound);
      }

      const after = Number(request.afterSequence);
      if (!Number.isSafeInteger(after) || after < 0) {
        throw new ConnectError("Invalid inbox cursor", Code.InvalidArgument);
      }

      if (request.hookRecovery && hookRecoveryAllowed?.(agentId) === false) {
        return { messages: [], nextSequence: request.afterSequence, hasMore: false };
      }

      if (!request.full) {
        store.prepareSafeRecovery();
      }

      const page = store.inbox.list(
        agentId,
        after,
        request.includeAcknowledged,
        request.applicableOnly,
        request.hookRecovery,
      );

      return {
        messages: page.messages.map((message) => ({
          ...wire(request.full ? message : store.inbox.automatic(message)),
          readyHead: readyHead?.(message),
        })),
        nextSequence: BigInt(page.nextSequence),
        hasMore: page.hasMore,
      };
    },
    acknowledgeMessage(request: AcknowledgeMessageRequest) {
      return trackingOperation(() => {
        const agentId = resolveId(
          request.agentId,
          store.agents().map((agent) => agent.id),
        );
        const message = store.inbox.get(request.id);
        if (!message) {
          throw new ConnectError("Message not found", Code.NotFound);
        }

        if (message.recipientAgentId !== agentId) {
          throw new ConnectError("Message belongs to another agent", Code.PermissionDenied);
        }

        if (request.expectedBody !== undefined && request.expectedBody !== message.body) {
          throw new ConnectError(
            "Message text does not match the stored notification",
            Code.InvalidArgument,
          );
        }

        return {
          message: wire(store.inbox.automatic(store.acknowledgeMessage(request.id, agentId))),
        };
      });
    },
  };
}
