import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { trimEffect, type IdleStatus } from "../../sessions/idle-status.ts";
import { Type } from "typebox";
import type { StudioConfig } from "../../config.ts";
import { claudeDialect } from "../../model-tools/dialects/claude.ts";
import { codexDialect } from "../../model-tools/dialects/codex.ts";
import { operationAvailable } from "../../model-tools/policy.ts";
import { matchesRefinementArtifact } from "../../openspec/cli.ts";
import {
  applyOmissions,
  artifactOmissionType,
  cacheExpired,
  cacheExpiresAt,
  recoverOutput,
  recoveryTool,
  requestLifetime,
  retainArtifactOmissions,
  sameRoute,
  selectOmissions,
  type ArtifactContext,
  type CacheRequest,
  type Omissions,
} from "../../sessions/idle-trim.ts";
import {
  compactShellResults,
  readRetainedOutput,
  retainedOutputTool,
  shellReceipt,
  shellReceiptType,
} from "../../sessions/shell-context.ts";

const readAlias = claudeDialect.tools.find(({ operation }) => operation === "read")?.tool;
const shellAliases = [...claudeDialect.tools, ...codexDialect.tools].filter(({ operation }) => operation === "shell");

interface InputObservation {
  session: string;
  leaf: string | null;
  text: string;
}

