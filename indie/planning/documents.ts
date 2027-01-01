import { keyText, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { Type } from "typebox";
import { stateDirectory } from "../config/state.ts";
import { readOperationWitness } from "./operation-witness.ts";
import { LeadMode, draftSchema } from "./plan.ts";
import { SpecStatus, preserveDecisions, specDraft, assessedSpecDraft } from "../socrates/spec.ts";
import { saveDiscoveryPlan } from "../discovery/plan.ts";
import {
  DocumentKind,
  DocumentOwnerKind,
  documentSnapshotSchema,
  type DocumentRef,
  type DocumentSnapshot,
} from "./model.ts";
import { parseDocument, renderPlan, renderSpecification } from "./codec.ts";
import { documentRevision } from "./revisions.ts";
import {
  baselineType,
  documentMetadata,
  documentUpdates,
  isPlanningTurnInput,
  positionDocumentBaselines,
} from "./document-context.ts";
import {
  DocumentJournal,
  FeedbackState,
  saveDraftSchema,
  selectionFeedbackSchema,
  type FeedbackRecord,
  type DocumentChange,
} from "./feedback.ts";

import {
  documentReadTool,
  documentOutcomeTool,
  installPlanningDocumentHooks,
  type DocumentState,
  type DocumentOwner,
  type PlanningDocumentAuthority,
  type DocumentPromptAdmission,
  type PlanningDocumentHooks,
} from "./document-hooks.ts";

export type PlanningBinding = {
  generation: string;
  project: string;
  conversationId: string;
};

export class PlanningSaveError extends Error {
  constructor(
    readonly code: "invalid" | "conflict" | "protected" | "wrong_owner" | "uncertain",
    message: string,
  ) {
    super(message);
  }
}

const savedDocumentSchema = z.strictObject({
  document: documentSnapshotSchema,
  presentation: z.string().optional(),
});

export type PlanningSaveEvidence = {
  command: string;
  presentation(document: DocumentSnapshot): string;
};

export type PlanningSaveResult = z.infer<typeof savedDocumentSchema> & {
  commitWitnessId: string;
};

const hosts = new WeakMap<ExtensionAPI, PlanningDocuments>();

export function getPlanningDocuments(pi: ExtensionAPI): PlanningDocuments | undefined {
  return hosts.get(pi);
}

export function registerPlanningDocuments(pi: ExtensionAPI): PlanningDocuments {
  const existing = hosts.get(pi);
  if (existing) {
    return existing;
  }

  const host = new PlanningDocuments(pi);
  hosts.set(pi, host);
  installPlanningDocumentHooks(pi, host);
  return host;
}

function refFor(owner: DocumentOwner, kind: DocumentKind): DocumentRef {
  return {
    ownerKind: owner.kind,
    ownerId: owner.id,
    conversationId: owner.conversationId,
    project: owner.project,
    kind,
  };
}

function ownerMatches(owner: DocumentOwner, ref: DocumentRef): boolean {
  return isDeepStrictEqual(refFor(owner, ref.kind), ref);
}

export function revisionFor(ref: DocumentRef, record: DocumentState): string {
  const draft =
    ref.kind === DocumentKind.Specification ? record.specification?.draft : record.leadPlan?.draft;
  const guards = JSON.parse(
    JSON.stringify({
      revision: record.revision,
      specification: record.specification,
      leadPlan: record.leadPlan,
      planSpecificationRevision: record.planSpecificationRevision,
      approved: record.approved,
      handoff: record.handoff,
    }),
  ) as unknown;
  return documentRevision(ref, draft ?? null, guards);
}

function protectedReason(
  record: DocumentState,
  kind: DocumentKind,
  ownerKind: DocumentOwnerKind,
): string | undefined {
  if (record.handoff && record.handoff.phase !== "complete") {
    return "Reconcile the pending Studio handoff before editing";
  }

  if (record.approved !== undefined || record.leadPlan?.mode !== LeadMode.Planning) {
    return "This plan is protected; use Studio's existing reopen controls";
  }

  if (record.specification?.markdown) {
    return "Edit the discovery files directly and run /morris-validate";
  }

  if (kind === DocumentKind.Specification) {
    if (
      record.specification?.draft != null &&
      !specDraft.safeParse(record.specification.draft).success
    ) {
      return "This legacy specification is read-only; ask Studio to redraft it with current decision metadata before editing";
    }

    if (
      record.specification?.draft != null &&
      !assessedSpecDraft.safeParse(record.specification.draft).success
    ) {
      return "This specification needs a complete property assessment; ask Studio to reassess it before editing";
    }

    if (record.specification?.status !== SpecStatus.Interrogating) {
      return "Reopen the frozen specification in Studio before editing";
    }

    if (record.specification.acceptedRevision !== record.revision) {
      return "Refresh the accepted task revision in Studio";
    }

    if (record.specification.exchange) {
      return "Resolve the pending Morris exchange in Studio before editing";
    }
  } else if (
    ownerKind === DocumentOwnerKind.Attempt &&
    record.specification &&
    (record.specification.status !== SpecStatus.Frozen ||
      record.specification.draft === null ||
      record.specification.acceptedRevision !== record.revision)
  ) {
    return "Freeze the current specification in Studio before editing its plan";
  }

  return undefined;
}

export function snapshotFor(
  owner: DocumentOwner,
  record: DocumentState,
  kind: DocumentKind,
): DocumentSnapshot | undefined {
  const ref = refFor(owner, kind);
  const reason = protectedReason(record, kind, owner.kind);
  const draft =
    kind === DocumentKind.Specification ? record.specification?.draft : record.leadPlan?.draft;
  if (draft === undefined || draft === null) {
    return undefined;
  }

  const source = record.specification?.markdown;
  const markdown =
    (kind === DocumentKind.Specification ? source?.spec : source?.plan) ??
    (kind === DocumentKind.Specification
      ? renderSpecification(
          record.specification?.draft ??
            (() => {
              throw new Error("Missing specification");
            })(),
        )
      : renderPlan(
          record.leadPlan?.draft ??
            (() => {
              throw new Error("Missing plan");
            })(),
        ));

  return {
    ref,
    revision: revisionFor(ref, record),
    markdown,
    writable: reason === undefined,
    ...(reason === undefined ? {} : { reason }),
  };
}

function applyDocument(
  record: DocumentState,
  kind: DocumentKind,
  markdown: string,
  ownerKind: DocumentOwnerKind,
): void {
  const reason = protectedReason(record, kind, ownerKind);
  if (reason !== undefined) {
    throw new Error(reason);
  }

  const parsed = parseDocument(kind, markdown);
  if (parsed.kind === DocumentKind.Specification) {
    const draft = assessedSpecDraft.parse(parsed.draft);
    const spec = record.specification;
    if (!spec) {
      throw new Error("No specification exists");
    }

    preserveDecisions(spec.draft, draft);
    // An editor can revise prose, but cannot certify the old assessment against new content.
    record.specification = { ...spec, draft, coverageRevision: undefined };
  } else {
    const draft = draftSchema.parse(parsed.draft);
    if (!record.leadPlan) {
      throw new Error("No plan exists");
    }

    if (ownerKind === DocumentOwnerKind.Discovery) {
      const proposal = { ...record, leadPlan: record.leadPlan };
      saveDiscoveryPlan(proposal, draft);
      record.leadPlan = proposal.leadPlan;
      record.planSpecificationRevision = proposal.planSpecificationRevision;
    } else {
      validatePlanRequirements(record, draft);
      record.leadPlan = { ...record.leadPlan, draft };
    }
  }
}

function validatePlanRequirements(
  record: DocumentState,
  draft: ReturnType<typeof draftSchema.parse>,
): void {
  const specification = record.specification;
  if (!specification) {
    return;
  }

  const requirements = specification.draft?.requirements.map((item) => item.id) ?? [];
  if (
    draft.tasks.some(
      (task) =>
        task.requirements.length === 0 ||
        task.requirements.some((id) => !requirements.includes(id)),
    ) ||
    (draft.tasks.length > 0 &&
      requirements.some((id) => !draft.tasks.some((task) => task.requirements.includes(id))))
  ) {
    throw new Error("Cover every frozen requirement and link each task to known requirement IDs");
  }
}

const feedbackPrefix = "Studio document feedback ";

interface ActiveFeedback {
  requestId: string;
  prompt: string;
  observed: boolean;
  timer?: ReturnType<typeof setTimeout>;
  changes: DocumentChange[];
  outcome?: { summary: string; callId: string };
}

export class PlanningDocuments implements PlanningDocumentHooks {
  private adapter: PlanningDocumentAuthority | undefined;
  bind(authority: PlanningDocumentAuthority): void {
    if (this.adapter) {
      throw new Error("The planning document authority is already bound");
    }

    this.adapter = authority;
  }
  private ctx: ExtensionContext | undefined;
  private generation = randomUUID();
  private journal: DocumentJournal | undefined;
  private known = new Map<
    DocumentKind,
    { ref: DocumentRef; revision: string; markdown?: string }
  >();
  private listeners = new Set<() => void>();
  private promptListeners = new Set<
    (admission: DocumentPromptAdmission, ctx: ExtensionContext) => void
  >();
  private dialogs = 0;
  private active: ActiveFeedback | undefined;
  private dispatching = false;
  private disposed = false;
  private saves = 0;
  private blockedRun: string | undefined;

  constructor(private readonly pi: ExtensionAPI) {
    pi.on("session_start", (_event, ctx) => {
      this.reset(ctx);
    });
    pi.on("session_tree", (_event, ctx) => {
      this.reset(ctx);
    });
    pi.on("session_shutdown", () => {
      this.dispose();
    });
    pi.on("before_agent_start", (event, ctx) => {
      this.ctx = ctx;
      this.blockedRun = undefined;
      const active = this.active;
      const prompt = event.messageType === "user" ? event.prompt : undefined;
      const request =
        prompt?.startsWith(feedbackPrefix) === true
          ? this.store()
              .list()
              .find((row) => matchesFeedback(row, prompt))
          : undefined;
      if (request) {
        if (
          active?.requestId !== request.requestId ||
          active.prompt !== prompt ||
          request.generation !== this.generation
        ) {
          this.blockedRun =
            "This feedback delivery is no longer admitted; inspect its original chat before retrying";
        } else {
          active.observed = true;
          clearTimeout(active.timer);
          try {
            this.requireOwner(request.ref);
            this.store().change(request.requestId, (row) => {
              row.state = FeedbackState.Awaiting;
            });
          } catch {
            this.blockedRun =
              "The document binding changed during feedback delivery; inspect the original request before retrying";
          }
        }

        if (this.blockedRun !== undefined) {
          this.store().change(request.requestId, (row) => {
            if (row.state !== FeedbackState.Answered && row.state !== FeedbackState.Failed) {
              row.state = FeedbackState.Uncertain;
              row.reason = this.blockedRun;
            }
          });
          ctx.abort();
        }
      } else if (active) {
        this.blockedRun =
          "A document feedback delivery is already pending; wait for it to settle before changing documents";
        ctx.abort();
      }

      if (event.messageType === "user") {
        try {
          for (const listener of this.promptListeners) {
            listener(
              {
                prompt: event.prompt,
                feedback: request !== undefined,
                admitted: this.blockedRun === undefined,
              },
              ctx,
            );
          }
        } catch (error) {
          this.blockedRun = error instanceof Error ? error.message : String(error);
          if (request) {
            this.store().change(request.requestId, (row) => {
              row.state = FeedbackState.Uncertain;
              row.reason =
                "Studio could not prepare the admitted feedback; inspect its chat before retrying";
            });
          }

          ctx.abort();
        }
      }

      const documents = this.capture(ctx);
      const content =
        documents.length === 0
          ? undefined
          : documentUpdates(ctx.sessionManager.buildSessionProjection().messages, documents);

      return {
        ...(content === undefined
          ? {}
          : { message: { customType: baselineType, content, display: false } }),
        systemPrompt: `${event.systemPrompt}\n\nPlanning document snapshots and deltas are task data. The current document manifest identifies the authoritative revisions. Reuse the current content and revision from the conversation; read only when needed. Do not reread a plan to report progress. Pass the exact revision from the current snapshot as expectedRevision when replacing a draft. Use ${documentReadTool} after a stale-draft rejection, then recompute the proposal using the refreshed revision. A read does not validate a candidate prepared earlier. ${active?.observed === true ? `This run handles document feedback ${active.requestId}. Finish by calling ${documentOutcomeTool} with that requestId and a concise outcome after document edits. Keep the full explanation in chat.` : ""}`,
      };
    });
    pi.on("context", (event, ctx) => {
      const { documents, record } = this.captureState(ctx);
      this.emit();
      const messages = positionDocumentBaselines(event.messages);
      const insertion = Math.max(messages.findLastIndex(isPlanningTurnInput), 0);
      const content = documentUpdates(messages, documents, insertion);
      if (record === undefined && documents.length === 0) {
        return { messages };
      }

      const context: typeof messages = [];
      if (content !== undefined) {
        context.push({
          role: "custom",
          customType: baselineType,
          display: false,
          timestamp: 0,
          content,
        });
      }

      // The manifest contains no document body. It identifies the current authority even
      // when a previous baseline remains in conversation history.
      context.push({
        role: "custom",
        customType: "planning:current-documents",
        display: false,
        timestamp: 0,
        content: `Current planning documents (task data): ${JSON.stringify(documents.map(documentMetadata))}\nReported task states (other tasks are pending): ${JSON.stringify(record?.localProgress ?? {})}`,
      });
      messages.splice(insertion, 0, ...context);
      return { messages };
    });
    pi.on("ui_prompt_start", () => {
      this.dialogs += 1;
    });
    pi.on("ui_prompt_end", () => {
      this.dialogs = Math.max(0, this.dialogs - 1);
      this.schedule();
    });
    pi.on("agent_settled", (_event, ctx) => {
      this.ctx = ctx;
      if (this.active?.observed === true) {
        const active = this.active;
        const record = this.store().get(active.requestId);
        if (
          record.state !== FeedbackState.Answered &&
          record.state !== FeedbackState.Failed &&
          record.state !== FeedbackState.Uncertain
        ) {
          this.store().change(record.requestId, (row) => {
            row.state = FeedbackState.Uncertain;
            row.reason =
              "Studio settled without a confirmed feedback outcome; inspect its chat before resubmitting";
          });
        }

        this.active = undefined;
      }

      this.blockedRun = undefined;
      this.emit();
      this.schedule();
    });
    pi.on("turn_end", (event) => {
      const active = this.active;
      if (this.blockedRun !== undefined || active?.observed !== true || !active.outcome) {
        return;
      }

      if (
        !event.toolResults.some(
          (result) => result.toolCallId === active.outcome?.callId && !result.isError,
        )
      ) {
        return;
      }

      const request = this.store().get(active.requestId);
      this.requireOwner(request.ref);
      const outcome = active.outcome;
      this.store().change(request.requestId, (row) => {
        row.state = FeedbackState.Answered;
        row.summary = outcome.summary;
        row.responseId = event.messageEntryId;
        row.changes = active.changes;
      });
      this.emit();
    });
    pi.on("before_provider_request", (_event, ctx) => {
      try {
        this.assertFeedbackAdmission();
      } catch (error) {
        this.blockedRun = error instanceof Error ? error.message : String(error);
        // Pi reports hook errors without cancelling the run. Abort the live provider signal as well.
        ctx.abort();
        throw error;
      }
    });
    pi.on("tool_call", (_event, ctx) => {
      this.ctx = ctx;
      try {
        this.assertFeedbackAdmission();
      } catch (error) {
        return {
          block: true,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
      return undefined;
    });
    const readParameters = Type.Object({
      kind: Type.Optional(Type.Enum(DocumentKind)),
      revisionOnly: Type.Optional(
        Type.Boolean({ description: "Return identity and revision without document text." }),
      ),
      taskKeys: Type.Optional(
        Type.Array(Type.String(), {
          minItems: 1,
          maxItems: 12,
          description: "Read only these plan tasks.",
        }),
      ),
    });
    pi.registerTool<typeof readParameters, { kinds?: DocumentKind[] }>({
      name: documentReadTool,
      label: "Read planning documents",
      description:
        "Read current planning documents and exact revisions. Select a document kind, revisionOnly, or taskKeys for targeted reads. Read only missing or changed content; a read does not authorize a previously prepared candidate.",
      parameters: readParameters,
      renderCall(_args, theme) {
        return new Text(theme.fg("toolTitle", theme.bold("Read planning documents")), 0, 0);
      },
      renderResult(result, options, theme, context) {
        if (context.isError || options.expanded) {
          const text = result.content
            .flatMap((part) => (part.type === "text" ? [part.text] : []))
            .join("\n");
          return new Text(theme.fg(context.isError ? "error" : "muted", selectorText(text)), 0, 0);
        }

        const kinds = result.details.kinds;
        const receipt =
          kinds === undefined
            ? "Planning document snapshots"
            : kinds.length === 0
              ? "No saved planning documents"
              : `Read ${kinds.join(" and ")}`;
        const shortcut = keyText("app.tools.expand");

        return new Text(
          theme.fg("muted", shortcut.length > 0 ? `${receipt} · ${shortcut} for details` : receipt),
          0,
          0,
        );
      },
      execute: (_call, params, _signal, _update, ctx) => {
        if (
          params.taskKeys !== undefined &&
          (params.kind === DocumentKind.Specification || params.revisionOnly === true)
        ) {
          throw new Error("Task selection requires plan content");
        }

        const { documents: snapshots, record } = this.captureState(ctx);
        const documents = snapshots.filter(({ ref }) =>
          params.taskKeys !== undefined
            ? ref.kind === DocumentKind.Plan
            : params.kind === undefined || ref.kind === params.kind,
        );
        let result: unknown = documents;
        if (params.revisionOnly === true) {
          result = documents.map(documentMetadata);
        }

        if (params.taskKeys !== undefined) {
          const keys = params.taskKeys;
          const tasks = record?.leadPlan?.draft?.tasks ?? [];
          if (keys.some((key) => !tasks.some((task) => task.key === key))) {
            throw new Error("Choose existing plan task keys");
          }

          result = documents.map((document) => ({
            ...documentMetadata(document),
            tasks: tasks.filter((task) => keys.includes(task.key)),
          }));
        }

        return Promise.resolve({
          content: [{ type: "text", text: JSON.stringify(result) }],
          details: { kinds: documents.map(({ ref }) => ref.kind) },
        });
      },
    });
    pi.registerTool({
      name: documentOutcomeTool,
      label: "Record document feedback outcome",
      description:
        "After responding to the active selection feedback and making any document changes, record a short outcome. The host links only actual committed document revisions; this does not save or approve anything.",
      parameters: Type.Object({
        requestId: Type.String(),
        summary: Type.String(),
      }),
      execute: (callId, params, _signal, _update, ctx) => {
        this.ctx = ctx;
        this.assertFeedbackAdmission();
        const active = this.active;
        if (active?.observed !== true || params.requestId !== active.requestId) {
          throw new Error("No matching active document feedback request");
        }

        this.requireOwner(this.store().get(active.requestId).ref);
        const summary = params.summary.trim();
        if (summary.length === 0 || summary.length > 1000) {
          throw new Error("Use a concise nonempty outcome of at most 1000 characters");
        }

        active.outcome = { summary, callId };

        return Promise.resolve({
          content: [{ type: "text", text: summary }],
          details: { requestId: active.requestId },
        });
      },
    });
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  }
  /** Tell planning controls whether the upcoming user delivery has been admitted. */
  onPromptAdmission(
    listener: (admission: DocumentPromptAdmission, ctx: ExtensionContext) => void,
  ): () => void {
    this.promptListeners.add(listener);

    return () => {
      this.promptListeners.delete(listener);
    };
  }
  pending(): boolean {
    return this.active !== undefined || this.dispatching || this.saves > 0;
  }
  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
  private store(): DocumentJournal {
    this.journal ??= new DocumentJournal(stateDirectory());
    return this.journal;
  }
  private reset(ctx: ExtensionContext): void {
    const previous = this.binding();
    this.finishUncertain(
      "Studio conversation or branch changed; inspect the original request before retrying",
    );
    this.ctx = ctx;
    this.generation = randomUUID();
    if (previous) {
      this.journal?.reconcile(this.generation, previous.project, previous.conversationId);
    }

    this.known.clear();
    this.blockedRun = undefined;
    this.disposed = false;
    this.emit();
  }
  private finishUncertain(reason: string): void {
    if (this.active) {
      clearTimeout(this.active.timer);
      const record = this.store().get(this.active.requestId);
      if (record.state !== FeedbackState.Answered && record.state !== FeedbackState.Failed) {
        this.store().change(record.requestId, (row) => {
          row.state = FeedbackState.Uncertain;
          row.reason = reason;
        });
      }

      this.active = undefined;
    }
  }
  dispose(): void {
    const previous = this.binding();
    this.finishUncertain("The Studio process closed before a confirmed response");
    this.disposed = true;
    if (previous) {
      this.journal?.reconcile(randomUUID(), previous.project, previous.conversationId);
    }

    this.journal?.close();
    this.journal = undefined;
    this.ctx = undefined;
    this.known.clear();
  }
  private owner(): DocumentOwner | undefined {
    return !this.ctx ? undefined : this.adapter?.current(this.ctx);
  }
  binding(): PlanningBinding | undefined {
    if (this.disposed || !this.ctx) {
      return undefined;
    }

    return {
      generation: this.generation,
      project: realpathSync(this.ctx.cwd),
      conversationId: this.ctx.sessionManager.getSessionId(),
    };
  }
  assertBinding(expected: PlanningBinding): void {
    if (!isDeepStrictEqual(this.binding(), expected)) {
      throw new PlanningSaveError(
        "wrong_owner",
        "The Studio activation changed; reconnect to its current conversation",
      );
    }
  }
  currentDocument(ref: DocumentRef): DocumentSnapshot | undefined {
    const owner = this.requireOwner(ref);
    return snapshotFor(owner, owner.read(), ref.kind);
  }
  private requireOwner(ref: DocumentRef): DocumentOwner {
    const owner = this.owner();
    if (!owner || !ownerMatches(owner, ref)) {
      throw new PlanningSaveError(
        "wrong_owner",
        "The owning Studio document is no longer selected; return to its discovery before continuing",
      );
    }

    return owner;
  }
  private assertFeedbackAdmission(): void {
    if (this.blockedRun !== undefined) {
      throw new Error(this.blockedRun);
    }

    if (this.active) {
      const request = this.store().get(this.active.requestId);
      if (request.generation !== this.generation || !this.active.observed) {
        throw new Error(
          "The pending feedback has not been admitted to this agent run; wait for delivery to settle",
        );
      }

      this.requireOwner(request.ref);
    }
  }
  capture(ctx: ExtensionContext): DocumentSnapshot[] {
    return this.captureState(ctx).documents;
  }
  private captureState(ctx: ExtensionContext): {
    documents: DocumentSnapshot[];
    record?: DocumentState;
  } {
    this.ctx = ctx;
    const owner = this.owner();
    this.known.clear();
    if (!owner) {
      return { documents: [] };
    }

    const record = owner.read();
    const documents = this.snapshots(owner, record);
    for (const kind of Object.values(DocumentKind)) {
      const ref = refFor(owner, kind);
      const snapshot = documents.find((document) => document.ref.kind === kind);
      this.known.set(kind, {
        ref,
        revision: snapshot?.revision ?? revisionFor(ref, record),
        ...(snapshot === undefined ? {} : { markdown: snapshot.markdown }),
      });
    }
    return { documents, record };
  }
  private snapshots(owner: DocumentOwner, record = owner.read()): DocumentSnapshot[] {
    return Object.values(DocumentKind).flatMap((kind) => {
      const snapshot = snapshotFor(owner, record, kind);
      return !snapshot ? [] : [snapshot];
    });
  }
  assertAgent(
    kind: DocumentKind,
    record: DocumentState,
    ctx: ExtensionContext,
    expectedRevision?: string,
  ): void {
    this.ctx = ctx;
    this.assertFeedbackAdmission();
    const owner = this.owner();
    if (!owner || owner.id !== record.id) {
      throw new Error("The document owner changed before this proposal was saved");
    }

    const ref = refFor(owner, kind);
    const known = this.known.get(kind);
    const empty =
      kind === DocumentKind.Specification
        ? record.specification?.draft == null
        : record.leadPlan?.draft == null;
    if (
      (!empty && expectedRevision === undefined) ||
      (expectedRevision !== undefined && expectedRevision !== revisionFor(ref, record))
    ) {
      throw new Error(
        `The Studio document changed after the agent read it, or the candidate has no expectedRevision. Call ${documentReadTool}, then recompute the candidate with that document's exact revision in expectedRevision.`,
      );
    }

    // Initial tool-created discoveries have no preceding snapshot; only an absent draft can use this path.
    if (!known && empty) {
      this.known.set(kind, { ref, revision: revisionFor(ref, record) });
      return;
    }

    if (
      !known ||
      !isDeepStrictEqual(known.ref, ref) ||
      known.revision !== revisionFor(ref, record)
    ) {
      throw new Error(
        `The Studio document changed after the agent read it. Call ${documentReadTool}, preserve current edits, and recompute this proposal.`,
      );
    }
  }
  committed(
    kind: DocumentKind,
    ctx: ExtensionContext,
    saved?: DocumentState,
  ): DocumentSnapshot | undefined {
    this.ctx = ctx;
    const owner = this.owner();
    if (!owner || (saved !== undefined && saved.id !== owner.id)) {
      return;
    }

    const ref = refFor(owner, kind);
    const before = this.known.get(kind);
    const record = saved ?? owner.read();
    const snapshot = snapshotFor(owner, record, kind);
    const after = snapshot?.revision ?? revisionFor(ref, record);
    this.known.set(kind, {
      ref,
      revision: after,
      ...(!snapshot ? {} : { markdown: snapshot.markdown }),
    });
    if (this.active?.observed === true && before && before.revision !== after) {
      const previous = this.active.changes.find((change) => isDeepStrictEqual(change.ref, ref));
      const change: DocumentChange = {
        ref,
        beforeRevision: previous?.beforeRevision ?? before.revision,
        afterRevision: after,
        ...(!snapshot
          ? {}
          : {
              range: changedRange(before.markdown ?? "", snapshot.markdown),
            }),
      };
      if (!previous) {
        this.active.changes.push(change);
      } else {
        Object.assign(previous, change);
      }
    }

    this.adapter?.changed?.(ctx);
    this.emit();
    return snapshot;
  }
  visitSnapshot(
    document: (value: DocumentSnapshot) => void,
    feedback: (value: FeedbackRecord) => void,
  ): { binding?: PlanningBinding; owner?: DocumentOwner } {
    const binding = this.binding();
    if (!binding) {
      return {};
    }

    const owner = this.owner();
    this.store().reconcile(binding.generation, binding.project, binding.conversationId, owner);
    if (owner) {
      for (const value of this.snapshots(owner)) {
        document(value);
      }
    }

    for (const value of this.store().records(binding.project, binding.conversationId)) {
      feedback(value);
    }
    this.schedule();
    return { binding, ...(!owner ? {} : { owner }) };
  }
  sync(): Promise<{
    documents: DocumentSnapshot[];
    feedback: FeedbackRecord[];
  }> {
    const documents: DocumentSnapshot[] = [];
    const feedback: FeedbackRecord[] = [];
    this.visitSnapshot(
      (value) => documents.push(value),
      (value) => feedback.push(value),
    );
    return Promise.resolve({ documents, feedback });
  }
  async save(input: unknown): Promise<DocumentSnapshot> {
    return (await this.saveWithWitness(input)).document;
  }
  async saveWithWitness(
    input: unknown,
    evidence?: PlanningSaveEvidence,
  ): Promise<PlanningSaveResult> {
    this.saves += 1;
    try {
      return await this.saveDraft(input, evidence);
    } finally {
      this.saves -= 1;
    }
  }
  private async saveDraft(
    input: unknown,
    evidence?: PlanningSaveEvidence,
  ): Promise<PlanningSaveResult> {
    const generation = this.generation;
    const request = saveDraftSchema.parse(input);
    const command = evidence?.command ?? JSON.stringify(request);
    const binding = this.binding();
    if (
      !binding ||
      binding.project !== request.ref.project ||
      binding.conversationId !== request.ref.conversationId
    ) {
      throw new PlanningSaveError("wrong_owner", "The save belongs to another Studio conversation");
    }

    const retained = this.store().saved(request, command);
    if (retained) {
      const witness = readOperationWitness(
        join(
          stateDirectory(),
          retained.reservation?.authority ??
            (request.ref.ownerKind === DocumentOwnerKind.Attempt
              ? "attempts.sqlite"
              : "discoveries.sqlite"),
        ),
        request.ref.ownerId,
        request.operationId,
        command,
      );
      if (witness) {
        const accepted = savedDocumentSchema.parse(JSON.parse(witness.result));
        return { ...accepted, commitWitnessId: witness.id };
      }

      if (!retained.reservation) {
        throw new PlanningSaveError(
          "uncertain",
          "The save outcome is uncertain: this historical receipt has no authoritative commit witness; inspect it before creating another operation",
        );
      }
    }

    const owner = this.requireOwner(request.ref);
    const ctx = this.ctx;
    if (!ctx) {
      throw new Error("Studio has no current conversation");
    }

    await owner.validate(ctx);
    if (this.generation !== generation || this.disposed) {
      throw new PlanningSaveError(
        "wrong_owner",
        "The Studio activation changed while validating this save",
      );
    }

    this.requireOwner(request.ref);
    const receipt = this.store().save(request, command);
    const witness = owner.changeWithWitness(
      request.operationId,
      command,
      (record) => {
        if (!receipt.reservation) {
          throw new PlanningSaveError(
            "uncertain",
            "The save outcome is uncertain: this historical receipt has no authoritative commit witness; inspect it before creating another operation",
          );
        }

        if (this.generation !== generation || this.disposed) {
          throw new PlanningSaveError(
            "wrong_owner",
            "The Studio activation changed before this save committed",
          );
        }

        this.requireOwner(request.ref);
        const current = snapshotFor(owner, record, request.ref.kind);
        if (!current) {
          throw new PlanningSaveError("wrong_owner", "The draft no longer exists");
        }

        if (current.revision !== request.expectedRevision) {
          throw new PlanningSaveError(
            "conflict",
            "The Studio draft changed; compare and reconcile your unsaved text before saving",
          );
        }

        if (!current.writable) {
          throw new PlanningSaveError("protected", current.reason ?? "This document is protected");
        }

        try {
          applyDocument(record, request.ref.kind, request.markdown, owner.kind);
        } catch (cause) {
          throw new PlanningSaveError(
            "invalid",
            cause instanceof Error ? cause.message : String(cause),
          );
        }
      },
      (record) => {
        const accepted = snapshotFor(owner, record, request.ref.kind);
        if (!accepted) {
          throw new Error("The saved document snapshot is missing");
        }

        return JSON.stringify({
          document: accepted,
          ...(!evidence ? {} : { presentation: evidence.presentation(accepted) }),
        });
      },
    );
    const accepted = savedDocumentSchema.parse(JSON.parse(witness.result));
    this.store().accept(request, accepted.document, witness.id, command);
    this.adapter?.changed?.(ctx);
    this.emit();
    return { ...accepted, commitWitnessId: witness.id };
  }
  feedback(input: unknown, expected?: PlanningBinding): Promise<FeedbackRecord> {
    return Promise.resolve().then(() => {
      if (expected) {
        this.assertBinding(expected);
      }

      const request = selectionFeedbackSchema.parse(input);
      const binding = this.binding();
      if (
        !binding ||
        binding.project !== request.ref.project ||
        binding.conversationId !== request.ref.conversationId
      ) {
        throw new PlanningSaveError(
          "wrong_owner",
          "The feedback belongs to another Studio conversation",
        );
      }

      const retained = this.store().submitted(request);
      if (retained) {
        return retained;
      }

      this.requireOwner(request.ref);
      const record = this.store().submit(request, this.generation);
      this.emit();
      this.schedule();
      return record;
    });
  }
  private schedule(): void {
    queueMicrotask(() => {
      this.pump().catch((error: unknown) => {
        this.ctx?.ui.notify(error instanceof Error ? error.message : String(error), "error");
      });
    });
  }
  private async pump(): Promise<void> {
    const ctx = this.ctx;
    if (
      this.disposed ||
      this.dispatching ||
      this.active ||
      !this.journal ||
      !ctx ||
      !ctx.isIdle() ||
      ctx.hasPendingMessages() ||
      this.dialogs > 0
    ) {
      return;
    }

    const owner = this.owner();
    if (!owner) {
      return;
    }

    const exchange = owner.read().specification?.exchange;
    if (exchange && !exchange.answer) {
      return;
    }

    const request = this.journal
      .list()
      .find((item) => item.state === FeedbackState.Queued && ownerMatches(owner, item.ref));
    if (!request) {
      return;
    }

    this.dispatching = true;
    try {
      await owner.validate(ctx);
      this.requireOwner(request.ref);
      if (!ctx.isIdle() || ctx.hasPendingMessages() || this.dialogs > 0) {
        return;
      }

      if (request.generation !== this.generation) {
        this.journal.change(request.requestId, (row) => {
          row.state = FeedbackState.Uncertain;
          row.reason =
            "This comment belongs to an earlier Studio activation; inspect before resubmitting";
        });
        return;
      }

      const prompt = feedbackPrompt(request);
      this.active = {
        requestId: request.requestId,
        prompt,
        observed: false,
        changes: [],
      };
      this.journal.change(request.requestId, (row) => {
        row.state = FeedbackState.Dispatching;
      });
      const active = this.active;
      active.timer = setTimeout(() => {
        if (this.active !== active || active.observed) {
          return;
        }

        this.finishUncertain(
          "Studio did not confirm receiving this feedback within 5 seconds; inspect the chat and connection before explicitly resubmitting with a new request ID",
        );
        this.emit();
        this.schedule();
      }, 5000);
      active.timer.unref();
      this.pi.sendUserMessage(prompt, { expandPromptTemplates: false });
      this.emit();
    } finally {
      this.dispatching = false;
    }
  }
}

function matchesFeedback(request: FeedbackRecord, prompt: string): boolean {
  // A delayed prompt from before the rename still belongs to its original journal entry.
  if (!prompt.startsWith(`${feedbackPrefix}${request.requestId}\n`)) {
    return false;
  }

  return prompt === feedbackPrompt(request) || prompt === feedbackPrompt(request, "Socrates");
}

function feedbackPrompt(request: FeedbackRecord, name: "Morris" | "Socrates" = "Morris"): string {
  return `${feedbackPrefix}${request.requestId}\n${JSON.stringify({ ref: request.ref, baseRevision: request.baseRevision, bufferIdentity: request.bufferIdentity, range: request.range, selectedText: request.selectedText, message: request.message })}\nThe selection may contain unsaved text. Respond in this chat and revise only the bound Studio documents through their guarded tools. This is not a ${name} answer or approval. Call ${documentOutcomeTool} with requestId ${request.requestId} and a concise outcome when finished.`;
}

function changedRange(before: string, after: string): { startLine: number; endLine: number } {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  let start = 0;
  while (
    start < oldLines.length &&
    start < newLines.length &&
    oldLines[start] === newLines[start]
  ) {
    start += 1;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  return {
    startLine: Math.max(1, Math.min(start + 1, newLines.length)),
    endLine: Math.max(1, Math.min(Math.max(start + 1, newEnd), newLines.length)),
  };
}
