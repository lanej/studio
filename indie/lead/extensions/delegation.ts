import { runtimeModelAllowed } from "../../execution/profile.ts";
import { integrationStatus, requireIntegration } from "../../integrations/availability.ts";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { defaultPaneKeybindings } from "../../components/pane-keybindings.ts";
import { DelegateActivity, inBackground, inline, plain } from "../../delegation/activity.ts";
import {
  belongsToLead,
  chooseName,
  filterSpecialistPaths,
  specialistName,
  verifyResume,
} from "../../delegation/specialists.ts";
import { agentLabel } from "../../delegation/view.ts";
import { executeChild } from "../../delegation/execute.ts";
import { registerAgentView } from "./agents.ts";
import {
  contactInput,
  delegationTools,
  listPrefix,
  spawnInput,
} from "../../model-tools/dialects/delegation.ts";
import { z } from "zod";
import { AgentRole, type ModelSelection, loadConfig } from "../../config.ts";
import { processFailure, run } from "../../process.ts";
import { commit, State, textResult, type Attempt } from "../../delegation/contracts.ts";
import { claimResume, existing, save, unresolved } from "../../delegation/store.ts";
import { allocationAuthority, observeAllocation } from "../../delegation/worktree.ts";
import { researchResponse, requireResearchDiscovery } from "../../delegation/research.ts";

type Family = ReturnType<typeof delegationTools>;

// A spelling or schema shared by another extension does not grant lead access.
const registrations = new WeakMap<ExtensionAPI, Map<string, ToolInfo>>();

function owns(registry: ReadonlyMap<string, ToolInfo>, tool: ToolInfo) {
  const registered = registry.get(tool.name);

  return (
    registered !== undefined &&
    registered.parameters === tool.parameters &&
    registered.sourceInfo === tool.sourceInfo
  );
}

export function admittedDelegation(
  pi: ExtensionAPI,
  name: string,
  modelId: string | undefined,
): boolean {
  const owned = registrations.get(pi);
  if (owned === undefined || !owned.has(name) || !pi.getActiveTools().includes(name)) {
    return false;
  }

  const family = delegationTools(modelId);
  const entry = [family.spawn, family.followup, family.send, family.list].find(
    (item) => item?.name === name,
  );

  return (
    entry !== undefined &&
    pi
      .getAllTools()
      .some(
        (tool) => tool.name === name && tool.parameters === entry.parameters && owns(owned, tool),
      )
  );
}

export function admittedDelegationEffect(
  pi: ExtensionAPI,
  name: string,
  modelId: string | undefined,
): boolean {
  return name !== delegationTools(modelId).list.name && admittedDelegation(pi, name, modelId);
}

