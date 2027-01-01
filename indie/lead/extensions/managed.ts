import { planSaveReceipt } from "../../planning/document-context.ts";
import { realpathSync } from "node:fs";
import { DocumentKind, DocumentOwnerKind } from "../../planning/model.ts";
import {
  requirePlanningDocumentHooks,
  documentReadTool,
  documentOutcomeTool,
} from "../../planning/document-hooks.ts";
import { defaultPaneKeybindings, type PaneKeybindings } from "../../components/pane-keybindings.ts";
import type { OpenTasks } from "../../tasks/panel.ts";
import { admittedDiagramAlias } from "../../model-tools/extension.ts";
import { diagramTool } from "../../diagram/extension.ts";
import { insightTool, svgTool } from "../../diagram/svg-tool.ts";
import { mermaidTool } from "../../diagram/mermaid-tool.ts";
import { registerHistoricalPlanRenderer, renderPlanCall } from "../../planning/renderer.ts";
import { planSummaryGuidance } from "../../planning/summary.ts";
import { lspTool, renameTool } from "../../code-intelligence/extension.ts";
import { githubLink, renderReferences } from "../../components/github-links.ts";
import { FooterStatus } from "../../components/status.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { Type } from "typebox";
import { Check } from "typebox/value";
import { z } from "zod";
import { type Attempts, type Attempt, Phase } from "../../execution/interactive-attempts.ts";
import { readDeliveryInbox } from "../../execution/interactive-delivery.ts";
import { appendPublisherEvents } from "../../execution/transcript.ts";
import { admittedDelegation } from "./delegation.ts";
import {
  draftSchema,
  LeadMode,
  planDigest,
  reviseDelivery,
  TaskDelivery,
  type LeadDraft,
} from "../../planning/plan.ts";
import { planUpdateParameters, updatePlan } from "../../planning/update-plan.ts";
import { SpecStatus } from "../../socrates/spec.ts";
import { userApprovalTool } from "./user-approval.ts";
import { askTool } from "../../decision/tool.ts";
import { registerSocrates, specTool, specUpdateTool } from "./socrates.ts";
import { reviewPlan } from "../../planning/approval.ts";
import { showTask } from "../../components/panels.ts";
import { BeadChanged, owner } from "../../tasks/service-contracts.ts";
import { TaskBeads } from "../../tasks/service.ts";

const planTool = "draft_plan";
const planUpdateTool = "update_plan";
const inspectTools = new Set([
  "read",
  "ls",
  "find",
  "grep",
  documentReadTool,
  documentOutcomeTool,
  userApprovalTool,
  lspTool,
  planTool,
  diagramTool,
  mermaidTool,
  svgTool,
  insightTool,
]);
const implementationTools = new Set(["write", "edit", "task_submit_result", renameTool]);

function savePlan(row: Attempt, draft: LeadDraft) {
  if (row.leadPlan?.mode !== LeadMode.Planning) {
    throw new Error("This session is not drafting a plan");
  }

  const specification = row.specification;
  if (specification) {
    if (
      specification.status !== SpecStatus.Frozen ||
      specification.draft === null ||
      specification.acceptedRevision !== row.revision
    ) {
      throw new Error("Freeze the specification against the current Beads revision first");
    }

    const known = new Set(specification.draft.requirements.map(({ id }) => id));
    if (
      draft.tasks.some(
        (task) =>
          task.requirements.length === 0 || task.requirements.some((key) => !known.has(key)),
      )
    ) {
      throw new Error("Every child task must link to a frozen requirement");
    }

    const covered = new Set(draft.tasks.flatMap((task) => task.requirements));
    if (draft.tasks.length > 0 && [...known].some((key) => !covered.has(key))) {
      throw new Error("Every frozen requirement must be covered by the task breakdown");
    }
  }

  row.leadPlan = { ...row.leadPlan, draft };
}