export function registerIdleTrim(
  pi: ExtensionAPI,
  configuration: () => StudioConfig["idleTrim"] | undefined,
  blocked: (ctx: ExtensionContext) => boolean,
  status: IdleStatus,
  refinementContext?: () => ArtifactContext | undefined,
  selectedDiscovery?: (ctx: ExtensionContext) => string | undefined,
  compactShell = () => false,
) {
  let preview: { leaf: string | null; route: string; at: number | undefined } | undefined;
  let omissions: Omissions = new Map();
  let input: InputObservation | undefined;
  let interactiveRequest = false;
  let request: { model: Model<Api>; ttlMs: number | undefined } | undefined;
  let observed: CacheRequest | undefined;
  let latestEdit: string | undefined;
  let persistentLead = false;
  let manualRequested = false;

  const reset = () => {
    preview = undefined;
    omissions = new Map();
    input = undefined;
    interactiveRequest = false;
    request = undefined;
    observed = undefined;
    latestEdit = undefined;
    manualRequested = false;
    status.trimAttempt = undefined;
  };

  const observeEdits = (branch: readonly SessionEntry[]) => {
    const edit = branch.findLast((entry) => entry.type === "context_edit")?.id;
    if (edit !== latestEdit) omissions = new Map();
    latestEdit = edit;
  };

  const recoveryParameters = Type.Object({
    entryId: Type.String({ minLength: 1 }),
    cursor: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  });
  const retainedParameters = Type.Object({ entryId: Type.String({ minLength: 1 }) });
  const recoveryAvailable = () =>
    persistentLead &&
    compactShell() &&
    pi.getActiveTools().includes(recoveryTool) &&
    pi.getAllTools().some((tool) => tool.name === recoveryTool && tool.parameters === recoveryParameters);
  const canQuery = () => recoveryAvailable() && pi.getActiveTools().includes("codemode");
  const ownsQuery = () =>
    pi.getAllTools().some((tool) => tool.name === retainedOutputTool && tool.parameters === retainedParameters);

  // The preview introduces the reader. Deferred exposure keeps it out of Code Mode's inline catalog.
  const registerRetainedOutput = () => {
    if (!canQuery() || pi.getAllTools().some((tool) => tool.name === retainedOutputTool)) {
      return;
    }
    pi.registerTool({
      name: retainedOutputTool,
      label: "Query retained shell output",
      description:
        "Read verified retained shell text by entryId without rerunning Bash. Filter or aggregate output in Code Mode; print only needed facts or exact excerpts.",
      parameters: retainedParameters,
      outputSchema: Type.Object({ output: Type.String() }),
      exposure: "deferred",
      prepareLoadout: () => ({ hiddenDeclarations: [retainedOutputTool] }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      execute(_id, args, signal, _update, ctx) {
        signal?.throwIfAborted();
        if (!canQuery() || !ownsQuery()) {
          throw new Error("Retained shell output queries are unavailable in this session.");
        }
        const result = readRetainedOutput(ctx.sessionManager.getBranch(), args.entryId);
        return Promise.resolve({
          content: [{ type: "text", text: "Verified retained shell output." }],
          structuredContent: result,
          details: undefined,
        });
      },
    });
  };

  pi.on("tool_call", (event) => {
    if (event.toolName === retainedOutputTool && event.parentToolCallId === undefined && ownsQuery()) {
      return { block: true, reason: "Query retained shell output from inside Code Mode." };
    }
    return undefined;
  });

  pi.registerTool({
    name: recoveryTool,
    label: "Recover earlier tool output",
    description:
      "Recover exact output by entryId; follow cursor for more. For facts, filter Bash at source or use Code Mode; query retained shell text when available.",
    parameters: recoveryParameters,
    exposure: "model-only",
    prepareLoadout() {
      return persistentLead &&
        (configuration()?.enabled === true || compactShell() || manualRequested || omissions.size > 0)
        ? undefined
        : { hiddenDeclarations: [recoveryTool] };
    },
    execute(_id, args, signal, _update, ctx) {
      signal?.throwIfAborted();
      const branch = ctx.sessionManager.getBranch();
      observeEdits(branch);
      const { text, nextCursor } = recoverOutput(
        branch,
        omissions,
        args.entryId,
        args.cursor ?? 0,
        selectedDiscovery?.(ctx),
        compactShell(),
      );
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

  pi.registerCommand("trim", {
    description: "Trim eligible older reads from the next model request without waiting for cache expiry.",
    handler(argument, ctx) {
      if (argument.trim() !== "") throw new Error("Use /trim without arguments.");
      if (!persistentLead) throw new Error("Trim requires a retained interactive Indie conversation.");
      if (!ctx.isIdle() || ctx.hasPendingMessages() || blocked(ctx))
        throw new Error("Wait for the current turn and pending work to settle before trimming.");
      manualRequested = true;
      status.trimAttempt = "requested";
      ctx.ui.notify("Trim requested. Eligible older reads will be omitted from your next accepted prompt.", "info");
      return Promise.resolve();
    },
  });

  pi.on("session_start", (_event, ctx) => {
    reset();
    status.trimmed = undefined;
    persistentLead = ctx.mode === "tui" && ctx.sessionManager.getSessionFile() !== undefined;
  });
  pi.on("session_shutdown", () => {
    reset();
    persistentLead = false;
  });
  pi.on("session_tree", () => {
    reset();
    status.trimmed = undefined;
  });
  pi.on("session_compact", () => {
    const pending = manualRequested;
    reset();
    if (pending) status.trimAttempt = "blocked";
  });
  pi.on("input", (event, ctx) => {
    // Only Pi's accepted starting prompt can use this observation. A queued input or a preflight
    // that was handled by another extension must not activate trimming on a later run.
    input =
      (configuration()?.enabled === true || manualRequested) &&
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
    if (
      ctx.sessionManager.getBranch().some((entry) => entry.type === "custom" && entry.customType === shellReceiptType)
    ) {
      registerRetainedOutput();
    }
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
  pi.on("tool_result", (event) => {
    if (!persistentLead || !compactShell() || event.parentToolCallId !== undefined || event.isError) return;
    const alias = shellAliases.find(({ tool }) => tool.name === event.toolName)?.tool;
    if (event.toolName !== "bash" && alias === undefined) return;
    const tools = pi.getAllTools();
    const active = new Set(pi.getActiveTools());
    if (!operationAvailable("shell", active, tools)) return;
    if (alias !== undefined && !tools.some((info) => info.name === alias.name && info.parameters === alias.parameters))
      return;
    const details = event.details;
    if (typeof details === "object" && details !== null && "truncation" in details && details.truncation !== undefined)
      return;
    const saved = shellReceipt(event);
    if (saved !== undefined) {
      pi.appendEntry(shellReceiptType, saved);
      registerRetainedOutput();
    }
  });
  // Pi's conversation-only hook coalesces system and tool patches when it edits a message.
  // Replacing only the result text here preserves the historical patches in place.
  pi.on("context_with_system", (event, ctx) => {
    const eligible = interactiveRequest;
    const manual = eligible && manualRequested;
    interactiveRequest = false;
    const config = configuration();
    const selected = ctx.model;
    const api: unknown = selected?.api;
    const rejectManual = () => {
      if (!manual) return;
      manualRequested = false;
      status.trimAttempt = "blocked";
      ctx.ui.notify("Trim could not run on this request. Retry /trim when the conversation is settled.", "warning");
    };
    if (!persistentLead || selected === undefined || typeof api !== "string") {
      rejectManual();
      return;
    }
    const model: Model<Api> = { ...selected, api };
    if (config?.enabled === true) request = { model, ttlMs: requestLifetime(model, config) };
    const active = new Set(pi.getActiveTools());
    if (
      !active.has(recoveryTool) ||
      !pi.getAllTools().some((tool) => tool.name === recoveryTool && tool.parameters === recoveryParameters)
    ) {
      rejectManual();
      return;
    }
    const branch = ctx.sessionManager.getBranch();
    const messages = compactShell()
      ? compactShellResults(event.messages, branch, recoveryTool, canQuery() && ownsQuery())
      : event.messages;
    const projection = messages === event.messages ? undefined : { messages };
    if (config?.enabled !== true && !manual && omissions.size === 0) return projection;
    const native = refinementContext?.();
    if (!eligible && omissions.size === 0) return projection;
    observeEdits(branch);
    const verified = new Map<string, boolean>();
    const matchesFile = (project: string, path: string, digest: string) => {
      const key = JSON.stringify([project, path, digest]);
      const result = verified.get(key) ?? matchesRefinementArtifact(project, path, digest);
      verified.set(key, result);
      return result;
    };
    omissions = retainArtifactOmissions(event.messages, omissions, native, matchesFile);
    const canTrim = eligible && !ctx.hasPendingMessages() && !blocked(ctx);
    if (manual && !canTrim) rejectManual();
    if (canTrim) {
      if (manual || (config?.enabled === true && cacheExpired(branch, model, config, observed, Date.now()))) {
        const reads = readTools(active);
        if (reads.size > 0) {
          const next = retainArtifactOmissions(
            event.messages,
            selectOmissions(event.messages, branch, ctx.sessionManager.getCwd(), reads, omissions, native, manual),
            native,
            matchesFile,
          );
          if (native !== undefined && next !== omissions) {
            const entries = [...next].flatMap(([key, item]) =>
              item.artifact !== undefined && !omissions.has(key)
                ? [{ id: item.entryId, digest: item.artifact.digest }]
                : [],
            );
            if (entries.length > 0)
              pi.appendEntry(artifactOmissionType, { discovery: native.baseline.discovery, entries });
          }
          const result = trimEffect(next, new Set(Array.from(omissions.values(), (item) => item.entryId)));
          if (result !== undefined) {
            status.trimmed = result;
            status.trimAttempt = undefined;
          } else if (manual) status.trimAttempt = "no-benefit";
          omissions = next;
          preview = undefined;
        } else rejectManual();
        if (manual) manualRequested = false;
      }
    }
    return omissions.size > 0 ? { messages: applyOmissions(messages, omissions) } : projection;
  });

  function readTools(active: Set<string>) {
    const tools = pi.getAllTools();
    const reads = new Set<string>();
    if (operationAvailable("read", active, tools)) {
      reads.add("read");
      if (readAlias && tools.some((tool) => tool.name === readAlias.name && tool.parameters === readAlias.parameters)) {
        reads.add(readAlias.name);
      }
    }
    return reads;
  }

  // Compute once per settled branch. The real request rechecks tool authority,
  // edits, cache warming and the size of the accepted prompt.
  return (ctx: ExtensionContext) => {
    const config = configuration();
    const model = ctx.model;
    const api: unknown = model?.api;
    if (
      !persistentLead ||
      config?.enabled !== true ||
      !model ||
      typeof api !== "string" ||
      !ctx.isIdle() ||
      ctx.hasPendingMessages()
    )
      return undefined;
    const leaf = ctx.sessionManager.getLeafId();
    const route = model.provider + "/" + model.id;
    if (preview?.leaf !== leaf || preview.route !== route) {
      const branch = ctx.sessionManager.getBranch();
      observeEdits(branch);
      const expiry = cacheExpiresAt(branch, { ...model, api }, config, observed);
      const active = new Set(pi.getActiveTools());
      preview = { leaf, route, at: undefined };
      if (expiry !== undefined && active.has(recoveryTool)) {
        const messages = ctx.sessionManager.buildSessionProjection().messages;
        const nextMessages = [...messages, { role: "user" as const, content: "", timestamp: Date.now() }];
        const native = refinementContext?.();
        const candidates = retainArtifactOmissions(
          nextMessages,
          selectOmissions(nextMessages, branch, ctx.sessionManager.getCwd(), readTools(active), omissions, native),
          native,
          matchesRefinementArtifact,
        );
        if (candidates.size > omissions.size) preview.at = expiry;
      }
    }
    return preview.at !== undefined && !blocked(ctx) ? preview.at : undefined;
  };
}