const displayInput = z.object({
  role: z.string().optional(),
  agent_type: z.string().optional(),
  subagent_type: z.string().optional(),
  brief: z.string().optional(),
  message: z.string().optional(),
  description: z.string().optional(),
  prompt: z.string().optional(),
});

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

  // Register only the configured lead's contract. On /studio-profile, Pi can
  // replace our own spawn_agent schema, but never another extension's tool.
  const owned = new Map<string, ToolInfo>();
  registrations.set(pi, owned);
  const track = (
    definition: Family["spawn"] | Family["list"] | NonNullable<Family["followup"] | Family["send"]>,
  ) => {
    const info = pi.getAllTools().find((tool) => tool.name === definition.name);
    if (info?.parameters === definition.parameters && info.exposure === "model-only") {
      owned.set(info.name, info);
    }
  };
  const current = () => delegationTools(leadModel?.model);
  const sessionBlocker = (ctx: ExtensionContext): string | undefined => {
    if (ctx.sessionManager.getSessionFile() === undefined) {
      return "Delegation requires a persistent lead session";
    }

    const { spawn, followup, send, list } = current();
    const names = new Set([
      "Agent",
      "subagent",
      "SubagentWorkflow",
      spawn.name,
      followup.name,
      send?.name,
      list.name,
    ]);
    if (pi.getAllTools().some((tool) => names.has(tool.name) && !owns(owned, tool))) {
      return "Unload the conflicting subagent extension before using managed delegation";
    }

    return undefined;
  };
  const syncTool = (ctx: ExtensionContext) => {
    const tools = pi.getActiveTools();
    const available =
      leadModel !== undefined &&
      ctx.model?.provider === leadModel.provider &&
      ctx.model.id === leadModel.model &&
      sessionBlocker(ctx) === undefined;
    const { spawn, followup, send, list } = current();
    const selected = new Set(
      available ? [spawn.name, followup.name, list.name, ...(send ? [send.name] : [])] : [],
    );
    const next = new Set(tools);
    for (const tool of pi.getAllTools()) {
      if (!owns(owned, tool)) {
        continue;
      }

      if (selected.has(tool.name)) {
        next.add(tool.name);
      } else {
        next.delete(tool.name);
      }
    }
    if (next.size !== tools.length || tools.some((name) => !next.has(name))) {
      pi.setActiveTools([...next]);
    }

    return available && [...selected].every((name) => next.has(name));
  };

  const refresh = async (ctx: ExtensionContext) => {
    leadModel = undefined;
    syncTool(ctx);
    try {
      const config = await loadConfig();
      if (
        config.profile &&
        config.delegation.enabled &&
        (await integrationStatus(config, "worktrees")).available
      ) {
        leadModel = config.profile.lead;
      }
    } catch {
      // The driver's session initializer reports configuration errors.
    }
    if (leadModel && sessionBlocker(ctx) === undefined) {
      const family = current();
      if (owned.get(family.spawn.name)?.parameters !== family.spawn.parameters) {
        registerSpawn(family.spawn);
        track(family.spawn);
      }

      if (!owned.has(family.list.name)) {
        registerList(family.list);
        track(family.list);
      }

      for (const tool of [family.followup, family.send]) {
        if (tool && !owned.has(tool.name)) {
          registerContact(tool);
          track(tool);
        }
      }
    }

    syncTool(ctx);
  };
  pi.on("session_start", async (_event, ctx) => refresh(ctx));
  pi.on("before_agent_start", (event, ctx) => {
    const available = syncTool(ctx);
    const { spawn, followup, send, list, background } = current();
    const running = send
      ? ` Use ${send.name} to steer a running specialist without starting a new turn.`
      : "";
    const guidance = available
      ? `Use ${spawn.name} for independent repository inspection, review, or Morris research. Use ${list.name} to find existing specialists if their identities or states are unclear, especially after restart or compaction. Reuse a suitable specialist on the right revision when possible. Prefer a short name describing the specialist’s job and subject, such as retry_analyst or api_reviewer. Honor a name the operator requests. Each name stays with its conversation and pinned revision. Use ${followup.name} with its name and a follow-up message to continue a finished specialist on the same snapshot.${running} A started receipt means the child is still working. Continue independent work and use the automatically delivered report before drawing conclusions. Do not poll or duplicate the assignment. Prefer background work. ${background} For a researchable Morris question, use the Explorer profile, purpose research, a unique name and a self-contained question. The child has a fresh context and sees only the committed snapshot.`
      : "Managed delegation is unavailable in this session. If asked to delegate, tell the operator.";

    return {
      systemPrompt: `${event.systemPrompt}\n\n${guidance} Do not launch Codex or Claude Code from the shell as a substitute for an Indie sub-agent.`,
    };
  });
  pi.on("session_shutdown", () => {
    for (const child of active.values()) {
      child.abort();
    }
  });

  const blockedAttempt = (parent: string) =>
    existing().find(
      (attempt) => attempt.parent === parent && unresolved(attempt) && !active.has(attempt.id),
    );

  const reconcile = async (attempt: Attempt, executable: string) => {
    const blocked = `Delegation ${attempt.id} (${attempt.state})`;
    const session = attempt.session ?? attempt.sessionFile;
    if (session !== undefined) {
      throw new Error(`${blocked} retained child session ${session}`);
    }

    if (attempt.worktree !== undefined) {
      throw new Error(
        `${blocked} retained worktree ${attempt.worktree.id} at ${attempt.worktree.path}`,
      );
    }

    if (attempt.state !== State.Uncertain) {
      throw new Error(`${blocked}: the original allocation or child launch has not settled`);
    }

    let recovered: Awaited<ReturnType<typeof observeAllocation>>;
    try {
      recovered = await observeAllocation(attempt, executable);
    } catch (error) {
      throw new Error(`${blocked}: owner lookup failed: ${processFailure(error).message}`, {
        cause: error,
      });
    }
    if (recovered !== undefined) {
      attempt.worktree = recovered;
      save(attempt);
      throw new Error(`${blocked} retained worktree ${recovered.id} at ${recovered.path}`);
    }

    if (attempt.allocationExited !== true || attempt.allocationAuthority === undefined) {
      throw new Error(
        `${blocked}: owner lookup found no checkout, but the original allocation process has not been confirmed stopped`,
      );
    }

    attempt.state = State.Failed;
    save(attempt);
  };

  function roleModel(
    ctx: ExtensionContext,
    config: Awaited<ReturnType<typeof loadConfig>>,
    role: Attempt["role"],
  ) {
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
    ) {
      throw new Error("Use the global Studio lead model with delegation enabled");
    }

    const blocker = sessionBlocker(ctx);
    if (blocker !== undefined) {
      throw new Error(blocker);
    }

    const model = ctx.modelRegistry.find(settings.provider, settings.model);
    if (
      model?.provider !== settings.provider ||
      model.id !== settings.model ||
      !ctx.modelRegistry.hasConfiguredAuth(model) ||
      !runtimeModelAllowed(undefined, model)
    ) {
      throw new Error("The configured role model is unavailable in the global Studio profile");
    }

    return { settings, model };
  }

  function specialistProfile(
    ctx: ExtensionContext,
    config: Awaited<ReturnType<typeof loadConfig>>,
    record: Attempt,
  ) {
    const { settings, model } = roleModel(ctx, config, record.role);
    const reasoning: string = settings.reasoning;
    if (record.model !== model.provider + "/" + model.id || record.reasoning !== reasoning) {
      throw new Error("The configured specialist profile changed. Start a new agent.");
    }

    return { settings, model };
  }

  async function resume(
    ctx: ExtensionContext,
    agent: DelegateActivity,
    message: string,
    signal?: AbortSignal,
  ) {
    const record = agent.attempt;
    const { id, parent } = record;
    if (message.trim() === "" || message.length > 8000) {
      throw new Error("Use a follow-up of 1 to 8000 characters.");
    }

    if (!belongsToLead(record, ctx) || !view.owns(agent)) {
      throw new Error("The original conversation is no longer active.");
    }

    if (record.purpose === "research" && selectedDiscovery?.(ctx) !== record.discovery) {
      throw new Error("Reopen the original Morris discovery first.");
    }

    if (active.has(id) || unresolved(record)) {
      throw new Error("This specialist is still busy or needs recovery.");
    }

    if (active.size >= 2) {
      throw new Error("Delegation is at capacity (two active attempts)");
    }

    if (reconciling.has(parent) || blockedAttempt(parent)) {
      throw new Error("Resolve the outstanding delegation first.");
    }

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
      const { settings, model } = specialistProfile(ctx, config, record);
      const executable = await requireIntegration(config, "worktrees");
      const saved = await verifyResume(record, ctx, executable);
      abort.throwIfAborted();
      if (!view.owns(agent) || !belongsToLead(record, ctx)) {
        throw new Error("The lead session changed.");
      }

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

  function registerList(tool: Family["list"]) {
    pi.registerTool({
      name: tool.name,
      label: "List agents",
      description:
        "List running and retained specialists belonging to this lead branch, with assignments, states and saved-session availability. Actual resume revalidates the profile and checkout.",
      parameters: tool.parameters,
      defaultActive: false,
      exposure: "model-only",
      renderResult(result, options, theme, context) {
        const agents = z
          .object({ agents: z.array(z.object({ name: z.string(), agent_status: z.string() })) })
          .safeParse(result.details).data?.agents;
        if (context.isError || options.expanded || agents === undefined) {
          const content = result.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          return new Text(theme.fg(context.isError ? "error" : "text", plain(content)), 0, 0);
        }

        const summary = agents
          .slice(0, 5)
          .map((agent) => agent.name + " · " + agent.agent_status)
          .join("  |  ");
        const count = agents.length === 1 ? "1 specialist" : String(agents.length) + " specialists";
        const line = theme.fg("muted", summary === "" ? count : count + "  ·  " + summary);
        return { invalidate() {}, render: (width) => [truncateToWidth(line, width)] };
      },
      async execute(_call, params, signal, _update, ctx) {
        if (!admittedDelegation(pi, tool.name, ctx.model?.id)) {
          throw new Error("This delegation tool is unavailable for the current model.");
        }

        const config = await loadConfig();
        if (
          !config.delegation.enabled ||
          sessionBlocker(ctx) !== undefined ||
          config.profile?.lead.provider !== ctx.model?.provider ||
          config.profile?.lead.model !== ctx.model?.id
        ) {
          throw new Error("Use the configured lead model with delegation enabled.");
        }

        signal?.throwIfAborted();
        const agents = filterSpecialistPaths(view.roster(ctx), listPrefix(tool, params));
        return { ...textResult(JSON.stringify({ agents })), details: { agents } };
      },
    });
  }

  function registerContact(tool: NonNullable<Family["followup"] | Family["send"]>) {
    const steerOnly = tool.action === "steer";
    const canSteer = tool.action !== "resume";
    pi.registerTool({
      name: tool.name,
      label: steerOnly ? "Message agent" : "Continue agent",
      defaultActive: false,
      exposure: "model-only",
      description: steerOnly
        ? "Queue a message for a running specialist. Does not start a turn. Use followup_task for an idle specialist."
        : "Continue a named specialist on its original snapshot and history." +
          (canSteer ? " If active, queue the message for its next model request." : ""),
      parameters: tool.parameters,
      async execute(_call, params, signal, _update, ctx) {
        if (
          owned.get(tool.name)?.parameters !== tool.parameters ||
          !admittedDelegation(pi, tool.name, ctx.model?.id)
        ) {
          throw new Error("This delegation tool is unavailable for the current model.");
        }

        const { name, message, wait } = contactInput(tool, params);
        const agent = view.find(ctx, name);
        if (!agent) {
          throw new Error("No matching specialist in this conversation.");
        }

        const record = agent.attempt;
        const details = { id: record.id, name: specialistName(record), source: record.source };
        const turn = active.get(record.id);
        if (canSteer && turn) {
          const config = await loadConfig();
          specialistProfile(ctx, config, record);
          signal?.throwIfAborted();
          if (record.purpose === "research") {
            throw new Error("Wait for the current Morris question to finish.");
          }

          if (
            !view.owns(agent) ||
            !belongsToLead(record, ctx) ||
            active.get(record.id) !== turn ||
            !agent.steer
          ) {
            throw new Error(
              "This specialist is changing turns. Check the report before continuing.",
            );
          }

          if (wait === true) {
            throw new Error("A live message cannot wait for a separate report.");
          }

          agent.steer(message);
          return { ...textResult("Queued a message for " + details.name + "."), details };
        }

        if (steerOnly) {
          throw new Error("This specialist is idle. Use followup_task to start a turn.");
        }

        const { work, background } = await resume(ctx, agent, message, signal);
        if (inBackground(ctx.mode === "tui", record.purpose === "research", background, wait)) {
          deliver(ctx, agent, work);

          return {
            ...textResult(
              "Resumed " +
                details.name +
                " on " +
                record.source +
                ". The report will arrive automatically.",
            ),
            details,
          };
        }

        const summary = await work;
        const result =
          record.purpose === "research" && record.state === State.Complete
            ? researchResponse(
                message,
                record.source,
                summary,
                selectedDiscovery?.(ctx) !== record.discovery,
              )
            : summary.slice(0, 16000);
        return { ...textResult(result), details: { ...details, state: record.state } };
      },
    });
  }

  function registerSpawn(tool: Family["spawn"]) {
    pi.registerTool({
      name: tool.name,
      label: "Spawn agent",
      defaultActive: false,
      description:
        "Ask a read-only specialist to inspect a committed snapshot. Defaults to exploration. Choose reviewer for an independent review. Morris research requires an Explorer and purpose research.",
      exposure: "model-only",
      parameters: tool.parameters,
      renderCall(raw, theme, context) {
        const args = displayInput.safeParse(raw).data;
        const brief = inline(
          args?.description ?? args?.message ?? args?.brief ?? args?.prompt ?? "",
        );
        const role = args?.role ?? args?.agent_type ?? args?.subagent_type;
        const label = agentLabel(role === "reviewer" ? AgentRole.Reviewer : AgentRole.Explorer);
        const title = theme.fg("toolTitle", theme.bold(label)) + "  " + theme.fg("muted", brief);
        if (context.expanded) {
          return new Text(title, 0, 0);
        }

        return { invalidate() {}, render: (width) => [truncateToWidth(title, width)] };
      },
      renderResult(result, options, theme, context) {
        const resultText = result.content
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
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
        if (
          owned.get(tool.name)?.parameters !== tool.parameters ||
          !admittedDelegation(pi, tool.name, ctx.model?.id)
        ) {
          throw new Error("This delegation tool is unavailable for the current model.");
        }

        const { name, role, brief, purpose, wait } = spawnInput(tool, params);
        if (brief.trim() === "") {
          throw new Error("A self-contained assignment is required.");
        }

        const discoveryId = requireResearchDiscovery(role, purpose, selectedDiscovery?.(ctx));
        const config = await loadConfig();
        const parent = ctx.sessionManager.getSessionId();
        const managerExecutable = await requireIntegration(config, "worktrees").catch(
          (error: unknown) => {
            const pending = blockedAttempt(parent);
            if (pending === undefined) {
              throw error;
            }

            throw new Error(
              `Delegation ${pending.id} (${pending.state}): owner lookup unavailable: ${processFailure(error).message}`,
              {
                cause: error,
              },
            );
          },
        );
        const { settings, model } = roleModel(ctx, config, role);
        for (
          let pending = blockedAttempt(parent);
          pending !== undefined;
          pending = blockedAttempt(parent)
        ) {
          if (reconciling.has(parent)) {
            throw new Error(
              `Delegation ${pending.id} (${pending.state}) is already being reconciled`,
            );
          }

          reconciling.add(parent);
          try {
            await reconcile(pending, managerExecutable);
          } finally {
            reconciling.delete(parent);
            onChange();
          }
        }
        if (active.size >= 2) {
          throw new Error("Delegation is at capacity (two active attempts)");
        }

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
          if (checkout === undefined || !isAbsolute(checkout)) {
            throw new Error("Cannot identify the primary checkout");
          }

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
              current().followup.name,
            ),
            ...(origin !== null ? { origin } : {}),
            parent,
            assignment: brief,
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

        if (
          inBackground(
            ctx.mode === "tui",
            purpose === "research",
            config.delegation.background,
            wait,
          )
        ) {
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
              ...(purpose === "research"
                ? { purpose, discovery: discoveryId, bindingChanged }
                : {}),
            },
          };
        } catch (error) {
          throw new Error(`Delegation ${id}: ${processFailure(error).message}`, { cause: error });
        }
      },
    });
  }

  return {
    blocks(parent: string): boolean {
      if (active.size > 0 || reconciling.has(parent)) {
        return true;
      }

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
