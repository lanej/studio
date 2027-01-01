import {
  describeRefinement,
  listChanges,
  nativeBaselineType,
  observeRefinement,
  readOpenSpec,
  refinementBaseline,
  reviewOpenSpec,
  toggleOpenSpecTask,
  type RefinementBaseline,
} from "../openspec/cli.ts";
import { assertCurrentFiles, draftDirectory, readDrafts, validateDrafts } from "./markdown.ts";
import { DocumentKind, DocumentOwnerKind } from "../planning/model.ts";
import { documentReadTool, requirePlanningDocumentHooks } from "../planning/document-hooks.ts";
import type { PaneKeybindings } from "../components/pane-keybindings.ts";
import type { OpenTasks } from "../tasks/panel.ts";
import { registerHistoricalPlanRenderer, renderPlanCall } from "../planning/renderer.ts";
import { planSummaryGuidance, planSummaryTitle } from "../planning/summary.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { isDeepStrictEqual } from "node:util";
import { selectorText } from "@lanej/pi-components";
import { z } from "zod";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { morrisCommand, registerSocratesControls } from "../lead/extensions/socrates.ts";
import { admittedDelegation } from "../lead/extensions/delegation.ts";
import { delegationTools } from "../model-tools/dialects/delegation.ts";
import {
  acceptedResearchReceipt,
  continueDiscovery,
  interrogationContinuation,
} from "./interrogation-continuation.ts";
import { specificationGaps, SpecStatus } from "../socrates/spec.ts";
import { specificationToken } from "../socrates/assessment.ts";
import { prepareSpecificationFreeze } from "../socrates/freeze.ts";
import {
  loadConfig,
  ModelCapability,
  ReasoningLevel,
  requireProfile,
  workerForTask,
} from "../config.ts";
import { frozenDiscoveryTurn, socratesGuidance } from "../socrates/guidance.ts";
import { LeadMode, draftSchema, planDigest, reviseDelivery } from "../planning/plan.ts";
import { planTaskParameters, planUpdateParameters, updatePlan } from "../planning/update-plan.ts";
import { isEntry, PiEntryType } from "../integrations/pi-contract.ts";
import { producerOnPath } from "../integrations/producer.ts";
import { inspectProducerTask } from "../integrations/producer-api.ts";
import { isUnattended } from "../sessions/attendance.ts";
import { reviewHandoff } from "./handoff-review.ts";
import { markdownPanel } from "../components/panels.ts";
import { reviewPlan } from "../planning/approval.ts";
import { saveDiscoveryPlan, handoffDraft, handoffBlocker, updateLocalProgress } from "./plan.ts";
import { Discoveries } from "./store.ts";
import { HandoffPhase, LocalTaskStatus, type Discovery } from "./model.ts";
import { stateDirectory } from "../config/state.ts";
import { planSaveReceipt } from "../planning/document-context.ts";
import { registerSupervision } from "./supervision.ts";
import { researchWorkspace } from "./research-workspace.ts";

const selectionType = "studio:discovery";
const continuationType = "studio:socrates-continue";
const progressGuidance =
  "When implementing this local plan, call update_plan_progress as work happens. Mark a task in_progress when starting, blocked when stuck, and done only after checking its acceptance criteria. Report the next start with the previous completion. Reopen work with pending when needed. Planning alone leaves tasks pending.";
const markerSchema = z.object({
  id: z.uuid().nullable(),
  project: z.string(),
  session: z.string().optional(),
});

interface DiscoveryTurn {
  record: Discovery;
  session: string;
  trigger: string | undefined;
  completed: boolean;
  researchEvidence: boolean;
}

