import { DocumentKind, DocumentOwnerKind } from "../planning/model.ts";
import { requirePlanningDocumentHooks } from "../planning/document-hooks.ts";
import type { PaneKeybindings } from "../pane-keybindings.ts";
import type { OpenTasks } from "../tasks/panel.ts";
import { renderPlanCall } from "../plan-renderer.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { Type } from "typebox";
import { isDeepStrictEqual } from "node:util";
import { selectorText } from "@lanej/pi-components";
import { z } from "zod";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { registerSocratesControls } from "../lead/extensions/socrates.ts";
import { specificationGaps, SpecStatus } from "../socrates/spec.ts";
import { specificationToken } from "../socrates/assessment.ts";
import { prepareSpecificationFreeze } from "../socrates/freeze.ts";
import { loadConfig, ModelCapability, ReasoningLevel, requireProfile, workerForTask } from "../config.ts";
import { socratesGuidance } from "../socrates/guidance.ts";
import { LeadMode, TaskDelivery, describePlan, draftSchema, planDigest, reviseDelivery } from "../planning/plan.ts";
import { isEntry, PiEntryType } from "../runtime.ts";
import { reviewHandoff } from "./handoff-review.ts";
import { saveDiscoveryPlan, handoffDraft } from "./plan.ts";
import { Discoveries } from "./store.ts";
import type { Discovery } from "./model.ts";

const selectionType = "studio:discovery";
const continuationType = "studio:socrates-continue";
const continueDiscovery = "Continue the saved Socrates discovery automatically.";
const markerSchema = z.object({
  id: z.uuid().nullable(),
  project: z.string(),
  session: z.string().optional(),
});

function discoveryStatus(record: Discovery): string {
  const spec = record.specification;
  if (!spec) return "not started";
  if (spec.status === SpecStatus.Frozen || !spec.exchange) return spec.status;
  return !spec.exchange.answer ? "question open" : "answer saved";
}

