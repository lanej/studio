import { runtimeModelAllowed } from "../../execution/profile.ts";
import { integrationStatus, requireIntegration } from "../../integrations/availability.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { z } from "zod";
import { AgentRole, type ModelSelection, loadConfig, ReasoningLevel } from "../../config.ts";
import { processFailure, run } from "../../process.ts";
import { commit, delegateTool, roleSchema, State, textResult, type Attempt } from "../../delegation/contracts.ts";
import { existing, save, stateHome, unresolved } from "../../delegation/store.ts";
import { allocate, allocationAuthority, observeAllocation } from "../../delegation/worktree.ts";
import { snapshotTools } from "../../delegation/snapshot-tools.ts";
import { researchAssignment, researchResponse, requireResearchDiscovery } from "../../delegation/research.ts";

const delegateInput = z
  .object({
    role: roleSchema,
    brief: z.string().trim().min(1).max(8000),
    purpose: z.literal("research").optional(),
  })
  .strict();

export function registerDelegation(
  pi: ExtensionAPI,
  onChange: () => void,
  selectedDiscovery?: (ctx: ExtensionContext) => string | undefined,
) {
  const active = new Map<string, AbortController>();
  const reconciling = new Set<string>();
  let leadModel: ModelSelection | undefined;

  const sessionBlocker = (ctx: ExtensionContext): string | undefined => {
    if (ctx.sessionManager.getSessionFile() === undefined) return "Delegation requires a persistent lead session";
    if (pi.getAllTools().some(({ name }) => name === "Agent" || name === "subagent" || name === "SubagentWorkflow"))
      return "Unload the standalone subagent extension before using managed delegation";
    return undefined;
  };
  const syncTool = (ctx: ExtensionContext) => {
    const tools = pi.getActiveTools();
    const available =
      leadModel !== undefined &&
      ctx.model?.provider === leadModel.provider &&
      ctx.model.id === leadModel.model &&
      sessionBlocker(ctx) === undefined;
    if (tools.includes(delegateTool) !== available)
      pi.setActiveTools(available ? [...tools, delegateTool] : tools.filter((name) => name !== delegateTool));
    return available;
  };

  const refresh = async (ctx: ExtensionContext) => {
    leadModel = undefined;
    syncTool(ctx);
    try {
      const config = await loadConfig();
      if (config.profile && config.delegation.enabled && (await integrationStatus(config, "worktrees")).available)
        leadModel = config.profile.lead;
    } catch {
      // The driver's session initializer reports configuration errors.
    }
    syncTool(ctx);
  };
  pi.on("session_start", async (_event, ctx) => refresh(ctx));
  pi.on("before_agent_start", (event, ctx) => {
    const available = pi.getActiveTools().includes(delegateTool) && syncTool(ctx);
    const guidance = available
      ? `Use ${delegateTool} for independent repository inspection, review, or Socrates research. For a researchable Socrates question, use role explorer, purpose research, and a self-contained question: the child has a fresh context and sees only the committed snapshot.`
      : "Managed delegation is unavailable in this session. If asked to delegate, tell the operator.";
    return {
      systemPrompt: `${event.systemPrompt}\n\n${guidance} Do not launch Codex or Claude Code from the shell as a substitute for a Studio subagent.`,
    };
  });
  pi.on("session_shutdown", () => {
    for (const child of active.values()) child.abort();
  });

  const blockedAttempt = (parent: string) =>
    existing().find((attempt) => attempt.parent === parent && unresolved(attempt) && !active.has(attempt.id));

  const reconcile = async (attempt: Attempt, executable: string) => {
    const blocked = `Delegation ${attempt.id} (${attempt.state})`;
    const session = attempt.session ?? attempt.sessionFile;
    if (session !== undefined) throw new Error(`${blocked} retained child session ${session}`);
    if (attempt.worktree !== undefined)
      throw new Error(`${blocked} retained worktree ${attempt.worktree.id} at ${attempt.worktree.path}`);
    if (attempt.state !== State.Uncertain)
      throw new Error(`${blocked}: the original allocation or child launch has not settled`);

    let recovered: Awaited<ReturnType<typeof observeAllocation>>;
    try {
      recovered = await observeAllocation(attempt, executable);
    } catch (error) {
      throw new Error(`${blocked}: owner lookup failed: ${processFailure(error).message}`, { cause: error });
    }
    if (recovered !== undefined) {
      attempt.worktree = recovered;
      save(attempt);
      throw new Error(`${blocked} retained worktree ${recovered.id} at ${recovered.path}`);
    }
    if (attempt.allocationExited !== true || attempt.allocationAuthority === undefined)
      throw new Error(
        `${blocked}: owner lookup found no checkout, but the original allocation process has not been confirmed stopped`,
      );
    attempt.state = State.Failed;
    save(attempt);
  };

  pi.registerTool({
    name: delegateTool,
    label: "Delegate repository inspection",
    defaultActive: false,
    description:
      "Ask an isolated Explorer or Reviewer to inspect a committed snapshot. During Socrates, use purpose research with Explorer for an independent, evidence-backed answer to one factual question.",
    exposure: "model-only",
    parameters: Type.Object(
      {
        role: Type.Union([Type.Literal(AgentRole.Explorer), Type.Literal(AgentRole.Reviewer)]),
        purpose: Type.Optional(Type.Literal("research")),
        brief: Type.String({
          description:
            "For a Reviewer, give the capability, acceptance criteria, relevant project guidance, intended base, and available verification evidence. Leave the author's implementation explanation out so the reviewer can trace the code independently.",
          minLength: 1,
          maxLength: 8000,
        }),
      },
      { additionalProperties: false },
    ),
    async execute(_call, params, signal, _update, ctx) {
      const { role, brief, purpose } = delegateInput.parse(params);
      const discoveryId = requireResearchDiscovery(role, purpose, selectedDiscovery?.(ctx));
      const config = await loadConfig();
      const parent = ctx.sessionManager.getSessionId();
      const managerExecutable = await requireIntegration(config, "worktrees").catch((error: unknown) => {
        const pending = blockedAttempt(parent);
        if (pending === undefined) throw error;
        throw new Error(
          `Delegation ${pending.id} (${pending.state}): owner lookup unavailable: ${processFailure(error).message}`,
          {
            cause: error,
          },
        );
      });
      const roles = config.profile;
      const settings = roles?.[role];
      const lead = roles?.[AgentRole.Lead];
      if (
        !leadModel ||
        !config.delegation.enabled ||
        !settings ||
        !lead ||
        ctx.model?.provider !== lead.provider ||
        ctx.model.id !== lead.model
      )
        throw new Error("Use the global Studio lead model with delegation enabled");
      const blocker = sessionBlocker(ctx);
      if (blocker !== undefined) throw new Error(blocker);
      const model = ctx.modelRegistry.find(settings.provider, settings.model);
      if (
        model?.provider !== settings.provider ||
        model.id !== settings.model ||
        !ctx.modelRegistry.hasConfiguredAuth(model) ||
        !runtimeModelAllowed(undefined, model)
      )
        throw new Error("The configured role model is unavailable in the global Studio profile");
      for (let pending = blockedAttempt(parent); pending !== undefined; pending = blockedAttempt(parent)) {
        if (reconciling.has(parent))
          throw new Error(`Delegation ${pending.id} (${pending.state}) is already being reconciled`);
        reconciling.add(parent);
        try {
          await reconcile(pending, managerExecutable);
        } finally {
          reconciling.delete(parent);
          onChange();
        }
      }
      if (active.size >= 2) throw new Error("Delegation is at capacity (two active attempts)");
      const id = randomUUID();
      const controller = new AbortController();
      active.set(id, controller);
      onChange();
      let attempt: Attempt | undefined;
      let child: AgentSession | undefined;
      try {
        const abort = !signal ? controller.signal : AbortSignal.any([signal, controller.signal]);
        abort.throwIfAborted();
        const runner = await import("../../delegation/runner.mjs");
        const [head, listing] = await Promise.all([
          run("git", ["rev-parse", "--verify", "HEAD"], { cwd: ctx.cwd }),
          run("git", ["worktree", "list", "--porcelain", "-z"], {
            cwd: ctx.cwd,
          }),
          run(managerExecutable, ["--version"], { cwd: ctx.cwd }),
        ]);
        const primary = listing.split("\0")[0]?.replace(/^worktree /, "");
        if (primary === undefined || !isAbsolute(primary)) throw new Error("Cannot identify the primary checkout");
        const source = commit.parse(head.trim());
        abort.throwIfAborted();
        attempt = {
          id,
          parent,
          role,
          ...(purpose === "research" ? { purpose, discovery: discoveryId } : {}),
          source,
          repository: ctx.cwd,
          model: `${model.provider}/${model.id}`,
          reasoning: settings.reasoning,
          state: State.Allocating,
          allocationAuthority: allocationAuthority(managerExecutable, ctx.cwd),
        };
        save(attempt);
        const worktree = await allocate(attempt, primary, managerExecutable);
        const record = attempt;
        record.state = State.Ready;
        save(record);
        const driverTools = await snapshotTools(worktree.path, source);
        abort.throwIfAborted();
        record.state = State.Launching;
        save(record);
        const sessionDir = join(stateHome(), "sessions", id);
        mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
        const result = await runner.runChild(
          ctx,
          role,
          purpose === "research" ? researchAssignment(brief, source) : brief,
          {
            pi,
            cwd: worktree.path,
            configCwd: ctx.cwd,
            model,
            thinkingLevel: settings.reasoning,
            maxTurns: 8,
            signal: abort,
            agentId: id,
            sessionDir,
            driverTools,
            onSessionCreated(session) {
              child = session;
              if (
                session.model?.provider !== model.provider ||
                session.model.id !== model.id ||
                z.enum(ReasoningLevel).safeParse(session.thinkingLevel).data !== settings.reasoning
              )
                throw new Error("The child runtime changed the requested model or reasoning level");
              record.session = session.sessionManager.getSessionId();
              const file = session.sessionManager.getSessionFile();
              if (file !== undefined) record.sessionFile = file;
              save(record);
            },
          },
        );
        const cancelled = abort.aborted || result.aborted;
        const failure = result.failure;
        record.state = cancelled ? State.Cancelled : failure === undefined ? State.Complete : State.Failed;
        save(record);
        const summary = cancelled ? "Child cancelled" : (failure ?? result.responseText);
        const bindingChanged = purpose === "research" && selectedDiscovery?.(ctx) !== discoveryId;
        const response =
          purpose === "research" && record.state === State.Complete
            ? researchResponse(brief, source, summary, bindingChanged)
            : summary.slice(0, 16_000);
        return {
          ...textResult(response),
          details: {
            id,
            source,
            worktree: worktree.id,
            session: record.session,
            state: record.state,
            ...(purpose === "research" ? { purpose, discovery: discoveryId, bindingChanged } : {}),
          },
        };
      } catch (error) {
        if (attempt && unresolved(attempt)) {
          attempt.state = attempt.state === State.Ready ? State.Failed : State.Uncertain;
          save(attempt);
        }
        throw new Error(`Delegation ${id}: ${processFailure(error).message}`);
      } finally {
        child?.dispose();
        active.delete(id);
        onChange();
      }
    },
  });
  return {
    blocks(parent: string): boolean {
      if (active.size > 0 || reconciling.has(parent)) return true;
      try {
        return existing().some((attempt) => attempt.parent === parent && unresolved(attempt));
      } catch {
        return true;
      }
    },
    syncTool,
    refresh,
  };
}
