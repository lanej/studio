import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { StudioConfig } from "../../config.ts";
import { claudeDialect } from "../../model-tools/dialects/claude.ts";
import { operationAvailable } from "../../model-tools/policy.ts";
import {
  applyOmissions,
  cacheExpired,
  recoverOutput,
  recoveryTool,
  requestLifetime,
  sameRoute,
  selectOmissions,
  type CacheRequest,
  type Omissions,
} from "../../sessions/idle-trim.ts";

const readAlias = claudeDialect.tools.find(({ operation }) => operation === "read")?.tool;

interface InputObservation {
  session: string;
  leaf: string | null;
  text: string;
}

export function registerIdleTrim(
  pi: ExtensionAPI,
  configuration: () => StudioConfig["idleTrim"] | undefined,
  blocked: (ctx: ExtensionContext) => boolean,
): void {
  let omissions: Omissions = new Map();
  let input: InputObservation | undefined;
  let interactiveRequest = false;
  let request: { model: Model<Api>; ttlMs: number | undefined } | undefined;
  let observed: CacheRequest | undefined;
  let latestEdit: string | undefined;
  let persistentLead = false;

  const reset = () => {
    omissions = new Map();
    input = undefined;
    interactiveRequest = false;
    request = undefined;
    observed = undefined;
    latestEdit = undefined;
  };

  const observeEdits = (branch: readonly SessionEntry[]) => {
    const edit = branch.findLast((entry) => entry.type === "context_edit")?.id;
    if (edit !== latestEdit) omissions = new Map();
    latestEdit = edit;
  };

  pi.registerTool({
    name: recoveryTool,
    label: "Recover earlier tool output",
    description:
      "Retrieve exact earlier file-read text by the entryId shown in an omitted result. Follow the returned cursor for more text.",
    parameters: Type.Object({
      entryId: Type.String({ minLength: 1 }),
      cursor: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
    }),
    exposure: "model-only",
    prepareLoadout() {
      return persistentLead && configuration()?.enabled === true ? undefined : { hiddenDeclarations: [recoveryTool] };
    },
    execute(_id, args, signal, _update, ctx) {
      signal?.throwIfAborted();
      const branch = ctx.sessionManager.getBranch();
      observeEdits(branch);
      const { text, nextCursor } = recoverOutput(branch, omissions, args.entryId, args.cursor ?? 0);
      return Promise.resolve({
        content: [
          { type: "text", text },
          ...(nextCursor === undefined
            ? []
            : [{ type: "text" as const, text: `Continue with cursor ${String(nextCursor)}.` }]),
        ],
        details: undefined,
      });
    },
  });

  pi.on("session_start", (_event, ctx) => {
    reset();
    persistentLead = ctx.mode === "tui" && ctx.sessionManager.getSessionFile() !== undefined;
  });
  pi.on("session_shutdown", () => {
    reset();
    persistentLead = false;
  });
  pi.on("session_tree", reset);
  pi.on("session_compact", reset);
  pi.on("input", (event, ctx) => {
    // Only Pi's accepted starting prompt can use this observation. A queued input or a preflight
    // that was handled by another extension must not activate trimming on a later run.
    input =
      configuration()?.enabled === true &&
      persistentLead &&
      event.source === "interactive" &&
      event.streamingBehavior === undefined &&
      ctx.isIdle() &&
      !ctx.hasPendingMessages() &&
      !blocked(ctx)
        ? { session: ctx.sessionManager.getSessionId(), leaf: ctx.sessionManager.getLeafId(), text: event.text }
        : undefined;
  });
  pi.on("before_agent_start", (event, ctx) => {
    interactiveRequest =
      input !== undefined &&
      event.messageType === "user" &&
      input.text === event.prompt &&
      input.session === ctx.sessionManager.getSessionId() &&
      input.leaf === ctx.sessionManager.getLeafId();
    input = undefined;
  });
  pi.on("agent_settled", () => {
    interactiveRequest = false;
    input = undefined;
    request = undefined;
  });
  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    observed =
      request && sameRoute(request.model, event.message) ? { message: event.message, ttlMs: request.ttlMs } : undefined;
    request = undefined;
  });
  // Pi's conversation-only hook coalesces system and tool patches when it edits a message.
  // Replacing only the result text here preserves the historical patches in place.
  pi.on("context_with_system", (event, ctx) => {
    const eligible = interactiveRequest;
    interactiveRequest = false;
    const config = configuration();
    const selected = ctx.model;
    const api: unknown = selected?.api;
    if (config?.enabled !== true || !persistentLead || selected === undefined || typeof api !== "string") return;
    const model: Model<Api> = { ...selected, api };
    request = { model, ttlMs: requestLifetime(model, config) };
    const active = new Set(pi.getActiveTools());
    if (!active.has(recoveryTool) || (!eligible && omissions.size === 0)) return;
    const branch = ctx.sessionManager.getBranch();
    observeEdits(branch);
    if (eligible && !ctx.hasPendingMessages() && !blocked(ctx)) {
      if (cacheExpired(branch, model, config, observed, Date.now())) {
        const tools = pi.getAllTools();
        const reads = new Set<string>();
        if (operationAvailable("read", active, tools)) {
          reads.add("read");
          if (
            readAlias &&
            tools.some((tool) => tool.name === readAlias.name && tool.parameters === readAlias.parameters)
          ) {
            reads.add(readAlias.name);
          }
        }
        if (reads.size > 0) {
          omissions = selectOmissions(event.messages, branch, ctx.sessionManager.getCwd(), reads, omissions);
        }
      }
    }
    return omissions.size > 0 ? { messages: applyOmissions(event.messages, omissions) } : undefined;
  });
}