export function registerDiscovery(
  pi: ExtensionAPI,
  onSelectionChange?: () => void,
  openTasks?: OpenTasks,
  keybindings?: PaneKeybindings,
  chooseProfile?: (name: string, ctx: ExtensionContext) => Promise<void>,
) {
  let pending = false;
  let runningDiscoveryCommand = false;
  const discoveryBusy = () => pending || runningDiscoveryCommand;
  const documentActionBusy = () => discoveryBusy() || documents.pending();
  let selected: string | undefined;
  let run: { record: Discovery; session: string; continuing: boolean; completed: boolean } | undefined;
  const offered = new Map<string, string>();
  const storage = <T>(operation: (store: Discoveries) => T): T => {
    const db = new Discoveries();
    try {
      return operation(db);
    } finally {
      db.close();
    }
  };
  const locate = (ctx: ExtensionContext): string | undefined => {
    const project = realpathSync(ctx.cwd);
    const marker = ctx.sessionManager
      .getBranch()
      .findLast((entry) => isEntry(entry, PiEntryType.Custom) && entry.customType === selectionType);
    if (!marker || !isEntry(marker, PiEntryType.Custom)) return undefined;
    const parsed = markerSchema.safeParse(marker.data);
    return parsed.success &&
      parsed.data.project === project &&
      (parsed.data.session === ctx.sessionManager.getSessionId() ||
        (parsed.data.session === undefined && ctx.sessionManager.getHeader()?.parentSession === undefined))
      ? (parsed.data.id ?? undefined)
      : undefined;
  };
  const bind = (record: Discovery, ctx: ExtensionContext): void => {
    pi.appendEntry(selectionType, {
      id: record.id,
      project: record.project,
      session: ctx.sessionManager.getSessionId(),
    });
    selected = record.id;
    onSelectionChange?.();
  };
  const create = (ctx: ExtensionContext, title: string): void => {
    bind(
      storage((db) => db.create(ctx.cwd, ctx.sessionManager.getSessionId(), title)),
      ctx,
    );
  };
  const get = (): Discovery => {
    const id = selected;
    if (id === undefined) throw new Error("Start with /socrates or /plan-draft, or select with /discoveries");
    return storage((db) => db.get(id));
  };
  const requireBinding = (ctx: ExtensionContext): Promise<Discovery> => {
    selected = locate(ctx);
    const record = get();
    if (record.project !== realpathSync(ctx.cwd)) throw new Error("Select a discovery for this project");
    return Promise.resolve(record);
  };
  const documents = requirePlanningDocumentHooks(pi);
  documents.bind({
    current(ctx) {
      const id = locate(ctx);
      if (id === undefined) return undefined;
      const project = realpathSync(ctx.cwd);
      const record = storage((db) => db.find(id));
      if (!record || record.project !== project) return undefined;
      return {
        kind: DocumentOwnerKind.Discovery,
        id,
        project,
        conversationId: ctx.sessionManager.getSessionId(),
        read: () => storage((db) => db.get(id)),
        changeWithWitness: (operationId, command, update, result) =>
          storage((db) => db.changeWithWitness(id, operationId, command, update, result)),
        validate: async (currentContext) => {
          const current = await requireBinding(currentContext);
          if (current.id !== id || current.project !== project) throw new Error("The selected discovery changed");
        },
      };
    },
    changed(ctx) {
      socrates.refresh(ctx);
    },
  });
  const selectedRecord = (ctx: ExtensionContext): Discovery | undefined => {
    const id = locate(ctx);
    if (id === undefined) return undefined;
    const record = storage((db) => db.find(id));
    return record?.project === realpathSync(ctx.cwd) ? record : undefined;
  };
  pi.on("session_start", (event, ctx) => {
    selected = undefined;
    run = undefined;
    offered.clear();
    if (event.reason === "fork")
      pi.appendEntry(selectionType, {
        id: null,
        project: realpathSync(ctx.cwd),
        session: ctx.sessionManager.getSessionId(),
      });
  });
  pi.on("before_agent_start", async (event, ctx) => {
    const record = selectedRecord(ctx);
    selected = record?.id;
    run =
      !record?.specification || record.handoff || record.approved !== undefined || documents.pending()
        ? undefined
        : {
            record,
            session: ctx.sessionManager.getSessionId(),
            continuing: event.messageType === "custom" && event.message.customType === continuationType,
            completed: false,
          };
    const directCoding =
      "You are the coding agent in the current checkout. Carry out requested code changes directly, using your editing, shell, and verification tools. For a requested plan, plan locally. Socrates is an optional workflow started by the operator.";
    if (!record) return { systemPrompt: `${event.systemPrompt}\n\n${directCoding}` };
    if (record.handoff || record.approved !== undefined)
      return {
        systemPrompt: [
          event.systemPrompt,
          directCoding,
          "The operator has handed off the selected work. Leave its execution to the runtime and continue other work directly in this conversation.",
        ].join("\n\n"),
      };
    const config = await loadConfig();
    const roles = config.profile;
    const capabilities = Object.values(ModelCapability)
      .filter((tier) => tier === ModelCapability.Standard || roles?.workerModels[tier] !== undefined)
      .map((capability) => {
        if (!roles) return capability;
        const worker = workerForTask(roles, {
          capability,
          reasoning: ReasoningLevel.Off,
        });
        const model = ctx.modelRegistry.find(worker.provider, worker.model);
        const levels = !model
          ? []
          : getSupportedThinkingLevels(model).filter((level) => z.enum(ReasoningLevel).safeParse(level).success);
        return levels.length === 0 ? capability : `${capability} (${levels.join(", ")})`;
      });
    const assignmentGuidance = `Choose a worker capability and reasoning for each proposed bead. Available choices with known reasoning levels: ${capabilities.join("; ")}. Use fast for routine bounded work, standard for typical implementation, and advanced for complex or high-consequence work. Choose reasoning based on the task's uncertainty and verification needs.`;
    if (!record.specification)
      return {
        systemPrompt: [
          event.systemPrompt,
          directCoding,
          assignmentGuidance,
          ...(record.leadPlan.draft === null
            ? []
            : [`Local proposal · ${record.title}`, describePlan(record.leadPlan.draft, "proposal")]),
        ].join("\n\n"),
      };
    return {
      systemPrompt: [
        event.systemPrompt,
        `Selected discovery · ${record.title}`,
        await socratesGuidance(),
        assignmentGuidance,
        "Develop the specification and its proposed beads together. Keep the decomposition current as answers change task scope, dependencies, acceptance, or verification. Use draft_implementation_plan to persist it locally. Actual beads and worker dispatch require the operator's final handoff approval.",
      ].join("\n\n"),
    };
  });
  // Only the daily-driver command accepts a discovery title.
  const socrates = registerSocratesControls(
    {
      ...pi,
      registerCommand(name, command) {
        pi.registerCommand(
          name,
          name === "socrates"
            ? {
                ...command,
                description: "/socrates [TITLE] — start a new discovery with TITLE; omit it to continue or start one",
                async handler(argument, ctx) {
                  if (documentActionBusy()) throw new Error("Wait for the discovery command");
                  runningDiscoveryCommand = true;
                  try {
                    await command.handler(argument, ctx);
                  } finally {
                    runningDiscoveryCommand = false;
                  }
                },
              }
            : command,
        );
      },
    },
    {
      get: (id) => (id === "selected" ? get() : storage((db) => db.get(id))),
      change: (id, update) => storage((db) => db.change(id === "selected" ? get().id : id, update)),
    },
    "selected",
    requireBinding,
    (active) => {
      pending = active;
    },
    {
      discovery: true,
      openTasks,
      keybindings,
      subject: "this discovery; Beads is not required",
      documents,
      identity: (record) => record.id,
      label: (record) => record.title,
      snapshot: selectedRecord,
      select: (argument, ctx) => {
        const title = argument.trim();
        selected = locate(ctx);
        if (title !== "" || selected === undefined) create(ctx, title === "" ? "Discovery" : title);
        else {
          const record = get();
          if (!record.specification && (record.handoff || record.approved !== undefined))
            throw new Error("This plan has already been handed off. Start a new discovery with /socrates TITLE.");
        }
        return Promise.resolve();
      },
      check: (record, revision) => {
        const current = get();
        if (current.id !== record.id || current.revision !== revision)
          throw new Error("The selected discovery changed");
        return Promise.resolve();
      },
    },
  );
  pi.registerCommand("discoveries", {
    description: "Select a saved project discovery by title for /socrates",
    async handler(_arg, ctx) {
      if (documentActionBusy() || !ctx.isIdle()) throw new Error("Wait for the lead turn to settle");
      const project = realpathSync(ctx.cwd);
      const records = storage((db) => db.list(project));
      if (records.length === 0) {
        ctx.ui.notify("No saved discoveries for this project.", "info");
        return;
      }
      if (!ctx.hasUI) throw new Error("Open the Pi TUI to select a discovery");
      const session = ctx.sessionManager.getSessionId();
      const leaf = ctx.sessionManager.getLeafId();
      const current = locate(ctx);
      const choices = records.map((record, index) => {
        const title = selectorText(record.title).replace(/\s+/gu, " ");
        const active = record.id === current ? " · selected" : "";
        const number = records.length - index;
        return `#${String(number)} ${title} · ${discoveryStatus(record)}${active}`;
      });
      runningDiscoveryCommand = true;
      try {
        const choice = await ctx.ui.select("Select a saved discovery", choices);
        if (choice === undefined) return;
        const record = records[choices.indexOf(choice)];
        if (
          !record ||
          project !== realpathSync(ctx.cwd) ||
          session !== ctx.sessionManager.getSessionId() ||
          leaf !== ctx.sessionManager.getLeafId() ||
          !ctx.isIdle() ||
          documents.pending()
        )
          throw new Error("Open /discoveries again for this conversation");
        if (record.id !== current) {
          bind(record, ctx);
          socrates.refresh(ctx);
        }
      } finally {
        runningDiscoveryCommand = false;
      }
    },
  });
  pi.registerCommand("socrates-end", {
    description: "Save the discovery and return to direct coding",
    handler(_argument, ctx) {
      if (documentActionBusy() || !ctx.isIdle()) throw new Error("Wait for the lead turn to settle");
      if (locate(ctx) !== undefined) {
        pi.appendEntry(selectionType, {
          id: null,
          project: realpathSync(ctx.cwd),
        });
        selected = undefined;
        onSelectionChange?.();
        socrates.refresh(ctx);
      }
      ctx.ui.notify("Direct coding. Resume a saved discovery with /discoveries.", "info");
      return Promise.resolve();
    },
  });
  pi.registerCommand("spec-reopen", {
    description: "Preserve the frozen specification and reopen this discovery",
    async handler(_arg, ctx) {
      const record = await requireBinding(ctx);
      if (documents.pending() || !ctx.isIdle()) throw new Error("Wait for the lead turn to settle");
      storage((db) =>
        db.change(record.id, (row) => {
          if (row.specification?.status !== SpecStatus.Frozen) throw new Error("No frozen specification to reopen");
          if (row.approved !== undefined || row.handoff || row.graph)
            throw new Error(
              "This discovery has been handed off. Use /tasks to track it or /socrates TITLE to start a separate discovery.",
            );
          row.history.push(row.specification);
          row.revision = randomUUID();
          row.specification = {
            ...row.specification,
            version: row.specification.version + 1,
            status: SpecStatus.Interrogating,
            acceptedRevision: row.revision,
            approvalAt: undefined,
          };
          row.leadPlan = { mode: LeadMode.Planning, draft: null };
          row.planSpecificationRevision = undefined;
        }),
      );
      onSelectionChange?.();
      socrates.refresh(ctx);
      pi.sendUserMessage(
        "Resume discovery. Preserve settled decisions and explain any changed scope before drafting a new specification.",
      );
    },
  });
  pi.registerCommand("plan-draft", {
    description: "Draft or revise a private work breakdown in this conversation",
    async handler(argument, ctx) {
      if (documents.pending() || !ctx.isIdle()) throw new Error("Wait for the lead turn to settle");
      if (locate(ctx) === undefined) {
        const title = argument.trim();
        create(ctx, title === "" ? "Work breakdown" : title);
      }
      const record = await requireBinding(ctx);
      if (record.handoff || record.approved !== undefined)
        throw new Error("This breakdown has been handed off. Use /socrates-end to start a separate plan.");
      pi.sendUserMessage(
        `Draft or revise the local work breakdown: proposed tasks, dependencies, acceptance criteria, and checks. ${argument}`,
      );
    },
  });
  pi.registerTool({
    name: "draft_implementation_plan",
    renderCall: renderPlanCall,
    label: "Draft work breakdown",
    description:
      "Save proposed beads with scope, requirements, dependencies, acceptance, verification, and a worker capability and reasoning level per task. Standard uses the profile's worker model. During Socrates, revise the breakdown when an answer affects the work. Outside Socrates, use only for an explicitly requested local plan.",
    parameters: Type.Object({
      expectedRevision: Type.Optional(
        Type.String({
          description:
            "Required when replacing an existing plan. Use the exact revision from the document snapshot used to prepare this candidate.",
        }),
      ),
      summary: Type.String(),
      tasks: Type.Array(
        Type.Object({
          key: Type.String(),
          title: Type.String(),
          description: Type.String(),
          acceptance: Type.String(),
          blockedBy: Type.Optional(Type.Array(Type.String())),
          requirements: Type.Optional(Type.Array(Type.String())),
          owns: Type.Optional(Type.Array(Type.String())),
          hold: Type.Optional(Type.Boolean()),
          delivery: Type.Optional(Type.Enum(TaskDelivery)),
          check: Type.Optional(Type.Array(Type.String())),
          assignment: Type.Object({
            capability: Type.Enum(ModelCapability),
            reasoning: Type.Enum(ReasoningLevel),
          }),
        }),
      ),
    }),
    async execute(_call, params, _signal, _update, ctx) {
      if (discoveryBusy()) throw new Error("Wait for the discovery command");
      const { expectedRevision, ...candidate } = params;
      const draft = draftSchema.parse(candidate);
      if (draft.tasks.some((task) => task.assignment === undefined))
        throw new Error("Specify worker capability and reasoning for every task");
      if (locate(ctx) === undefined) {
        create(ctx, draft.summary);
        documents.capture(ctx);
      }
      const record = await requireBinding(ctx);
      storage((db) =>
        db.change(record.id, (row) => {
          if (row.approved !== undefined) throw new Error("This breakdown is already approved; create a new discovery");
          if (row.specification) socrates.checkReview?.(row, ctx);
          documents.assertAgent(DocumentKind.Plan, row, ctx, expectedRevision);
          saveDiscoveryPlan(row, draft);
        }),
      );
      documents.committed(DocumentKind.Plan, ctx);
      const saved = get().specification;
      return {
        content: [
          {
            type: "text",
            text:
              saved && (saved.pendingReview || saved.coverageRevision === undefined)
                ? "Draft saved. Review the updated plan with draft_socrates_specification before the next question, freeze, or handoff. Update the affected properties."
                : saved?.status === SpecStatus.Frozen
                  ? "Draft saved. Studio can offer execution review when the frozen plan is ready."
                  : "Draft saved. /plan to inspect the proposed work.",
          },
        ],
        details: {},
      };
    },
  });
  pi.registerCommand("plan", {
    description: "Inspect the selected work breakdown",
    async handler(_arg, ctx) {
      await requireBinding(ctx);
      await socrates.inspect(ctx, "implementation");
    },
  });
  pi.registerCommand("plan-delivery", {
    description: "Change a proposed task delivery: <task-key> <local|pull-request>",
    async handler(argument, ctx) {
      const record = await requireBinding(ctx);
      storage((db) =>
        db.change(record.id, (row) => {
          if (row.approved !== undefined || row.leadPlan.mode !== LeadMode.Planning || row.leadPlan.draft === null)
            throw new Error("No unapproved draft to revise");
          // Changing one delivery does not review the full plan against a newer specification.
          saveDiscoveryPlan(row, reviseDelivery(row.leadPlan.draft, argument), false);
        }),
      );
      socrates.refresh(ctx);
      ctx.ui.notify("Delivery proposal updated. Use /plan to review it.", "info");
    },
  });
  async function reviewExecution(argument: string, ctx: ExtensionContext, alreadyReviewing = false) {
    if (argument.trim() !== "")
      throw new Error("Use /plan-approve without a mode; the runtime follows Zellij configuration");
    if (documents.pending() || !ctx.isIdle()) throw new Error("Wait for the lead turn to settle");
    const record = await requireBinding(ctx);
    const draft = handoffDraft(record);
    const digest = planDigest(draft);
    if (!alreadyReviewing && discoveryBusy()) throw new Error("Wait for the discovery command");
    pending = true;
    try {
      const { handoffTarget, handoffWorkers, approveHandoff, retainedInteractiveTarget } = await import(
        "../execution/handoff.ts"
      );
      const config = await loadConfig();
      const target = handoffTarget(config, record);
      const workers = handoffWorkers(config, draft);
      const { lead, worker, reviewer } = requireProfile(config);
      const interactive = retainedInteractiveTarget(record);
      if (
        !(await reviewHandoff(ctx, {
          title: record.title,
          draft,
          specification: record.specification,
          project: target.root,
          sourceId: target.id,
          profile: `global · lead ${lead.provider}/${lead.model} · worker ${worker.provider}/${worker.model} · reviewer ${reviewer.provider}/${reviewer.model}`,
          workers,
          execution: interactive
            ? `retained Zellij target ${interactive.session}, tab ${String(interactive.tab)}`
            : config.integrations.zellij.enabled
              ? "Studio-owned Zellij worker session"
              : "Headless (Zellij disabled)",
        }))
      )
        return;
      const current = await requireBinding(ctx);
      if (
        current.id !== record.id ||
        current.revision !== record.revision ||
        !isDeepStrictEqual(current.specification, record.specification) ||
        current.leadPlan.draft === null ||
        planDigest(current.leadPlan.draft) !== digest
      )
        throw new Error("The displayed breakdown changed; review it again");
      await approveHandoff(current, target, interactive, workers);
      ctx.ui.notify("Approved work is queued in Beads. The lead remains free.", "info");
    } finally {
      pending = false;
      socrates.refresh(ctx);
    }
  }
  pi.registerCommand("plan-approve", {
    description: "Review and authorize the plan for runtime execution",
    handler: (argument, ctx) => reviewExecution(argument, ctx),
  });
  pi.on("agent_end", (event) => {
    if (!run) return;
    const last = event.messages.findLast((message) => message.role === "assistant");
    run.completed = last?.stopReason === "stop";
  });
  pi.on("agent_settled", async (event, ctx) => {
    const completed = run;
    run = undefined;
    if (
      completed?.completed !== true ||
      event.aborted ||
      !ctx.hasUI ||
      !ctx.isIdle() ||
      ctx.hasPendingMessages() ||
      documentActionBusy() ||
      completed.session !== ctx.sessionManager.getSessionId()
    )
      return;
    const record = selectedRecord(ctx);
    const spec = record?.specification;
    if (
      !record ||
      !spec ||
      record.id !== completed.record.id ||
      record.handoff ||
      record.approved !== undefined ||
      record.leadPlan.mode !== LeadMode.Planning ||
      (spec.exchange && !spec.exchange.answer)
    )
      return;
    const draft = record.leadPlan.draft;
    const changed =
      !isDeepStrictEqual(spec.draft, completed.record.specification?.draft) ||
      !isDeepStrictEqual(spec.exchange, completed.record.specification?.exchange) ||
      !isDeepStrictEqual(draft, completed.record.leadPlan.draft) ||
      !isDeepStrictEqual(spec.pendingReview, completed.record.specification?.pendingReview);
    const frozen = spec.status === SpecStatus.Frozen;
    const freezeReady =
      !frozen &&
      draft !== null &&
      draft.tasks.length > 0 &&
      prepareSpecificationFreeze(record, "discovery").kind === "ready";
    let readyDraft: ReturnType<typeof handoffDraft> | undefined;
    let blocker: string | undefined;
    if (frozen) {
      try {
        readyDraft = handoffDraft(record);
      } catch (error) {
        blocker = error instanceof Error ? error.message : String(error);
      }
    }
    if (freezeReady || readyDraft) {
      const key = `${record.id}:${spec.status}`;
      const signature = `${specificationToken(spec)}:${draft === null ? "" : planDigest(draft)}`;
      if (offered.get(key) === signature) return;
      offered.set(key, signature);
      try {
        if (freezeReady) {
          await socrates.reviewFreeze(ctx);
          return;
        }
        runningDiscoveryCommand = true;
        if (profile() === undefined) {
          const config = await loadConfig();
          const profiles = Object.keys(config.profiles);
          if (profiles.length === 0 || !chooseProfile) {
            ctx.ui.notify(
              "The plan is ready. Configure and select a Studio execution profile to review the handoff.",
              "info",
            );
            return;
          }
          const name = await ctx.ui.select("Choose the execution profile", profiles);
          if (name === undefined || !profiles.includes(name)) return;
          await chooseProfile(name, ctx);
          if (profile() === undefined) return;
        }
        const background = "Review background execution";
        const interactive = "Review interactive execution";
        const choice = await ctx.ui.select("The plan is ready for approval", [background, interactive, "Later"]);
        if (choice !== background && choice !== interactive) return;
        const latest = selectedRecord(ctx);
        if (latest?.approved !== undefined || latest?.handoff) return;
        if (
          !latest ||
          latest.id !== record.id ||
          latest.revision !== record.revision ||
          !isDeepStrictEqual(latest.specification, spec) ||
          !isDeepStrictEqual(latest.leadPlan.draft, draft)
        )
          throw new Error("The plan changed before review. Open /plan-approve to review the latest version.");
        await reviewExecution(choice === interactive ? "interactive" : "background", ctx, true);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
      } finally {
        runningDiscoveryCommand = false;
      }
      return;
    }
    if ((!changed && !spec.exchange?.answer) || completed.continuing) return;
    const gaps = frozen
      ? [blocker ?? "Prepare the frozen plan for handoff."]
      : [
          ...specificationGaps(spec, record.revision),
          ...(draft === null || draft.tasks.length === 0 ? ["Draft the proposed work breakdown."] : []),
        ];
    pi.sendMessage(
      {
        customType: continuationType,
        display: false,
        content: `${continueDiscovery} Resolve what you can from evidence now. If a consequential choice requires the operator, save it and open the question in this turn. Current gaps:\n${gaps.join("\n")}`,
      },
      { triggerTurn: true },
    );
  });
  pi.on("session_before_switch", () => (documentActionBusy() ? { cancel: true } : undefined));
  pi.on("session_before_fork", () => (documentActionBusy() ? { cancel: true } : undefined));
  return {
    pending: documentActionBusy,
    runtimeHandoff(ctx: ExtensionContext): Discovery["handoff"] {
      return selectedRecord(ctx)?.handoff;
    },
  };
}
