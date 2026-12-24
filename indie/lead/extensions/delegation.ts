import { runtimeModelAllowed } from "../../execution/profile.ts";
import { integrationStatus, requireIntegration } from "../../integrations/availability.ts";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { defaultPaneKeybindings } from "../../components/pane-keybindings.ts";
import { DelegateActivity, inBackground, inline, plain } from "../../delegation/activity.ts";
import { belongsToLead, chooseName, specialistName, verifyResume } from "../../delegation/specialists.ts";
import { agentLabel } from "../../delegation/view.ts";
import { executeChild } from "../../delegation/execute.ts";
import { registerAgentView } from "./agents.ts";
import { Type } from "typebox";
import { z } from "zod";
import { AgentRole, type ModelSelection, loadConfig } from "../../config.ts";
import { processFailure, run } from "../../process.ts";
import {
  commit,
  nameSchema,
  delegateTool,
  resumeTool,
  roleSchema,
  State,
  textResult,
  type Attempt,
} from "../../delegation/contracts.ts";
import { claimResume, existing, save, unresolved } from "../../delegation/store.ts";
import { allocationAuthority, observeAllocation } from "../../delegation/worktree.ts";
import { researchResponse, requireResearchDiscovery } from "../../delegation/research.ts";

const delegateInput = z
  .object({
    name: nameSchema.optional(),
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
  const view = registerAgentView(
    pi,
    keys,
    (id) => active.get(id)?.abort(),
    async (ctx, agent, message) => {
      const { work } = await resume(ctx, agent, message);
      await work;
    },
  );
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
    const managed = [delegateTool, resumeTool];
    if (managed.some((name) => tools.includes(name) !== available)) {
      const others = tools.filter((name) => !managed.includes(name));
      pi.setActiveTools(available ? [...others, ...managed] : others);
    }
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
      ? `Use ${delegateTool} for independent repository inspection, review, or Morris research. Prefer a short name describing the specialist’s job and subject, such as retry_analyst or api_reviewer. Honor a name the operator requests. Each name stays with its conversation and pinned revision. Use resume_agent with its name and a follow-up message to continue a finished specialist on the same snapshot. A started receipt means the child is still working. Continue independent work and use the automatically delivered report before drawing conclusions. Do not poll or duplicate the assignment. Prefer background work. Use wait=true only for a requested synchronous handoff. For a researchable Morris question, use role explorer, purpose research, and a self-contained question: the child has a fresh context and sees only the committed snapshot.`
      : "Managed delegation is unavailable in this session. If asked to delegate, tell the operator.";
    return {
      systemPrompt: `${event.systemPrompt}\n\n${guidance} Do not launch Codex or Claude Code from the shell as a substitute for an Indie sub-agent.`,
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

  function roleModel(ctx: ExtensionContext, config: Awaited<ReturnType<typeof loadConfig>>, role: Attempt["role"]) {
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
    return { settings, model };
  }

  async function resume(ctx: ExtensionContext, agent: DelegateActivity, message: string, signal?: AbortSignal) {
    const record = agent.attempt;
    const { id, parent, role } = record;
    if (message.trim() === "" || message.length > 8000) throw new Error("Use a follow-up of 1 to 8000 characters.");
    if (!belongsToLead(record, ctx) || !view.owns(agent))
      throw new Error("The original conversation is no longer active.");
    if (record.purpose === "research" && selectedDiscovery?.(ctx) !== record.discovery) {
      throw new Error("Reopen the original Morris discovery first.");
    }
    if (active.has(id) || unresolved(record)) throw new Error("This specialist is still busy or needs recovery.");
    if (active.size >= 2) throw new Error("Delegation is at capacity (two active attempts)");
    if (reconciling.has(parent) || blockedAttempt(parent)) throw new Error("Resolve the outstanding delegation first.");
    const controller = new AbortController();
    const abort = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    active.set(id, controller);
    onChange();
    const release = () => {
      active.delete(id);
      onChange();
      view.settled(ctx, agent);
    };
    try {
      const config = await loadConfig();
      const { settings, model } = roleModel(ctx, config, role);
      const reasoning: string = settings.reasoning;
      if (record.model !== model.provider + "/" + model.id || record.reasoning !== reasoning) {
        throw new Error("The configured specialist profile changed. Start a new agent.");
      }
      const executable = await requireIntegration(config, "worktrees");
      const saved = await verifyResume(record, ctx, executable);
      abort.throwIfAborted();
      if (!view.owns(agent) || !belongsToLead(record, ctx)) throw new Error("The lead session changed.");
      claimResume(record);
      agent.begin(message);
      view.refresh(ctx);
      const work = executeChild(
        pi,
        ctx,
        agent,
        { ...saved, message, config },
        model,
        settings.reasoning,
        abort,
        view.redraw,
      ).finally(release);
      return { work, background: config.delegation.background };
    } catch (error) {
      release();
      throw error;
    }
  }

  function deliver(ctx: ExtensionContext, agent: DelegateActivity, work: Promise<string>) {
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
  }

  pi.registerTool({
    name: resumeTool,
    label: "Resume agent",
    defaultActive: false,
    exposure: "model-only",
    description:
      "Continue a named specialist in this conversation, with its existing history and original committed snapshot. Use the name or ID returned by spawn_agent.",
    parameters: Type.Object(
      {
        name: Type.String({ minLength: 1 }),
        message: Type.String({ minLength: 1, maxLength: 8000 }),
        wait: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    async execute(_call, { name, message, wait }, signal, _update, ctx) {
      const agent = view.find(ctx, name);
      if (!agent) throw new Error("No matching specialist in this conversation.");
      const record = agent.attempt;
      const { work, background } = await resume(ctx, agent, message, signal);
      const details = { id: record.id, name: specialistName(record), source: record.source };
      if (inBackground(ctx.mode === "tui", record.purpose === "research", background, wait)) {
        deliver(ctx, agent, work);
        return {
          ...textResult("Resumed " + details.name + " on " + record.source + ". The report will arrive automatically."),
          details,
        };
      }
      const summary = await work;
      const result =
        record.purpose === "research" && record.state === State.Complete
          ? researchResponse(message, record.source, summary, selectedDiscovery?.(ctx) !== record.discovery)
          : summary.slice(0, 16000);
      return { ...textResult(result), details: { ...details, state: record.state } };
    },
  });

  pi.registerTool({
    name: delegateTool,
    label: "Spawn agent",
    defaultActive: false,
    description:
      "Ask an isolated Explorer or Reviewer to inspect a committed snapshot. During Morris, use purpose research with Explorer for an independent, evidence-backed answer to one factual question.",
    exposure: "model-only",
    parameters: Type.Object(
      {
        name: Type.Optional(
          Type.String({
            description:
              "Prefer a unique, descriptive name such as retry_analyst. Use lowercase words separated by underscores unless the operator supplies a name. Defaults to the role with a number if needed.",
            pattern: "^[A-Za-z][A-Za-z0-9_-]{0,31}$",
          }),
        ),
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
      const brief = typeof args.brief === "string" ? inline(args.brief) : "";
      const title = theme.fg("toolTitle", theme.bold(agentLabel(args.role))) + "  " + theme.fg("muted", brief);
      if (context.expanded) return new Text(title, 0, 0);
      return { invalidate() {}, render: (width) => [truncateToWidth(title, width)] };
    },
    renderResult(result, options, theme, context) {
      const resultText = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      const receipt = z
        .object({ id: z.uuid(), name: z.string().optional(), state: z.enum(State) })
        .safeParse(result.details).data;
      if (context.isError || options.expanded || !receipt) {
        return new Text(theme.fg(context.isError ? "error" : "text", plain(resultText)), 0, 0);
      }
      const label = receipt.state === State.Allocating ? "Started" : receipt.state;
      return new Text(
        theme.fg(
          "muted",
          label +
            "  ·  /agents " +
            (receipt.name ?? receipt.id.slice(0, 8)) +
            "  ·  " +
            context.keyHint("app.tools.expand", "expand"),
        ),
        0,
        0,
      );
    },
    async execute(_call, params, signal, _update, ctx) {
      const { name, role, brief, purpose, wait } = delegateInput.parse(params);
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
      const { settings, model } = roleModel(ctx, config, role);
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
        const origin = ctx.sessionManager.getLeafId();
        record = {
          id,
          name: chooseName(
            existing().filter((item) => belongsToLead(item, ctx)),
            role,
            name,
          ),
          ...(origin !== null ? { origin } : {}),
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
        { primary, executable: managerExecutable, config },
        model,
        settings.reasoning,
        abort,
        view.redraw,
      ).finally(() => {
        release();
        view.settled(ctx, agent);
      });

      if (inBackground(ctx.mode === "tui", purpose === "research", config.delegation.background, wait)) {
        deliver(ctx, agent, work);
        return {
          ...textResult(
            `Started ${role} ${id} named ${specialistName(record)} on ${source}. Continue independent work. The report will arrive automatically.`,
          ),
          details: { id, name: specialistName(record), source, state: State.Allocating },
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
            name: specialistName(record),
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