function quotedBeadText(text: string): string {
  return selectorText(text)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function discoveryStatus(record: Discovery): string {
  if (record.openSpec) {
    return record.openSpec.change ?? "native inquiry";
  }

  const spec = record.specification;
  if (!spec) {
    return "not started";
  }

  if (spec.status === SpecStatus.Frozen || !spec.exchange) {
    return spec.status;
  }

  return !spec.exchange.answer ? "question open" : "answer saved";
}

function authoringGuidance(record: Discovery, markdown: boolean): string {
  if (!markdown) {
    return "Develop the specification and its proposed beads together. Use draft_plan for the initial draft and update_plan for localized changes to existing tasks. Actual beads and worker dispatch require the operator's final handoff approval.";
  }

  // Pi drops this hook's entire prompt if preparing the private directory throws.
  try {
    return `Use ordinary file tools to write and edit spec.md and plan.md in this private discovery directory: ${draftDirectory(record)}. Read existing files before editing. Save with validate_morris_documents. Never modify the project for planning.`;
  } catch (error) {
    return `Morris draft storage is unavailable. Report this blocker without writing elsewhere. Check STUDIO_STATE_DIR outside the project. ${error instanceof Error ? error.message : String(error)}`;
  }
}

export function registerDiscovery(
  pi: ExtensionAPI,
  onSelectionChange?: () => void,
  openTasks?: OpenTasks,
  keybindings?: PaneKeybindings,
) {
  let pending = false;
  let socratesReviews = 0;
  let runningDiscoveryCommand = false;
  const discoveryBusy = () => pending || socratesReviews > 0 || runningDiscoveryCommand;
  const documentActionBusy = () => discoveryBusy() || documents.pending();
  let selected: string | undefined;
  let run: DiscoveryTurn | undefined;
  let nativeTurn:
    | {
        binding: NonNullable<Discovery["openSpec"]>;
        session: string;
        baseline: RefinementBaseline;
        completed: boolean;
      }
    | undefined;
  let nativeContext: { project: string; baseline: RefinementBaseline } | undefined;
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
      .findLast(
        (entry) => isEntry(entry, PiEntryType.Custom) && entry.customType === selectionType,
      );
    if (!marker || !isEntry(marker, PiEntryType.Custom)) {
      return undefined;
    }

    const parsed = markerSchema.safeParse(marker.data);

    return parsed.success &&
      parsed.data.project === project &&
      (parsed.data.session === ctx.sessionManager.getSessionId() ||
        (parsed.data.session === undefined &&
          ctx.sessionManager.getHeader()?.parentSession === undefined))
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
    supervision.watch(ctx);
  };
  const create = (ctx: ExtensionContext, title: string): void => {
    bind(
      storage((db) => db.create(ctx.cwd, ctx.sessionManager.getSessionId(), title)),
      ctx,
    );
  };
  const get = (): Discovery => {
    const id = selected;
    if (id === undefined) {
      throw new Error("Start with /morris or /plan-draft, or select with /discoveries");
    }

    return storage((db) => db.get(id));
  };
  const requireBinding = (ctx: ExtensionContext): Promise<Discovery> => {
    selected = locate(ctx);
    const record = get();
    if (record.project !== realpathSync(ctx.cwd)) {
      throw new Error("Select a discovery for this project");
    }

    return Promise.resolve(record);
  };
  const documents = requirePlanningDocumentHooks(pi);
  documents.bind({
    current(ctx) {
      const id = locate(ctx);
      if (id === undefined) {
        return undefined;
      }

      const project = realpathSync(ctx.cwd);
      const record = storage((db) => db.find(id));
      if (!record || record.openSpec || record.project !== project) {
        return undefined;
      }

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
          if (current.id !== id || current.project !== project) {
            throw new Error("The selected discovery changed");
          }
        },
      };
    },
    changed(ctx) {
      socrates.refresh(ctx);
    },
  });
  const selectedRecord = (ctx: ExtensionContext): Discovery | undefined => {
    const id = locate(ctx);
    if (id === undefined) {
      return undefined;
    }

    const record = storage((db) => db.find(id));
    return record?.project === realpathSync(ctx.cwd) ? record : undefined;
  };
  const supervision = registerSupervision(
    pi,
    selectedRecord,
    (id, update) => {
      storage((db) => db.change(id, update));
    },
    documentActionBusy,
    keybindings?.supervision,
  );
  pi.registerTool({
    name: "morris_research_workspace",
    label: "Prepare research scratch",
    description:
      "Create a private, disposable scratch directory for this selected Morris discovery. Use it for exploratory Bun scripts, minimal reproductions, synthetic fixtures, benchmarks, and raw results; not for product changes or commits.",
    parameters: Type.Object({}),
    async execute(_call, _params, _signal, _update, ctx) {
      const record = await requireBinding(ctx);
      if (record.handoff || record.approved !== undefined) {
        throw new Error(
          "This discovery has already been handed off; open a new research discovery",
        );
      }

      const workspace = researchWorkspace(record.id, stateDirectory(), record.project);

      return {
        content: [
          {
            type: "text",
            text: `Private research workspace: ${workspace}\nCreate and run temporary experiments there with the host's permitted tools. Do not commit or stage the probes. Keep inputs read-only, avoid production side effects, and retain only consequential findings and limits in the accepted specification.`,
          },
        ],
        details: { workspace },
      };
    },
  });
  pi.on("session_start", (event, ctx) => {
    selected = undefined;
    run = undefined;
    nativeTurn = undefined;
    nativeContext = undefined;
    offered.clear();
    if (event.reason === "fork") {
      pi.appendEntry(selectionType, {
        id: null,
        project: realpathSync(ctx.cwd),
        session: ctx.sessionManager.getSessionId(),
      });
    }
  });
  pi.on("before_agent_start", async (event, ctx) => {
    const record = selectedRecord(ctx);
    selected = record?.id;
    nativeTurn = undefined;
    nativeContext = undefined;
    if (supervision.active()) {
      run = undefined;
      return undefined;
    }

    if (record?.openSpec) {
      run = undefined;
      const native = record.openSpec;
      const change = native.change;
      const hasChange = change !== undefined && change !== "";
      let authority =
        "Inquiry and planning only. Do not implement, dispatch, merge or archive; wait for explicit /plan-approve.";
      const session = ctx.sessionManager.getSessionId();
      let refinement: string | undefined;
      if (hasChange) {
        try {
          const observation = await observeRefinement(native);
          const current = selectedRecord(ctx);
          if (
            ctx.sessionManager.getSessionId() !== session ||
            current?.id !== record.id ||
            !isDeepStrictEqual(current.openSpec, native)
          ) {
            throw new Error("The selected OpenSpec change moved");
          }

          const entry = ctx.sessionManager
            .getBranch()
            .findLast(
              (item) =>
                isEntry(item, PiEntryType.Compaction) ||
                (isEntry(item, PiEntryType.Custom) && item.customType === nativeBaselineType),
            );
          const parsed =
            entry !== undefined && isEntry(entry, PiEntryType.Custom)
              ? refinementBaseline.safeParse(entry.data)
              : undefined;
          const prior =
            parsed?.success === true && parsed.data.discovery === record.id
              ? parsed.data
              : undefined;
          const baseline = { discovery: record.id, artifacts: observation.artifacts };
          if (native.approval === undefined) {
            nativeContext = { project: native.project, baseline };
          }

          refinement = describeRefinement(observation, prior);
          if (!isDeepStrictEqual(prior?.artifacts, observation.artifacts)) {
            nativeTurn = {
              binding: native,
              session,
              baseline,
              completed: false,
            };
          }
        } catch {
          refinement =
            "OpenSpec artifact index unavailable. Resolve the selected change with native OpenSpec status or instructions before relying on earlier reads.";
        }
      }

      if (native.approval?.session === session && hasChange) {
        try {
          const review = await reviewOpenSpec(native);
          const current = selectedRecord(ctx);
          if (
            ctx.sessionManager.getSessionId() === session &&
            current?.id === record.id &&
            current.revision === record.revision &&
            isDeepStrictEqual(current.openSpec, native) &&
            review.digest === native.approval.digest
          ) {
            authority =
              "The operator approved this exact native change for local implementation. Read the native apply instructions and check off tasks only after verification. Do not dispatch, merge or archive without separate authority.";
          } else {
            authority =
              "The reviewed artifacts changed; stop implementation and request a new /plan-approve.";
          }
        } catch (error) {
          authority =
            "Approval cannot be reconciled; stop implementation. " +
            (error instanceof Error ? error.message : String(error));
        }
      }

      return {
        systemPrompt: [
          event.systemPrompt,
          "Native Morris discovery: " + record.title,
          "Understand the problem and evidence, agree on an observable outcome, then examine alternatives including no change. Record consequential choices, rationale, and open questions in the selected native artifacts.",
          hasChange
            ? `Selected OpenSpec change: ${change}`
            : "No change selected. Investigate first. If publication is warranted and authorized, use native OpenSpec in this project and call select_openspec_change after creating the change. Do not create a change for no-build or defer.",
          ...(refinement === undefined
            ? []
            : [
                refinement,
                `For refinement, use native OpenSpec status or artifact-specific instructions for discovery when needed. Before editing, read the current affected sections and referenced constraints with the ordinary file tools. Make targeted edits. Run openspec validate ${change ?? ""} --type change --strict --no-interactive --json after edits. Check requirement-to-task and design consistency explicitly. Report discrepancies and ask before rewriting unrelated artifacts. A passing validation does not authorize execution.`,
              ]),
          "Use normal operator questions without Morris decision IDs. Continue after each answer. Do not use Morris draft, document, or progress tools. The native task file owns checkbox state.",
          authority,
        ].join("\n\n"),
      };
    }

    run =
      !record?.specification ||
      record.handoff ||
      record.approved !== undefined ||
      documents.pending()
        ? undefined
        : {
            record,
            session: ctx.sessionManager.getSessionId(),
            trigger: event.messageType === "custom" ? event.message.customType : undefined,
            completed: false,
            researchEvidence: false,
          };
    const directCoding =
      "You are the coding agent in the current checkout. Carry out requested code changes directly, using your editing, shell, and verification tools. For a requested plan, plan locally. Morris is an optional workflow started by the operator.";
    if (!record) {
      return { systemPrompt: `${event.systemPrompt}\n\n${directCoding}` };
    }

    if (record.handoff || record.approved !== undefined) {
      return {
        systemPrompt: [
          event.systemPrompt,
          directCoding,
          "The selected work is owned by the runtime. Use recover_morris_work to inspect its beads and resolve issues using settled decisions and evidence from this conversation. Correct a queued bead or resume a fenced attempt when the existing authorization covers the correction. Ask the operator only for missing consequential decisions. Draft a linked specification revision when scope or delivery must change.",
        ].join("\n\n"),
      };
    }

    const config = await loadConfig();
    const roles = config.profile;
    socrates.setWorkerProfile(roles);
    const capabilities = Object.values(ModelCapability)
      .filter(
        (tier) => tier === ModelCapability.Standard || roles?.workerModels[tier] !== undefined,
      )
      .map((capability) => {
        if (!roles) {
          return capability;
        }

        const worker = workerForTask(roles, {
          capability,
          reasoning: ReasoningLevel.Off,
        });
        const model = ctx.modelRegistry.find(worker.provider, worker.model);
        const levels = !model
          ? []
          : getSupportedThinkingLevels(model).filter(
              (level) => z.enum(ReasoningLevel).safeParse(level).success,
            );
        return levels.length === 0 ? capability : `${capability} (${levels.join(", ")})`;
      });
    const assignmentGuidance = `Choose a worker capability and reasoning for each proposed bead. Available choices with known reasoning levels: ${capabilities.join("; ")}. Use fast for routine bounded work, standard for typical implementation, and advanced for complex or high-consequence work. Choose reasoning based on the task's uncertainty and verification needs.`;
    if (!record.specification) {
      return {
        systemPrompt: [
          event.systemPrompt,
          directCoding,
          assignmentGuidance,
          ...(record.leadPlan.draft === null
            ? []
            : [
                `Local proposal · ${record.title}`,
                "Use update_plan for localized changes to this draft.",
                progressGuidance,
              ]),
        ].join("\n\n"),
      };
    }

    const markdown =
      record.specification.markdown !== undefined ||
      (record.specification.draft === null && record.leadPlan.draft === null);

    return {
      systemPrompt: [
        event.systemPrompt,
        `Selected discovery · ${record.title}`,
        await socratesGuidance(markdown, delegationTools(ctx.model?.id).research),
        assignmentGuidance,
        ...(record.revises === undefined
          ? []
          : [
              `This revision follows Beads root ${record.revises.root}. Plan only work still needed after reconciling the existing beads.`,
            ]),
        authoringGuidance(record, markdown),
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
          name === morrisCommand
            ? {
                ...command,
                description: `/${morrisCommand} [TITLE] — start an OpenSpec discovery or resume the selected discovery`,
                async handler(argument, ctx) {
                  if (documentActionBusy()) {
                    throw new Error("Wait for the discovery command");
                  }

                  runningDiscoveryCommand = true;
                  try {
                    const input = argument.trim();
                    const mode = /^--(markdown|openspec)(?:\s+([\s\S]+))?$/u.exec(input);
                    const current = selectedRecord(ctx);
                    if (mode?.[1] === "markdown") {
                      await command.handler(mode[2] ?? "Discovery", ctx);
                    } else if (mode?.[1] === "openspec") {
                      startNativeMorris(mode[2] ?? "", ctx);
                    } else if (
                      input === "" &&
                      current !== undefined &&
                      current.openSpec === undefined
                    ) {
                      await command.handler(argument, ctx);
                    } else {
                      startNativeMorris(input, ctx);
                    }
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
      socratesReviews += active ? 1 : -1;
    },
    {
      discovery: true,
      frozenHandoffBlocker: handoffBlocker,
      openTasks,
      keybindings,
      subject: "the selected discovery",
      documents,
      identity: (record) => record.id,
      label: (record) => record.title,
      snapshot: selectedRecord,
      select: (argument, ctx) => {
        const title = argument.trim();
        selected = locate(ctx);
        if (title !== "" || selected === undefined) {
          create(ctx, title === "" ? "Discovery" : title);
        } else {
          const record = get();
          if (!record.specification && (record.handoff || record.approved !== undefined)) {
            throw new Error(
              "This plan has already been handed off. Start a new discovery with /morris TITLE.",
            );
          }
        }

        return Promise.resolve();
      },
      check: (record, revision) => {
        const current = get();
        if (current.id !== record.id || current.revision !== revision) {
          throw new Error("The selected discovery changed");
        }

        return Promise.resolve();
      },
    },
  );
  const bindNativeChange = async (change: string, ctx: ExtensionContext): Promise<void> => {
    const project = realpathSync(ctx.cwd);
    const current = selectedRecord(ctx);
    const binding = { project, change };
    await readOpenSpec(binding);
    if (project !== realpathSync(ctx.cwd) || selectedRecord(ctx)?.id !== current?.id) {
      throw new Error("The selected discovery changed");
    }

    if (
      current?.openSpec &&
      (current.openSpec.change === undefined || current.openSpec.change === "")
    ) {
      const record = storage((db) =>
        db.change(current.id, (row) => {
          if (
            !row.openSpec ||
            (row.openSpec.change !== undefined && row.openSpec.change !== "") ||
            row.openSpec.approval
          ) {
            throw new Error("Native inquiry changed");
          }

          row.openSpec = binding;
        }),
      );
      bind(record, ctx);
    } else if (current?.openSpec?.change !== change) {
      const existing = storage((db) => db.list(project)).find(
        (row) => row.openSpec?.change === change,
      );
      bind(
        existing ??
          storage((db) => db.create(project, ctx.sessionManager.getSessionId(), change, binding)),
        ctx,
      );
    }

    socrates.open(ctx);
  };
  pi.registerCommand("openspec", {
    description: "Select a repository-local native OpenSpec change",
    async handler(argument, ctx) {
      if (documentActionBusy() || !ctx.isIdle()) {
        throw new Error("Wait for the lead turn to settle");
      }

      runningDiscoveryCommand = true;
      try {
        const project = realpathSync(ctx.cwd);
        const changes = await listChanges({ project });
        if (changes.length === 0) {
          ctx.ui.notify("No active native OpenSpec changes. Start with /morris.", "info");
          return;
        }

        const requested = argument.trim();
        const change =
          requested === "" ? await ctx.ui.select("Select an OpenSpec change", changes) : requested;
        if (change === undefined) {
          return;
        }

        if (!changes.includes(change)) {
          throw new Error("Select an existing native change");
        }

        await bindNativeChange(change, ctx);
      } finally {
        runningDiscoveryCommand = false;
      }
    },
  });

  function startNativeMorris(title: string, ctx: ExtensionContext): void {
    if (!ctx.isIdle()) {
      throw new Error("Wait for the lead turn to settle");
    }

    if (title !== "" || selectedRecord(ctx)?.openSpec === undefined) {
      const project = realpathSync(ctx.cwd);
      bind(
        storage((db) =>
          db.create(
            project,
            ctx.sessionManager.getSessionId(),
            title === "" ? "Morris discovery" : title,
            { project },
          ),
        ),
        ctx,
      );
    }

    socrates.open(ctx);
    pi.sendUserMessage(
      "Begin or resume Morris discovery. Investigate the problem, resolve consequential uncertainties, and wait for approval before implementation.",
    );
  }

  pi.registerTool({
    name: "select_openspec_change",
    label: "Select native OpenSpec change",
    description:
      "Bind the native OpenSpec change that was authored for this inquiry. This is not execution approval.",
    parameters: Type.Object({ change: Type.String() }),
    async execute(_call, params, signal, _update, ctx) {
      signal?.throwIfAborted();
      const record = await requireBinding(ctx);
      if (
        !record.openSpec ||
        (record.openSpec.change !== undefined && record.openSpec.change !== "") ||
        documentActionBusy()
      ) {
        throw new Error("Select an unbound native Morris discovery");
      }

      await bindNativeChange(params.change, ctx);

      return {
        content: [
          {
            type: "text",
            text: "Native change selected. Inspect /plan; execution requires operator approval.",
          },
        ],
        details: {},
      };
    },
  });

  async function validateFiles(
    record: Discovery,
    ctx: ExtensionContext,
    agent?: { expectedRevision?: string | undefined; planRevision?: string | undefined },
  ) {
    const reasoning = (await loadConfig()).profile?.worker.reasoning ?? ReasoningLevel.High;
    if (locate(ctx) !== record.id) {
      throw new Error("The selected discovery changed");
    }

    const source = readDrafts(record);
    storage((db) =>
      db.change(record.id, (row) => {
        if (!isDeepStrictEqual(record, row)) {
          throw new Error("The selected discovery changed. Read the files again.");
        }

        if (agent) {
          socrates.checkReview?.(row, ctx);
          documents.assertAgent(DocumentKind.Specification, row, ctx, agent.expectedRevision);
          if (source.plan !== undefined) {
            documents.assertAgent(DocumentKind.Plan, row, ctx, agent.planRevision);
          }
        }

        validateDrafts(row, source, reasoning);
      }),
    );
    documents.committed(DocumentKind.Specification, ctx);
    if (source.plan !== undefined) {
      documents.committed(DocumentKind.Plan, ctx);
    }

    socrates.refresh(ctx);

    return (
      "Validated " +
      (source.plan === undefined ? "spec.md" : "spec.md and plan.md") +
      ". Review coverage against the current revision before freeze. No execution approved."
    );
  }

  pi.registerTool({
    name: "validate_morris_documents",
    label: "Validate Morris Markdown",
    description: `Validate spec.md and optional plan.md in the selected private Morris directory. For existing documents pass their current revisions (expectedRevision for spec.md and planRevision for plan.md). Use ${documentReadTool} to refresh when needed.`,
    parameters: Type.Object({
      expectedRevision: Type.Optional(Type.String()),
      planRevision: Type.Optional(Type.String()),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _update, ctx) {
      const record = await requireBinding(ctx);

      return {
        content: [{ type: "text", text: await validateFiles(record, ctx, params) }],
        details: {},
      };
    },
  });
  pi.registerCommand("morris-validate", {
    description:
      "Validate the selected discovery’s spec.md and plan.md, or show the draft directory",
    async handler(_arg, ctx) {
      if (documentActionBusy() || !ctx.isIdle()) {
        throw new Error("Wait for the lead turn to settle");
      }

      const record = await requireBinding(ctx);
      ctx.ui.notify(draftDirectory(record), "info");
      ctx.ui.notify(await validateFiles(record, ctx), "info");
    },
  });
  pi.registerCommand("discoveries", {
    description: "Select a saved project discovery by title for /morris",
    async handler(_arg, ctx) {
      if (documentActionBusy() || !ctx.isIdle()) {
        throw new Error("Wait for the lead turn to settle");
      }

      const project = realpathSync(ctx.cwd);
      const records = storage((db) => db.list(project));
      if (records.length === 0) {
        ctx.ui.notify("No saved discoveries for this project.", "info");
        return;
      }

      if (!ctx.hasUI) {
        throw new Error("Open the Pi TUI to select a discovery");
      }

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
        if (choice === undefined) {
          return;
        }

        const record = records[choices.indexOf(choice)];
        if (
          !record ||
          project !== realpathSync(ctx.cwd) ||
          session !== ctx.sessionManager.getSessionId() ||
          leaf !== ctx.sessionManager.getLeafId() ||
          !ctx.isIdle() ||
          documents.pending()
        ) {
          throw new Error("Open /discoveries again for this conversation");
        }

        if (record.id !== current) {
          bind(record, ctx);
          socrates.refresh(ctx);
        }
      } finally {
        runningDiscoveryCommand = false;
      }
    },
  });
  pi.registerCommand("morris-end", {
    description: "Save the discovery and return to direct coding",
    handler(_argument, ctx) {
      if (documentActionBusy() || !ctx.isIdle()) {
        throw new Error("Wait for the lead turn to settle");
      }

      if (locate(ctx) !== undefined) {
        pi.appendEntry(selectionType, {
          id: null,
          project: realpathSync(ctx.cwd),
        });
        selected = undefined;
        onSelectionChange?.();
        socrates.refresh(ctx);
        supervision.watch(ctx);
      }

      ctx.ui.notify("Direct coding. Resume a saved discovery with /discoveries.", "info");
      return Promise.resolve();
    },
  });
  pi.registerCommand("spec-reopen", {
    description: "Revise the specification, preserving approved work and its Beads history",
    async handler(_arg, ctx) {
      const record = await requireBinding(ctx);
      if (documents.pending() || !ctx.isIdle()) {
        throw new Error("Wait for the lead turn to settle");
      }

      if (record.handoff || record.approved !== undefined || record.graph) {
        const followup = storage((db) =>
          db.reviseHandoff(record, ctx.sessionManager.getSessionId()),
        );
        bind(followup, ctx);
      } else {
        storage((db) =>
          db.change(record.id, (row) => {
            if (row.specification?.status !== SpecStatus.Frozen) {
              throw new Error("No frozen specification to reopen");
            }

            if (row.approved !== undefined || row.handoff || row.graph) {
              throw new Error("The discovery was handed off. Open its revision again.");
            }

            row.history.push(row.specification);
            row.revision = randomUUID();
            row.specification = {
              ...row.specification,
              version: row.specification.version + 1,
              status: SpecStatus.Interrogating,
              acceptedRevision: row.revision,
              approvalAt: undefined,
            };
            row.planSpecificationRevision = undefined;
          }),
        );
      }

      onSelectionChange?.();
      socrates.refresh(ctx);
      pi.sendUserMessage(
        record.handoff
          ? "Revise the approved specification using the current evidence. Prepare only new work that the existing beads cannot cover. Keep the existing handoff available for queued-bead repair."
          : "Revise the specification and retain the useful parts of the existing work breakdown. Reconcile its affected tasks against the revised decisions.",
      );
    },
  });
  const correctionParameters = {
    bead: Type.String(),
    acceptance: Type.String({ minLength: 1, maxLength: 8000 }),
    reason: Type.String({ minLength: 1, maxLength: 2000 }),
  };
  const recoveryInput = Type.Union([
    Type.Object({ action: Type.Literal("inspect"), bead: Type.Optional(Type.String()) }),
    Type.Object({ action: Type.Literal("correct"), ...correctionParameters }),
    Type.Object({ action: Type.Literal("replace"), ...correctionParameters }),
    Type.Object({
      action: Type.Literal("resume"),
      bead: Type.String(),
      reason: Type.String({ minLength: 1, maxLength: 2000 }),
      answer: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
    }),
    Type.Object({ action: Type.Literal("revise") }),
  ]);
  pi.registerTool({
    name: "recover_morris_work",
    label: "Recover Morris work",
    description:
      "Recover the selected approved handoff using its current evidence. Inspect first. Correct attaches supporting evidence to a queued bead. Replace requests one review when acceptance criteria must change. Resume the same bead with a grounded answer or justified retry. Start a linked draft revision when the specification needs to change.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("inspect"),
        Type.Literal("correct"),
        Type.Literal("replace"),
        Type.Literal("resume"),
        Type.Literal("revise"),
      ]),
      bead: Type.Optional(correctionParameters.bead),
      acceptance: Type.Optional(correctionParameters.acceptance),
      reason: Type.Optional(correctionParameters.reason),
      answer: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
    }),
    async execute(_call, input, signal, _update, ctx) {
      if (!Check(recoveryInput, input)) {
        throw new Error(
          "Correct and replace need a bead, acceptance criteria, and a reason. Resume needs a bead and a reason.",
        );
      }

      if (documentActionBusy()) {
        throw new Error("Wait for the current discovery action");
      }

      const record = await requireBinding(ctx);
      const { handoff, graph } = record;
      if (handoff?.phase !== HandoffPhase.Complete || !graph || record.approved === undefined) {
        throw new Error("Select a completed handoff before recovering work");
      }

      signal?.throwIfAborted();
      const report = (text: string) => ({
        content: [{ type: "text" as const, text }],
        details: undefined,
      });
      if (input.action === "revise") {
        const followup = storage((db) =>
          db.reviseHandoff(record, ctx.sessionManager.getSessionId()),
        );
        bind(followup, ctx);
        run = {
          record: followup,
          session: ctx.sessionManager.getSessionId(),
          trigger: undefined,
          completed: false,
          researchEvidence: false,
        };
        socrates.refresh(ctx);

        return report(
          "A linked specification revision is selected. Save the corrections and plan only the work still needed.",
        );
      }

      if (input.action === "correct" || input.action === "replace") {
        const { correctQueuedBead } = await import("../execution/amendment.ts");
        let reviewedRevision: string | undefined;
        if (input.action === "replace") {
          if (!ctx.hasUI) {
            throw new Error("Open the lead TUI to review a replacement criterion");
          }

          const { bead, blocked } = await inspectProducerTask(handoff.target.source, input.bead, {
            signal,
          });
          if (blocked !== undefined) {
            throw new Error(blocked);
          }

          if (
            !Object.values(graph).includes(bead.id) ||
            bead.id === graph["root"] ||
            bead.metadata["studio.graph"] !== handoff.revision ||
            bead.metadata["studio.approval"] !== record.approved
          ) {
            throw new Error("Choose an implementation bead from this approved handoff");
          }

          signal?.throwIfAborted();
          if (
            !(await reviewPlan(
              ctx,
              `Replace acceptance criteria for ${bead.id}`,
              () =>
                markdownPanel(
                  `## Evidence\n\n${quotedBeadText(input.reason)}`,
                  `## Current criteria\n\n${quotedBeadText(bead.acceptance_criteria)}`,
                  `## Proposed criteria\n\n${quotedBeadText(input.acceptance)}`,
                ),
              "apply change",
            ))
          ) {
            return report("Replacement dismissed.");
          }

          if (locate(ctx) !== record.id) {
            throw new Error("The selected handoff changed");
          }

          reviewedRevision = bead.revision;
        }

        signal?.throwIfAborted();
        const updated = await correctQueuedBead(
          record,
          input.bead,
          input.acceptance,
          input.reason,
          reviewedRevision,
        );

        return report(
          `${input.action === "correct" ? "Lead context" : "Acceptance criteria"} for ${updated.id} recorded at revision ${updated.revision}. Scheduling follows the existing dependencies.`,
        );
      }

      const { ExecutionPhase, ExecutionStore, pendingDecision } = await import(
        "../execution/store.ts"
      );
      const beads = new Set(
        Object.entries(graph).flatMap(([key, bead]) => (key === "root" ? [] : [bead])),
      );
      const attempts = (() => {
        const directory = stateDirectory();
        if (!existsSync(join(directory, "runtime.sqlite"))) {
          return [];
        }

        const store = new ExecutionStore(directory, true);
        try {
          return store
            .attempts()
            .filter(
              ({ project, bead, phase }) =>
                project === handoff.target.id &&
                bead !== undefined &&
                beads.has(bead.id) &&
                bead.metadata["studio.graph"] === handoff.revision &&
                bead.metadata["studio.approval"] === record.approved &&
                phase !== ExecutionPhase.Complete,
            );
        } finally {
          store.close();
        }
      })();
      if (input.action === "inspect") {
        if (input.bead !== undefined) {
          const root = input.bead === graph["root"];
          if (!root && !beads.has(input.bead)) {
            throw new Error("Choose a bead from this approved handoff");
          }

          const { bead, blocked } = await inspectProducerTask(handoff.target.source, input.bead, {
            signal,
          });
          if (
            bead.metadata["studio.graph"] !== handoff.revision ||
            bead.metadata["studio.approval"] !== record.approved
          ) {
            throw new Error("The bead has a different handoff or authority");
          }

          const { leadClarifications } = await import("../execution/amendment.ts");

          return report(
            JSON.stringify({
              id: bead.id,
              title: bead.title,
              description: bead.description,
              status: bead.status,
              acceptance: bead.acceptance_criteria,
              specification: root ? bead.metadata["studio.specification"] : undefined,
              leadContext: leadClarifications(bead),
              blocked,
              attempts: attempts
                .filter((row) => row.bead?.id === bead.id)
                .map((row) => ({
                  phase: row.phase,
                  message: row.message,
                  question: pendingDecision(row)?.question,
                })),
            }),
          );
        }

        return report(
          JSON.stringify({
            root: graph["root"],
            beads: record.leadPlan.draft?.tasks.map(({ key, title }) => ({
              id: graph[key],
              title,
            })),
            attempts: attempts.map((attempt) => ({
              bead: attempt.bead?.id,
              phase: attempt.phase,
              message: attempt.message,
              question: pendingDecision(attempt)?.question,
            })),
          }),
        );
      }

      const candidates = attempts.filter((row) => row.bead?.id === input.bead);
      const [attempt] = candidates;
      if (candidates.length !== 1 || attempt === undefined) {
        throw new Error(
          "This bead does not identify one unfinished attempt in the selected handoff",
        );
      }

      const decision = pendingDecision(attempt);
      if (decision !== undefined) {
        if (input.answer === undefined) {
          throw new Error("Supply the grounded answer to the pending worker question");
        }

        const { producerExecutionClient } = await import("../integrations/producer-api.ts");
        signal?.throwIfAborted();
        await producerExecutionClient().answerDecision({
          attemptId: attempt.id,
          decisionId: decision.id,
          answer: input.answer,
          leadEvidence: input.reason,
        });
      } else {
        if (input.answer !== undefined) {
          throw new Error("This bead has no pending question");
        }

        if (attempt.phase !== ExecutionPhase.Parked && attempt.phase !== ExecutionPhase.Uncertain) {
          throw new Error("Only a parked or uncertain attempt can be retried here");
        }

        const { producerExecutionClient } = await import("../integrations/producer-api.ts");
        signal?.throwIfAborted();
        await producerExecutionClient().retryAttempt({
          attemptId: attempt.id,
          leadReason: z.string().trim().min(1).max(2000).parse(input.reason),
        });
      }

      return report(
        `Queued the same attempt for ${input.bead}. Normal verification and review still apply.`,
      );
    },
  });
  pi.registerCommand("plan-draft", {
    description: "Draft or revise a private work breakdown in this conversation",
    async handler(argument, ctx) {
      if (documents.pending() || !ctx.isIdle()) {
        throw new Error("Wait for the lead turn to settle");
      }

      if (locate(ctx) === undefined) {
        const title = argument.trim();
        create(ctx, title === "" ? "Work breakdown" : title);
      }

      const record = await requireBinding(ctx);
      if (record.openSpec) {
        throw new Error("Use native OpenSpec tasks for this session");
      }

      if (record.handoff || record.approved !== undefined) {
        throw new Error(
          "This breakdown has been handed off. Use /morris-end to start a separate plan.",
        );
      }

      pi.sendUserMessage(
        `Draft or revise the local work breakdown: proposed tasks, dependencies, acceptance criteria, and checks. ${argument}`,
      );
    },
  });
  registerHistoricalPlanRenderer(pi, socrates.workerProfile);
  pi.registerTool({
    name: "draft_plan",
    renderCall: (args, theme, context) =>
      renderPlanCall(args, theme, context, socrates.workerProfile),
    label: "Draft work breakdown",
    description:
      "Create a structured work breakdown or intentionally replace it. Supply scope, requirements, dependencies, acceptance, verification, and worker assignment. For localized changes use update_plan. Use draft_specification to reassess affected properties.",
    executionMode: "sequential",
    parameters: Type.Object({
      expectedRevision: Type.Optional(
        Type.String({
          description:
            "Required when replacing an existing plan. Use the exact revision from the document snapshot used to prepare this candidate.",
        }),
      ),
      summary: Type.String({ description: planSummaryGuidance }),
      tasks: Type.Array(planTaskParameters),
    }),
    async execute(_call, params, _signal, _update, ctx) {
      if (discoveryBusy()) {
        throw new Error("Wait for the discovery command");
      }

      const { expectedRevision, ...candidate } = params;
      const draft = draftSchema.parse(candidate);
      if (draft.tasks.some((task) => task.assignment === undefined)) {
        throw new Error("Specify worker capability and reasoning for every task");
      }

      if (locate(ctx) === undefined) {
        create(ctx, planSummaryTitle(draft.summary));
        documents.capture(ctx);
      }

      const record = await requireBinding(ctx);
      const committed = storage((db) =>
        db.change(record.id, (row) => {
          if (row.openSpec) {
            throw new Error("Edit the selected OpenSpec artifacts with the ordinary file tools");
          }

          if (
            row.approved !== undefined ||
            row.handoff ||
            row.leadPlan.mode !== LeadMode.Planning
          ) {
            throw new Error("This breakdown is already approved; create a new discovery");
          }

          if (row.specification) {
            socrates.checkReview?.(row, ctx);
          }

          documents.assertAgent(DocumentKind.Plan, row, ctx, expectedRevision);
          if (row.specification?.markdown) {
            throw new Error("Edit plan.md and call validate_morris_documents");
          }

          saveDiscoveryPlan(row, draft);
        }),
      );
      const receipt = planSaveReceipt(documents.committed(DocumentKind.Plan, ctx, committed));
      const saved = committed.specification;

      return {
        content: [
          {
            type: "text",
            text:
              (saved && (saved.pendingReview || saved.coverageRevision === undefined)
                ? "Draft saved. Reassess the affected properties in Morris before the next question, freeze, or handoff."
                : saved?.status === SpecStatus.Frozen
                  ? "Draft saved. Studio can offer execution review when the frozen plan is ready."
                  : "Draft saved. /plan to inspect the proposed work.") + receipt,
          },
        ],
        details: {},
      };
    },
  });
  pi.registerTool({
    name: "update_plan",
    label: "Revise work breakdown",
    description:
      "Apply ordered task changes to a structured plan draft. Use the current plan revision and stable task keys. Each batch saves atomically.",
    executionMode: "sequential",
    parameters: planUpdateParameters,
    async execute(_call, params, signal, _update, ctx) {
      if (!Check(planUpdateParameters, params)) {
        throw new Error("Supply the expected revision and valid plan operations");
      }

      const record = await requireBinding(ctx);
      signal?.throwIfAborted();
      if (documentActionBusy() || locate(ctx) !== record.id) {
        throw new Error("The selected plan is changing.");
      }

      let touched: string[] = [];
      const saved = storage((db) =>
        db.change(record.id, (row) => {
          if (row.openSpec) {
            throw new Error("Edit the selected OpenSpec artifacts with the ordinary file tools");
          }

          if (row.specification?.markdown) {
            throw new Error("Edit plan.md and call validate_morris_documents");
          }

          if (
            row.approved !== undefined ||
            row.handoff ||
            row.leadPlan.mode !== LeadMode.Planning
          ) {
            throw new Error("This breakdown is already approved; create a new discovery");
          }

          if (row.leadPlan.draft === null) {
            throw new Error("Save an initial work breakdown first");
          }

          if (row.specification) {
            socrates.checkReview?.(row, ctx);
          }

          documents.assertAgent(DocumentKind.Plan, row, ctx, params.expectedRevision);
          const result = updatePlan(row.leadPlan.draft, params.operations);
          saveDiscoveryPlan(row, result.draft);
          touched = result.touched;
        }),
      );
      const snapshot = documents.committed(DocumentKind.Plan, ctx, saved);
      if (snapshot === undefined) {
        throw new Error("Plan saved, but its binding changed. Refresh the current plan.");
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ revision: snapshot.revision, taskKeys: touched }),
          },
        ],
        details: {},
      };
    },
  });
  pi.registerTool({
    name: "update_plan_progress",
    label: "Update local plan",
    description: `Report progress on existing standalone local tasks. Use the current plan snapshot revision and task keys. ${progressGuidance}`,
    parameters: Type.Object({
      expectedRevision: Type.String({
        description: "The exact revision from the current Studio plan snapshot.",
      }),
      updates: Type.Array(Type.Object({ key: Type.String(), status: Type.Enum(LocalTaskStatus) }), {
        minItems: 1,
        maxItems: 12,
      }),
    }),
    renderCall(_args, theme) {
      return new Text(theme.fg("toolTitle", theme.bold("Local plan progress")), 0, 0);
    },
    async execute(_call, params, signal, _update, ctx) {
      const record = await requireBinding(ctx);
      signal?.throwIfAborted();
      if (documentActionBusy() || locate(ctx) !== record.id) {
        throw new Error("The selected plan is changing.");
      }

      const saved = storage((db) =>
        db.change(record.id, (row) => {
          documents.assertAgent(DocumentKind.Plan, row, ctx, params.expectedRevision);
          for (const { key, status } of params.updates) {
            updateLocalProgress(row, key, status);
          }
        }),
      );
      socrates.refresh(ctx);
      const tasks = saved.leadPlan.draft?.tasks ?? [];
      const done = tasks.filter(
        (task) => saved.localProgress?.[task.key] === LocalTaskStatus.Done,
      ).length;
      const summary = [`${String(done)}/${String(tasks.length)} done`];
      for (const task of tasks) {
        const status = saved.localProgress?.[task.key];
        if (status === LocalTaskStatus.InProgress) {
          summary.push(`In progress · ${selectorText(task.title)}`);
        }

        if (status === LocalTaskStatus.Blocked) {
          summary.push(`Blocked · ${selectorText(task.title)}`);
        }
      }

      return {
        content: [
          {
            type: "text",
            text: `${summary.join("  ·  ")}\nPlan revision: ${params.expectedRevision}\nUpdated tasks: ${JSON.stringify(params.updates)}`,
          },
        ],
        details: { progress: saved.localProgress },
      };
    },
  });
  pi.registerCommand("plan", {
    description: "Inspect the selected work breakdown",
    async handler(_arg, ctx) {
      let displayed = await requireBinding(ctx);
      if (displayed.openSpec) {
        const binding = displayed.openSpec;
        await socrates.inspect(ctx, "implementation", (key, token) => {
          if (token === undefined || token === "" || pending || locate(ctx) !== displayed.id) {
            return;
          }

          pending = true;
          void toggleOpenSpecTask(binding, key, token)
            .catch((error: unknown) => {
              ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
            })
            .finally(() => {
              pending = false;
              socrates.refresh(ctx);
              socrates.refreshProgress();
            });
        });
        return;
      }

      await socrates.inspect(ctx, "implementation", (key) => {
        try {
          if (locate(ctx) !== displayed.id) {
            throw new Error("The selected plan changed.");
          }

          displayed = storage((db) =>
            db.change(displayed.id, (row) => {
              if (
                !isDeepStrictEqual(row.leadPlan, displayed.leadPlan) ||
                row.localProgress?.[key] !== displayed.localProgress?.[key]
              ) {
                throw new Error("This task changed. Reopen /plan to review it.");
              }

              const done = row.localProgress?.[key] === LocalTaskStatus.Done;
              updateLocalProgress(row, key, done ? LocalTaskStatus.Pending : LocalTaskStatus.Done);
            }),
          );
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
        }
        socrates.refresh(ctx);
      });
    },
  });
  pi.registerCommand("plan-delivery", {
    description: "Change a proposed task delivery: <task-key> <local|pull-request>",
    async handler(argument, ctx) {
      const record = await requireBinding(ctx);
      storage((db) =>
        db.change(record.id, (row) => {
          if (
            row.approved !== undefined ||
            row.leadPlan.mode !== LeadMode.Planning ||
            row.leadPlan.draft === null
          ) {
            throw new Error("No unapproved draft to revise");
          }

          if (row.specification?.markdown) {
            throw new Error("Revise the delivery decision in spec.md");
          }

          // Changing one delivery does not review the full plan against a newer specification.
          saveDiscoveryPlan(row, reviseDelivery(row.leadPlan.draft, argument), false);
        }),
      );
      socrates.refresh(ctx);
      ctx.ui.notify("Delivery proposal updated. Use /plan to review it.", "info");
    },
  });

  async function reviewExecution(
    argument: string,
    ctx: ExtensionContext,
    alreadyReviewing = false,
  ) {
    if (argument.trim() !== "") {
      throw new Error("Use /plan-approve without a mode; the runtime follows Zellij configuration");
    }

    if (documents.pending() || !ctx.isIdle()) {
      throw new Error("Wait for the lead turn to settle");
    }

    const record = await requireBinding(ctx);
    if (record.openSpec) {
      if (discoveryBusy()) {
        throw new Error("Wait for the discovery command");
      }

      const binding = record.openSpec;
      const change = binding.change;
      if (change === undefined || change === "") {
        throw new Error("Select a native OpenSpec change first");
      }

      const session = ctx.sessionManager.getSessionId();
      pending = true;
      try {
        const displayed = await reviewOpenSpec(binding);
        if (
          !(await reviewPlan(
            ctx,
            "Authorize local OpenSpec implementation",
            () =>
              markdownPanel(
                `Local execution · ${change}\n\nNo Producer dispatch, merge, or archive is authorized.`,
                displayed.text,
              ),
            "approve local execution",
            undefined,
            keybindings?.workspace,
          ))
        ) {
          return;
        }

        const checked = await reviewOpenSpec(binding);
        const current = selectedRecord(ctx);
        if (
          ctx.sessionManager.getSessionId() !== session ||
          current?.id !== record.id ||
          current.revision !== record.revision ||
          !isDeepStrictEqual(current.openSpec, binding) ||
          checked.digest !== displayed.digest
        ) {
          throw new Error("The displayed OpenSpec artifacts changed. Review them again.");
        }

        storage((db) =>
          db.change(record.id, (row) => {
            if (
              !row.openSpec ||
              row.revision !== record.revision ||
              !isDeepStrictEqual(row.openSpec, binding)
            ) {
              throw new Error("Native approval binding changed");
            }

            row.openSpec.approval = {
              digest: checked.digest,
              at: new Date().toISOString(),
              session,
            };
          }),
        );
        ctx.ui.notify("Local execution approved. Producer is not involved.", "info");
        pi.sendUserMessage(
          "Implement the explicitly approved native OpenSpec change locally. Follow the native apply instructions, verify tasks, and update only the native task checkboxes. Do not archive or merge.",
        );
      } finally {
        pending = false;
        socrates.refresh(ctx);
      }
      return;
    }

    if (record.handoff?.phase === HandoffPhase.Complete) {
      throw new Error(
        "This graph is already queued. Inspect /tasks or ask the lead to recover the existing work.",
      );
    }

    const includeSpecificationApproval =
      !record.handoff && record.specification?.status === SpecStatus.Interrogating;
    if (!record.handoff) {
      assertCurrentFiles(record);
    }

    const draft = handoffDraft(record, includeSpecificationApproval);
    const digest = planDigest(draft);
    if (!alreadyReviewing && discoveryBusy()) {
      throw new Error("Wait for the discovery command");
    }

    pending = true;
    try {
      const {
        handoffTarget,
        handoffWorkers,
        approveHandoff,
        handoffPlacement,
        HandoffPlacementChanged,
        previewProjectGuidance,
      } = await import("../execution/handoff.ts");
      for (;;) {
        const config = await loadConfig();
        const target = handoffTarget(config, record);
        const guidance = await previewProjectGuidance(target, record.revision, draft);
        const workers = handoffWorkers(config, draft);
        const { lead, worker, reviewer } = requireProfile(config);
        const placement = handoffPlacement(config, record);
        if (
          !(await reviewHandoff(
            ctx,
            {
              title: record.title,
              draft,
              specification: record.specification,
              includeSpecificationApproval,
              startSupervision: true,
              publishSpecification:
                record.handoff === undefined && record.specification !== undefined,
              project: target.root,
              sourceId: target.id,
              guidance: guidance && [
                `${target.guidance?.mode ?? ""} · ${guidance.binding.commit.slice(0, 12)}`,
                ...guidance.summary,
              ],
              profile: `global · lead ${lead.provider}/${lead.model} · worker ${worker.provider}/${worker.model} · reviewer ${reviewer.provider}/${reviewer.model}`,
              workers,
              execution:
                placement.kind === "retained"
                  ? `retained Zellij target ${placement.target.session}, tab ${String(placement.target.tab)}`
                  : placement.kind === "zellij"
                    ? "Studio-owned Zellij worker session"
                    : "Headless (Zellij disabled)",
            },
            config.keybindings,
          ))
        ) {
          return;
        }

        const current = await requireBinding(ctx);
        if (
          current.id !== record.id ||
          current.revision !== record.revision ||
          current.approved !== record.approved ||
          !isDeepStrictEqual(current.handoff, record.handoff) ||
          !isDeepStrictEqual(current.specification, record.specification) ||
          current.leadPlan.draft === null ||
          planDigest(current.leadPlan.draft) !== digest
        ) {
          throw new Error("The displayed breakdown changed; review it again");
        }

        try {
          if (!isDeepStrictEqual(handoffPlacement(await loadConfig(), current), placement)) {
            throw new HandoffPlacementChanged();
          }

          supervision.watch(ctx, true);
          await approveHandoff(
            current,
            target,
            placement,
            workers,
            includeSpecificationApproval ? new Date().toISOString() : undefined,
            ctx.sessionManager.getSessionId(),
            guidance?.binding,
          );
          ctx.ui.notify(
            "Approved work is queued in Beads. Studio is supervising the handoff.",
            "info",
          );
          return;
        } catch (error) {
          if (!(error instanceof HandoffPlacementChanged)) {
            throw error;
          }

          ctx.ui.notify(error.message, "warning");
        }
      }
    } finally {
      pending = false;
      socrates.refresh(ctx);
      supervision.watch(ctx);
    }
  }

  pi.registerCommand("plan-approve", {
    description: "Review and authorize the plan for runtime execution",
    handler: (argument, ctx) => reviewExecution(argument, ctx),
  });
  pi.registerCommand("plan-amend", {
    description: "Choose a queued bead to amend or resume a held amendment: /plan-amend [BEAD]",
    async handler(argument, ctx) {
      if (!ctx.isIdle() || documentActionBusy()) {
        throw new Error("Wait for the discovery command or lead turn to settle");
      }

      const [requested, ...extra] = argument.trim().split(/\s+/u);
      if (extra.length > 0) {
        throw new Error("Use /plan-amend [BEAD]");
      }

      pending = true;
      try {
        const record = await requireBinding(ctx);
        const { amendmentBeads, amendedAcceptance, openAmendment } = await import(
          "../execution/amendment.ts"
        );
        let bead = requested;
        if (bead === undefined || bead === "") {
          const choices = await amendmentBeads(record);
          if (choices.length === 0) {
            ctx.ui.notify(
              "No queued beads with pending prerequisite decisions or held amendments.",
              "info",
            );
            return;
          }

          const labels = choices.map(
            ({ id, title, held }) =>
              `${selectorText(title).replace(/\s+/gu, " ")} · ${id}${held ? " · Resume amendment" : ""}`,
          );
          const selected = await ctx.ui.select("Choose a bead to amend", labels);
          if (selected === undefined) {
            return;
          }

          bead = choices[labels.indexOf(selected)]?.id;
          if (bead === undefined) {
            return;
          }
        }

        const amendment = await openAmendment(record, bead, async (decisions) => {
          const labels = decisions.map(
            (decision, index) =>
              `${String(index + 1)}. ${decision.binding.bead} · ${selectorText(decision.question).replace(/\s+/gu, " ")}`,
          );
          const selected = await ctx.ui.select(
            "Which worker decision should inform this amendment?",
            labels,
          );
          return selected === undefined ? undefined : decisions[labels.indexOf(selected)]?.id;
        });
        if (amendment === undefined) {
          return;
        }

        const action = await ctx.ui.select(`Held ${bead} · ${selectorText(amendment.evidence)}`, [
          "Revise acceptance criteria",
          "Release unchanged",
          "Keep held",
        ]);
        if (action !== "Revise acceptance criteria" && action !== "Release unchanged") {
          return;
        }

        let proposed: string | undefined;
        if (action === "Revise acceptance criteria") {
          const input = await ctx.ui.editor(
            "Proposed acceptance criteria",
            amendment.bead.acceptance_criteria,
          );
          if (input === undefined) {
            return;
          }

          proposed = amendedAcceptance.parse(input);
        }

        if (
          !(await reviewPlan(
            ctx,
            `Amend queued bead ${bead}`,
            () =>
              markdownPanel(
                `## Worker decision\n\n${quotedBeadText(amendment.evidence)}`,
                `## Current acceptance criteria\n\n${quotedBeadText(amendment.bead.acceptance_criteria)}`,
                `## Proposed acceptance criteria\n\n${proposed === undefined ? "Release the bead with its current criteria." : quotedBeadText(proposed)}`,
              ),
            "release bead",
          ))
        ) {
          return;
        }

        const current = await requireBinding(ctx);
        if (
          current.id !== record.id ||
          current.revision !== record.revision ||
          current.approved !== record.approved
        ) {
          throw new Error("The selected handoff changed. The bead is still held.");
        }

        const target = await inspectProducerTask(amendment.source, bead);
        if (target.blocked !== undefined || target.bead.revision !== amendment.bead.revision) {
          throw new Error(
            "The bead or its authority changed. Reopen the amendment to review the current state.",
          );
        }

        const approval =
          proposed === undefined
            ? undefined
            : {
                id: randomUUID(),
                bead,
                attempt: amendment.attemptId,
                request: amendment.decision.id,
                previous: amendment.bead.acceptance_criteria,
                acceptance: proposed,
              };
        if (approval) {
          storage((db) =>
            db.change(record.id, (row) => {
              if (row.revision !== record.revision || row.approved !== record.approved) {
                throw new Error("The selected handoff changed. The bead is still held.");
              }

              row.acceptanceAmendments = [...(row.acceptanceAmendments ?? []), approval];
            }),
          );
        }

        await amendment.service.release(amendment.bead, approval);
        ctx.ui.notify(`Released ${bead} for normal scheduling.`, "info");
      } finally {
        pending = false;
        socrates.refresh(ctx);
      }
    },
  });
  pi.on("tool_result", (event, ctx) => {
    if (
      run !== undefined &&
      event.toolName === delegationTools(ctx.model?.id).spawn.name &&
      admittedDelegation(pi, event.toolName, ctx.model?.id) &&
      !event.isError &&
      run.session === ctx.sessionManager.getSessionId() &&
      acceptedResearchReceipt(event.details, run.record.id)
    ) {
      run.researchEvidence = true;
    }
  });
  pi.on("agent_end", (event) => {
    const last = event.messages.findLast((message) => message.role === "assistant");
    const completed = last?.stopReason === "stop";
    if (run) {
      run.completed = completed;
    }

    if (nativeTurn) {
      nativeTurn.completed = completed;
    }
  });
  pi.on("agent_settled", async (event, ctx) => {
    const observed = nativeTurn;
    nativeTurn = undefined;
    nativeContext = undefined;
    if (
      observed?.completed === true &&
      !event.aborted &&
      observed.session === ctx.sessionManager.getSessionId()
    ) {
      const record = selectedRecord(ctx);
      if (
        record?.id === observed.baseline.discovery &&
        isDeepStrictEqual(record.openSpec, observed.binding)
      ) {
        pi.appendEntry(nativeBaselineType, observed.baseline);
      }
    }

    const completed = run;
    run = undefined;
    if (
      completed?.completed !== true ||
      event.aborted ||
      isUnattended(ctx) ||
      !ctx.hasUI ||
      !ctx.isIdle() ||
      ctx.hasPendingMessages() ||
      documentActionBusy() ||
      completed.session !== ctx.sessionManager.getSessionId()
    ) {
      return;
    }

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
    ) {
      return;
    }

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
    const configuration = freezeReady || frozen ? await loadConfig() : undefined;
    const combined =
      configuration?.runtime.enabled === true &&
      configuration.integrations.worktrees.enabled &&
      producerOnPath() !== null &&
      configuration.runtime.projects.some(
        (project) =>
          realpathSync(project.root) === record.project && project.source.reviewOnly !== true,
      );
    const blocker = combined ? handoffBlocker(record, freezeReady) : undefined;
    if ((freezeReady && !combined) || (combined && blocker === undefined)) {
      const key = `${record.id}:${spec.status}`;
      const signature = `${specificationToken(spec)}:${draft === null ? "" : planDigest(draft)}`;
      if (offered.get(key) === signature) {
        return;
      }

      offered.set(key, signature);
      try {
        if (freezeReady && !combined) {
          await socrates.reviewFreeze(ctx);
          return;
        }

        runningDiscoveryCommand = true;
        await reviewExecution("", ctx, true);
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
      } finally {
        runningDiscoveryCommand = false;
      }
      return;
    }

    const gaps =
      blocker !== undefined
        ? [blocker]
        : [
            ...specificationGaps(spec, record.revision),
            ...(draft === null || draft.tasks.length === 0
              ? ["Draft the proposed work breakdown."]
              : []),
          ];
    const decision = interrogationContinuation({
      hasGaps: gaps.length > 0,
      hasProgress: changed || completed.researchEvidence,
      postFreeze: completed.trigger === frozenDiscoveryTurn,
    });
    if (decision !== "continue") {
      // Prevent a spin if an automatic turn changes no Morris state.
      if (
        decision === "stalled" &&
        completed.trigger === continuationType &&
        blocker !== undefined
      ) {
        ctx.ui.notify(blocker, "info");
      }

      return;
    }

    const nextAction = frozen
      ? "Reconcile the work breakdown and its assessments. Offer /spec-reopen if the frozen specification itself needs changes."
      : "Resolve what you can from evidence now. If a consequential choice requires the operator, save it and open the question in this turn.";
    pi.sendMessage(
      {
        customType: continuationType,
        display: false,
        content: `${continueDiscovery} ${nextAction} Current gaps:\n${gaps.join("\n")}`,
      },
      { triggerTurn: true },
    );
  });
  pi.on("session_before_switch", () => (documentActionBusy() ? { cancel: true } : undefined));
  pi.on("session_before_fork", () => (documentActionBusy() ? { cancel: true } : undefined));
  pi.on("session_before_tree", () => (documentActionBusy() ? { cancel: true } : undefined));

  return {
    reservedColumns: socrates.reservedColumns,
    setWorkerProfile: socrates.setWorkerProfile,
    pending: documentActionBusy,
    blocksConversationInput(ctx: ExtensionContext): boolean {
      const exchange = selectedRecord(ctx)?.specification?.exchange;
      return documentActionBusy() || (exchange !== undefined && !exchange.answer);
    },
    selectedId: locate,
    refinementContext: () => nativeContext,
    supervisionActive: supervision.active,
    runtimeHandoff(ctx: ExtensionContext): Discovery["handoff"] {
      return selectedRecord(ctx)?.handoff;
    },
  };
}
