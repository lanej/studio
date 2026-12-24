import { runtimeModelAllowed } from "../../execution/profile.ts";
import { integrationStatus, requireIntegration } from "../../integrations/availability.ts";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { defaultPaneKeybindings } from "../../components/pane-keybindings.ts";
import { DelegateActivity, inBackground, inline, plain } from "../../delegation/activity.ts";
import { executeChild } from "../../delegation/execute.ts";
import { registerAgentView } from "./agents.ts";
import { Type } from "typebox";
import { z } from "zod";
import { AgentRole, type ModelSelection, loadConfig } from "../../config.ts";
import { processFailure, run } from "../../process.ts";
import { commit, delegateTool, roleSchema, State, textResult, type Attempt } from "../../delegation/contracts.ts";
import { existing, save, unresolved } from "../../delegation/store.ts";
import { allocationAuthority, observeAllocation } from "../../delegation/worktree.ts";
import { researchResponse, requireResearchDiscovery } from "../../delegation/research.ts";

const delegateInput = z
  .object({
    role: roleSchema,
    wait: z.boolean().optional(),
    brief: z.string().trim().min(1).max(8000),
    purpose: z.literal("research").optional(),
  })
  .strict();

export function registerDelegation(
  pi: ExtensionAPI,
  onChange: () => void,
  keys = defaultPaneKeybindings,
  selectedDiscovery?: (ctx: ExtensionContext) => string | undefined,
) {
  const active = new Map<string, AbortController>();
  const view = registerAgentView(pi, keys, (id) => active.get(id)?.abort());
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
      ? `Use ${delegateTool} for independent repository inspection, review, or Morris research. A started receipt means the child is still working. Continue independent work and use the automatically delivered report before drawing conclusions. Do not poll or duplicate the assignment. Prefer background work. Use wait=true only for a requested synchronous handoff. For a researchable Morris question, use role explorer, purpose research, and a self-contained question: the child has a fresh context and sees only the committed snapshot.`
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
      "Ask an isolated Explorer or Reviewer to inspect a committed snapshot. During Morris, use purpose research with Explorer for an independent, evidence-backed answer to one factual question.",
    exposure: "model-only",
    parameters: Type.Object(
      {
        role: Type.Union([Type.Literal(AgentRole.Explorer), Type.Literal(AgentRole.Reviewer)]),
        wait: Type.Optional(
          Type.Boolean({
            description:
              "Wait for the report in this call. By default interactive leads receive it asynchronously. Morris research and non-interactive calls always wait.",
          }),
        ),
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
    renderCall(args, theme, context) {
      const role = typeof args.role === "string" ? inline(args.role) : "agent";
      const brief = typeof args.brief === "string" ? inline(args.brief) : "";
      const title = theme.fg("toolTitle", theme.bold("Delegate · " + role)) + "  " + theme.fg("muted", brief);
      if (context.expanded) return new Text(title, 0, 0);
      return { invalidate() {}, render: (width) => [truncateToWidth(title, width)] };
    },
    renderResult(result, options, theme, context) {
      const resultText = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      const receipt = z.object({ id: z.uuid(), state: z.enum(State) }).safeParse(result.details).data;
      if (context.isError || options.expanded || !receipt) {
        return new Text(theme.fg(context.isError ? "error" : "text", plain(resultText)), 0, 0);
      }
      const label = receipt.state === State.Allocating ? "Started" : receipt.state;
      return new Text(
        theme.fg(
          "muted",
          label + "  ·  /agents " + receipt.id.slice(0, 8) + "  ·  " + context.keyHint("app.tools.expand", "expand"),
        ),
        0,
        0,
      );
    },
    async execute(_call, params, signal, _update, ctx) {
      const { role, brief, purpose, wait } = delegateInput.parse(params);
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
      const abort = !signal ? controller.signal : AbortSignal.any([signal, controller.signal]);
      const release = () => {
        active.delete(id);
        onChange();
      };
      let primary: string;
      let record: Attempt;
      try {
        abort.throwIfAborted();
        const [head, listing] = await Promise.all([
          run("git", ["rev-parse", "--verify", "HEAD"], { cwd: ctx.cwd }),
          run("git", ["worktree", "list", "--porcelain", "-z"], {
            cwd: ctx.cwd,
          }),
          run(managerExecutable, ["--version"], { cwd: ctx.cwd }),
        ]);
        const checkout = listing.split("\0")[0]?.replace(/^worktree /, "");
        if (checkout === undefined || !isAbsolute(checkout)) throw new Error("Cannot identify the primary checkout");
        primary = checkout;
        const source = commit.parse(head.trim());
        abort.throwIfAborted();
        record = {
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
        save(record);
      } catch (error) {
        release();
        throw new Error(`Delegation ${id}: ${processFailure(error).message}`, { cause: error });
      }

      const { source } = record;
      const agent = new DelegateActivity(record, brief);
      view.start(ctx, agent);
      const work = executeChild(
        pi,
        ctx,
        agent,
        primary,
        managerExecutable,
        model,
        settings.reasoning,
        abort,
        view.redraw,
      ).finally(() => {
        release();
        view.refresh(ctx);
      });

      if (inBackground(ctx.mode === "tui", purpose === "research", config.delegation.background, wait)) {
        work
          .then(
            (summary) => {
              view.deliver(ctx, agent, summary.slice(0, 16_000));
            },
            (error: unknown) => {
              view.deliver(ctx, agent, processFailure(error).message);
            },
          )
          .catch((error: unknown) => {
            ctx.ui.notify(processFailure(error).message, "error");
          });
        return {
          ...textResult(
            `Started ${role} ${id} on ${source}. Continue independent work. The report will arrive automatically.`,
          ),
          details: { id, source, state: State.Allocating },
        };
      }
      try {
        const summary = await work;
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
            worktree: record.worktree?.id,
            session: record.session,
            state: record.state,
            ...(purpose === "research" ? { purpose, discovery: discoveryId, bindingChanged } : {}),
          },
        };
      } catch (error) {
        throw new Error(`Delegation ${id}: ${processFailure(error).message}`, { cause: error });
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