async function worktreeWritePath(cwd: string, input: unknown): Promise<string> {
  const { path } = z.object({ path: z.string().min(1) }).parse(input);
  const root = await realpath(cwd);
  const target = resolve(root, path);
  const within = relative(root, target);
  if (
    within.length === 0 ||
    isAbsolute(within) ||
    within === ".." ||
    within.startsWith(`..${sep}`) ||
    within.split(sep).includes(".git")
  ) {
    throw new Error("Lead edits must target files in the managed worktree");
  }

  let ancestor = target;
  while (ancestor !== root) {
    try {
      const info = await lstat(ancestor);
      if (info.isSymbolicLink() || (await realpath(ancestor)) !== ancestor) {
        throw new Error("Lead edits cannot follow links in the managed worktree");
      }

      break;
    } catch (error) {
      if (!z.object({ code: z.literal("ENOENT") }).safeParse(error).success) {
        throw error;
      }

      ancestor = dirname(ancestor);
    }
  }
  return target;
}

export function registerLeadControls(
  pi: ExtensionAPI,
  db: Attempts,
  id: string,
  requireBinding: (ctx: ExtensionContext) => Promise<Attempt>,
  approvalPending: (active: boolean) => void,
  openTasks?: OpenTasks,
  keybindings?: PaneKeybindings,
) {
  const documents = requirePlanningDocumentHooks(pi);
  documents.bind({
    current(ctx) {
      if (ctx.sessionManager.getSessionId() !== id) {
        return undefined;
      }

      const project = realpathSync(ctx.cwd);

      return {
        kind: DocumentOwnerKind.Attempt,
        id,
        project,
        conversationId: id,
        read: () => db.get(id),
        changeWithWitness: (operationId, command, update, result) =>
          db.changeWithWitness(id, operationId, command, update, result),
        validate: async (currentContext) => {
          const record = await requireBinding(currentContext);
          if (record.id !== id || record.revision === null) {
            throw new Error("The managed document binding changed");
          }

          await new TaskBeads(record.source).requireCurrent(record.bead, record.revision, id);
        },
      };
    },
    changed(ctx) {
      socrates.refresh(ctx);
    },
  });
  const mode = () => db.get(id).leadPlan?.mode;
  const socrates = registerSocrates(
    pi,
    db,
    id,
    requireBinding,
    approvalPending,
    openTasks,
    keybindings,
  );
  const permits = (name: string, ctx: ExtensionContext) => {
    const tool = admittedDiagramAlias(pi, name, ctx.model?.id) ?? name;
    if (admittedDelegation(pi, tool, ctx.model?.id)) {
      return true;
    }

    const spec = db.get(id).specification;
    if (tool === specTool || tool === specUpdateTool || tool === askTool) {
      return mode() === LeadMode.Planning && spec?.status === SpecStatus.Interrogating;
    }

    if (tool === planUpdateTool) {
      return mode() === LeadMode.Planning && spec?.status !== SpecStatus.Interrogating;
    }

    if (tool === planTool && spec?.status === SpecStatus.Interrogating) {
      return false;
    }

    return (
      inspectTools.has(tool) || (mode() === LeadMode.Implementing && implementationTools.has(tool))
    );
  };
  const applyTools = (ctx: ExtensionContext) => {
    pi.setActiveTools(
      pi
        .getAllTools()
        .filter((tool) => permits(tool.name, ctx))
        .map((tool) => tool.name),
    );
    ctx.ui.setStatus(FooterStatus.Plan, mode() ?? LeadMode.Planning);
  };
  const accepted = async (ctx: ExtensionContext) => {
    const record = await requireBinding(ctx);
    if (record.revision === null) {
      throw new Error("The accepted Beads revision is missing");
    }

    return {
      record,
      revision: record.revision,
      beads: new TaskBeads(record.source),
    };
  };

  pi.on("before_agent_start", (_event, ctx) => {
    applyTools(ctx);
  });
  pi.on("session_before_switch", () => ({ cancel: true }));
  pi.on("session_before_fork", () => ({ cancel: true }));
  pi.on("user_bash", () => ({
    result: {
      output:
        "Run operator shell commands in another pane. This lead uses the agreed verifier for execution.",
      exitCode: 1,
      cancelled: false,
      truncated: false,
    },
  }));
  pi.on("tool_call", async (event, ctx) => {
    if (!permits(event.toolName, ctx)) {
      return {
        block: true,
        reason: "This tool is unavailable in the current lead mode",
      };
    }

    if (!implementationTools.has(event.toolName)) {
      return;
    }

    try {
      const { record, revision, beads } = await accepted(ctx);
      await beads.requireCurrent(record.bead, revision, id);
      if (event.toolName === "write" || event.toolName === "edit") {
        event.input["path"] = await worktreeWritePath(ctx.cwd, event.input);
      }

      return undefined;
    } catch (cause) {
      if (cause instanceof BeadChanged) {
        db.change(id, (row) => {
          row.leadPlan = {
            mode: LeadMode.Planning,
            draft: null,
            children: row.leadPlan?.children,
          };
        });
        applyTools(ctx);
        socrates.refresh(ctx);
      }

      return {
        block: true,
        reason: cause instanceof Error ? cause.message : String(cause),
      };
    }
  });

  registerHistoricalPlanRenderer(pi);
  pi.registerTool({
    name: planTool,
    renderCall: renderPlanCall,
    label: "Draft implementation plan",
    description:
      "Save a proposed plan for operator approval. Optional tasks become Beads children only on approval. List blockers before their dependents.",
    parameters: Type.Object({
      expectedRevision: Type.Optional(
        Type.String({
          description:
            "Required when replacing an existing plan. Use the exact revision from the document snapshot used to prepare this candidate.",
        }),
      ),
      summary: Type.String({ description: planSummaryGuidance }),
      tasks: Type.Array(
        Type.Object({
          key: Type.String(),
          title: Type.String({
            description: "One short action in plain text. Omit Markdown and status markers.",
          }),
          description: Type.String(),
          acceptance: Type.String(),
          blockedBy: Type.Optional(Type.Array(Type.String())),
          requirements: Type.Optional(Type.Array(Type.String())),
          owns: Type.Optional(Type.Array(Type.String())),
          delivery: Type.Optional(Type.Enum(TaskDelivery)),
        }),
      ),
    }),
    async execute(_call, args, _signal, _update, ctx) {
      const { record, revision, beads } = await accepted(ctx);
      await beads.requireCurrent(record.bead, revision, id);
      const { expectedRevision, ...candidate } = args;
      const draft = draftSchema.parse(candidate);
      const saved = db.change(id, (row) => {
        if (row.revision !== revision) {
          throw new Error("The accepted Beads revision changed");
        }

        documents.assertAgent(DocumentKind.Plan, row, ctx, expectedRevision);
        savePlan(row, draft);
      });
      const receipt = planSaveReceipt(documents.committed(DocumentKind.Plan, ctx, saved));

      return {
        content: [
          {
            type: "text",
            text:
              "Draft saved. /plan to inspect · /plan-delivery <task-key> <local|pull-request> to change delivery · /plan-approve to review" +
              receipt,
          },
        ],
        details: {},
      };
    },
  });
  pi.registerTool({
    name: planUpdateTool,
    label: "Revise work breakdown",
    description:
      "Apply ordered task changes to the structured plan using stable task keys and its current revision.",
    parameters: planUpdateParameters,
    executionMode: "sequential",
    async execute(_call, params, signal, _update, ctx) {
      if (!Check(planUpdateParameters, params)) {
        throw new Error("Supply the expected revision and valid plan operations");
      }

      const { record, revision, beads } = await accepted(ctx);
      await beads.requireCurrent(record.bead, revision, id);
      signal?.throwIfAborted();
      let touched: string[] = [];
      const saved = db.change(id, (row) => {
        if (row.revision !== revision) {
          throw new Error("The accepted Beads revision changed");
        }

        if (row.leadPlan?.mode !== LeadMode.Planning || row.leadPlan.draft === null) {
          throw new Error("Save an initial, unapproved work breakdown first");
        }

        documents.assertAgent(DocumentKind.Plan, row, ctx, params.expectedRevision);
        const result = updatePlan(row.leadPlan.draft, params.operations);
        savePlan(row, result.draft);
        touched = result.touched;
      });
      const snapshot = documents.committed(DocumentKind.Plan, ctx, saved);
      if (!snapshot) {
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
  pi.registerCommand("plan-delivery", {
    description: "Change a proposed task delivery: <task-key> <local|pull-request>",
    async handler(argument, ctx) {
      await requireBinding(ctx);
      db.change(id, (row) => {
        if (row.leadPlan?.mode !== LeadMode.Planning || row.leadPlan.draft === null) {
          throw new Error("No unapproved draft to revise");
        }

        row.leadPlan = {
          ...row.leadPlan,
          draft: reviseDelivery(row.leadPlan.draft, argument),
        };
      });
      ctx.ui.notify("Delivery proposal updated. Use /plan to review it.", "info");
    },
  });
  const publisherInbox = {
    description: "Inspect durable Publisher review notices for this lead",
    async handler(_argument, ctx) {
      if (!ctx.isIdle()) {
        throw new Error("Wait for the lead turn to settle");
      }

      const record = await requireBinding(ctx);
      if (!record.delivery) {
        ctx.ui.notify("This lead has no Publisher publication yet", "info");
        return;
      }

      approvalPending(true);
      try {
        const inbox = await readDeliveryInbox(db, record);
        if (inbox.url !== undefined) {
          appendPublisherEvents(pi, ctx, inbox.url, inbox.receipts);
        }

        await showTask(
          ctx,
          inbox.url === undefined
            ? inbox.text
            : [
                githubLink(inbox.url) ?? inbox.url,
                renderReferences(inbox.text.replace(/(?!\n)\p{Cc}/gu, ""), (link) =>
                  ctx.ui.theme.fg("accent", link),
                ),
              ]
                .filter((line) => line !== "")
                .join("\n\n"),
        );
      } finally {
        approvalPending(false);
      }
    },
  } satisfies Parameters<ExtensionAPI["registerCommand"]>[1];
  pi.registerCommand("publisher-inbox", publisherInbox);
  pi.registerCommand("octo-inbox", publisherInbox);
  pi.registerCommand("plan", {
    description: "Show the proposed plan and Beads breakdown",
    async handler(_argument, ctx) {
      await requireBinding(ctx);
      await socrates.inspect(ctx, "implementation");
    },
  });
  pi.registerCommand("plan-refresh", {
    description: "Read a revised Beads brief before drafting a new plan",
    async handler(_argument, ctx) {
      if (!ctx.isIdle()) {
        throw new Error("Wait for the lead turn to settle");
      }

      const { record, revision, beads } = await accepted(ctx);
      const current = await beads.get(record.bead.id);
      if (
        current.assignee !== owner(id) ||
        current.status !== "in_progress" ||
        current.metadata["pi.attempt"] !== id
      ) {
        throw new Error("This lead no longer owns the task");
      }

      db.change(id, (row) => {
        if (row.revision !== revision) {
          throw new Error("The accepted brief changed during refresh. Retry.");
        }

        if (row.leadPlan?.mode === LeadMode.Applying) {
          throw new Error("Inspect the in-flight plan receipt before refreshing");
        }

        if (
          (row.phase !== Phase.Running &&
            row.phase !== Phase.Verified &&
            row.phase !== Phase.CheckFailed &&
            row.phase !== Phase.NeedsReview) ||
          row.delivery?.merge
        ) {
          throw new Error("Settle the active verification or delivery before refreshing");
        }

        if (row.specification) {
          row.specHistory = [...(row.specHistory ?? []), row.specification];
          row.specification = {
            ...row.specification,
            status: SpecStatus.Interrogating,
            version: row.specification.version + 1,
            acceptedRevision: current.revision,
            approvalAt: undefined,
            exchange: undefined,
          };
        }

        row.bead = current;
        row.revision = current.revision;
        row.leadPlan = {
          mode: LeadMode.Planning,
          draft: null,
          children: row.leadPlan?.children,
        };
        row.phase = Phase.Running;
        row.verification = null;
        row.message = "The refreshed brief requires plan approval and verification";
      });
      applyTools(ctx);
      if (record.specification) {
        pi.sendUserMessage(
          "Reassess Morris discovery against the refreshed Beads brief. Revisit only decisions the revised brief affects.",
        );
        return;
      }

      ctx.ui.notify(
        "Current Beads brief loaded. Draft and approve a new plan before editing.",
        "info",
      );
    },
  });
  pi.registerCommand("plan-approve", {
    description: "Review and approve the current plan and optional task breakdown",
    async handler(_argument, ctx) {
      if (!ctx.isIdle()) {
        throw new Error("Wait for the lead turn to settle");
      }

      const { record, revision, beads } = await accepted(ctx);
      const plan = record.leadPlan;
      if (plan?.mode !== LeadMode.Planning || plan.draft === null) {
        ctx.ui.notify("No draft to approve", "warning");
        return;
      }

      const draft = plan.draft;
      const specification = record.specification;
      if (
        specification &&
        (specification.status !== SpecStatus.Frozen || specification.acceptedRevision !== revision)
      ) {
        throw new Error(
          "The Morris specification is not frozen against the current Beads revision",
        );
      }

      const digest = planDigest(draft);
      const specificationVersion = specification?.version;
      approvalPending(true);
      try {
        if (
          !(await reviewPlan(
            ctx,
            `Approve the plan for ${record.bead.id}`,
            { draft },
            "start implementation",
            undefined,
            specification
              ? (keybindings?.workspace ?? defaultPaneKeybindings.workspace)
              : undefined,
          ))
        ) {
          return;
        }

        await beads.requireCurrent(record.bead, revision, id);
        db.change(id, (row) => {
          if (
            row.leadPlan?.mode !== LeadMode.Planning ||
            row.leadPlan.draft === null ||
            planDigest(row.leadPlan.draft) !== digest ||
            row.revision !== revision ||
            JSON.stringify(row.specification) !== JSON.stringify(specification)
          ) {
            throw new Error("The displayed plan or task revision changed");
          }

          row.leadPlan = {
            mode: LeadMode.Applying,
            children: row.leadPlan.children,
            draft,
            digest,
            specificationVersion,
          };
        });
        let result: Awaited<ReturnType<TaskBeads["applyPlan"]>>;
        try {
          result = await beads.applyPlan(record.bead, revision, id, digest, draft);
        } catch (cause) {
          // A dropped batch acknowledgement may follow a committed task graph.
          // Keep the attempted digest and require reconciliation before another write.
          if (cause instanceof BeadChanged && draft.tasks.length === 0) {
            db.change(id, (row) => {
              row.leadPlan = {
                mode: LeadMode.Planning,
                draft: null,
                children: row.leadPlan?.children,
              };
            });
          }

          throw cause;
        }
        db.change(id, (row) => {
          if (row.leadPlan?.mode !== LeadMode.Applying || row.leadPlan.digest !== digest) {
            throw new Error("The pending plan changed before Beads confirmed it");
          }

          const sameFrozenBrief =
            result.revision !== revision &&
            row.revision === revision &&
            specification?.status === SpecStatus.Frozen &&
            specification.acceptedRevision === revision &&
            JSON.stringify(row.specification) === JSON.stringify(specification);
          row.revision = result.revision;
          row.leadPlan = {
            mode: LeadMode.Implementing,
            draft,
            digest,
            specificationVersion,
            ...(sameFrozenBrief
              ? {
                  briefRevisionAdvance: { from: revision, to: result.revision },
                }
              : {}),
            children: { ...row.leadPlan.children, ...result.children },
          };
        });
        applyTools(ctx);
        socrates.refresh(ctx);
        ctx.ui.notify("Plan approved. The lead can implement it.", "info");
      } finally {
        approvalPending(false);
      }
    },
  });
  return applyTools;
}
