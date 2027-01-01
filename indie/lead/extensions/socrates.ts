import { inspectOpenSpec } from "../../openspec/cli.ts";
import { DocumentKind } from "../../planning/model.ts";
import {
  getPlanningDocumentHooks,
  type PlanningDocumentHooks,
} from "../../planning/document-hooks.ts";
import { defaultPaneKeybindings, type PaneKeybindings } from "../../components/pane-keybindings.ts";
import type { OpenTasks } from "../../tasks/panel.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { isDeepStrictEqual } from "node:util";
import { Type } from "typebox";
import { Check } from "typebox/value";
import type { Attempt, Attempts } from "../../execution/interactive-attempts.ts";
import { LeadMode } from "../../planning/plan.ts";
import {
  assessedSpecDraft,
  applyDraftUpdate,
  authoringContract,
  DecisionDisposition,
  decisionWithEvidence,
  SpecStatus,
  isTrackedDecision,
  preserveDecisions,
  propertyGaps,
  reviewInput,
  specDraft,
  specQuestion,
  specificationGaps,
  type LeadSpecification,
  type ReviewInput,
} from "../../socrates/spec.ts";
import {
  decisionParameter,
  requirementParameter,
  reviseSpecification,
  specificationOperations,
} from "../../socrates/update-specification.ts";
import { deliveryPolicyParameter } from "../../socrates/delivery-policy.ts";
import { questionEvidenceParameter } from "../../socrates/evidence.ts";
import { freezeReviewedSpecification, prepareSpecificationFreeze } from "../../socrates/freeze.ts";
import { askWithEvidence } from "../../socrates/selector.ts";
import { questionOptions, questionToolFields, registerQuestionTool } from "../../decision/tool.ts";
import { morrisMark, specificationPanel } from "../../socrates/specification-panel.ts";
import { frozenDiscoveryTurn, socratesGuidance } from "../../socrates/guidance.ts";
import {
  coverageDomains,
  coverageFresh,
  draftCoverage,
  coveragePropertyIds,
  coverageStatuses,
  coverageToken,
  pendingCoverageReview,
  specificationToken,
} from "../../socrates/assessment.ts";
import { registerDiscoveryReview } from "../../socrates/review-context.ts";
import { registerSocratesPresentation } from "../../socrates/presentation.ts";
import type { SocratesState } from "../../socrates/implementation.ts";
import { BeadChanged } from "../../tasks/service-contracts.ts";
import { TaskBeads } from "../../tasks/service.ts";
import { reviewPlan } from "../../planning/approval.ts";
import { showTask } from "../../components/panels.ts";

export const morrisCommand = "morris";
export const specTool = "draft_specification";
export const specUpdateTool = "update_specification";

export function registerSocrates(
  pi: ExtensionAPI,
  db: Attempts,
  id: string,
  requireBinding: (ctx: ExtensionContext) => Promise<Attempt>,
  approvalPending: (active: boolean) => void,
  openTasks?: OpenTasks,
  keybindings?: PaneKeybindings,
) {
  return registerSocratesControls(pi, db, id, requireBinding, approvalPending, {
    subject: "the accepted Beads task",
    openTasks,
    keybindings,
    identity: (record) => record.id,
    label: (record) => record.bead.id,
    snapshot: (ctx) => (ctx.sessionManager.getSessionId() === id ? db.get(id) : undefined),
    check: async (record, revision) => {
      await new TaskBeads(record.source).requireCurrent(record.bead, revision, id);
    },
  });
}

export function registerSocratesControls<T extends SocratesState>(
  pi: ExtensionAPI,
  db: {
    get(id: string): T;
    change(id: string, update: (row: T) => void): T;
  },
  id: string,
  requireBinding: (ctx: ExtensionContext) => Promise<T>,
  approvalPending: (active: boolean) => void,
  scope: {
    subject: string;
    openTasks?: OpenTasks | undefined;
    keybindings?: PaneKeybindings | undefined;
    identity(record: T): string;
    label(record: T): string;
    snapshot?(ctx: ExtensionContext): T | undefined;
    check(record: T, revision: string): Promise<void>;
    discovery?: boolean;
    frozenHandoffBlocker?(record: T): string | undefined;
    select?(argument: string, ctx: ExtensionContext): Promise<void>;
    documents?: PlanningDocumentHooks;
  },
) {
  const workspaceKeys = scope.keybindings?.workspace ?? defaultPaneKeybindings.workspace;

  async function viewSpecification(ctx: ExtensionContext) {
    const record = await requireBinding(ctx);
    if (record.openSpec?.change !== undefined && record.openSpec.change !== "") {
      approvalPending(true);
      try {
        await showTask(ctx, selectorText(await inspectOpenSpec(record.openSpec)), workspaceKeys);
      } finally {
        approvalPending(false);
      }
      return;
    }

    if (!record.specification) {
      ctx.ui.notify("No Morris specification selected.", "info");
      return;
    }

    approvalPending(true);
    try {
      await showTask(
        ctx,
        specificationPanel(record.specification, "full", record.revision),
        workspaceKeys,
      );
    } finally {
      approvalPending(false);
    }
  }

  const checkReview =
    scope.discovery === true
      ? registerDiscoveryReview<T>(
          pi,
          (record) => scope.identity(record),
          (ctx) => scope.snapshot?.(ctx),
        )
      : undefined;
  const presentation = registerSocratesPresentation(
    pi,
    (ctx) => {
      const record = !scope.snapshot ? db.get(id) : scope.snapshot(ctx);

      return record === undefined ||
        (!record.openSpec && !record.specification && record.leadPlan?.draft == null)
        ? undefined
        : {
            ...record,
            id: scope.identity(record),
            label: scope.label(record),
          };
    },
    viewSpecification,
    scope.openTasks,
    scope.keybindings,
  );
  // Admission precedes delivery. Retain only the delivered message, including
  // Pi's final content and timestamp, so request context can restore it later.
  const documents = scope.documents ?? getPlanningDocumentHooks(pi);
  let commandPrompt: string | undefined;
  let preparedInput: { owner: string; session: string } | false | undefined;
  pi.on("input", (event) => {
    if (event.streamingBehavior === undefined) {
      commandPrompt = event.source === "extension" ? event.text : undefined;
    }
  });
  const retainReviewInput = (ctx: ExtensionContext, record: T, input: ReviewInput): void => {
    if (
      !record.specification ||
      record.leadPlan?.mode !== LeadMode.Planning ||
      (scope.discovery !== true && record.specification.status === SpecStatus.Frozen) ||
      record.approved !== undefined ||
      record.handoff
    ) {
      return;
    }

    db.change(scope.identity(record), (row) => {
      if (
        row.specification &&
        row.approved === undefined &&
        !row.handoff &&
        row.leadPlan?.mode === LeadMode.Planning
      ) {
        row.specification.pendingReview = pendingCoverageReview(row.specification, input);
      }
    });
    presentation.refresh(ctx);
  };
  const preparePrompt = (
    prompt: string,
    admitted: boolean,
    feedback: boolean,
    ctx: ExtensionContext,
  ): void => {
    const record =
      admitted && (feedback || commandPrompt !== prompt) ? scope.snapshot?.(ctx) : undefined;
    preparedInput =
      record === undefined
        ? false
        : {
            owner: scope.identity(record),
            session: ctx.sessionManager.getSessionId(),
          };
    commandPrompt = undefined;
  };
  if (documents) {
    documents.onPromptAdmission((event, ctx) => {
      preparePrompt(event.prompt, event.admitted, event.feedback, ctx);
    });
  } else {
    pi.on("before_agent_start", (event, ctx) => {
      if (event.messageType === "user") {
        preparePrompt(event.prompt, true, false, ctx);
      }
    });
  }

  pi.on("agent_settled", () => {
    preparedInput = undefined;
  });
  pi.on("message_start", (event, ctx) => {
    if (event.message.role !== "user") {
      return;
    }

    const binding = preparedInput;
    preparedInput = undefined;
    if (binding === false) {
      return;
    }

    const internal = commandPrompt;
    commandPrompt = undefined;
    const content = event.message.content;
    const text =
      typeof content === "string" ? content : content.find((part) => part.type === "text")?.text;
    if (!binding && internal !== undefined && internal === text) {
      return;
    }

    try {
      const record = scope.snapshot?.(ctx);
      if (
        binding &&
        (record === undefined ||
          binding.owner !== scope.identity(record) ||
          binding.session !== ctx.sessionManager.getSessionId())
      ) {
        throw new Error("The planning owner changed before operator input was delivered");
      }

      if (record !== undefined) {
        retainReviewInput(ctx, record, reviewInput.parse(event.message));
      }
    } catch (error) {
      ctx.abort();
      throw error;
    }
  });
  const checkCurrent = async (record: T, revision: string, ctx: ExtensionContext) => {
    try {
      await scope.check(record, revision);
    } catch (error) {
      if (error instanceof BeadChanged) {
        db.change(scope.identity(record), (row) => {
          if (row.revision === revision && row.specification?.acceptedRevision === revision) {
            row.specification = {
              ...row.specification,
              coverageRevision: undefined,
            };
          }
        });
        presentation.refresh(ctx);
      }

      throw error;
    }
  };

  async function showQuestion(
    ctx: ExtensionContext,
    spec: NonNullable<Attempt["specification"]>,
    signal?: AbortSignal,
  ) {
    const exchange = spec.exchange;
    if (!exchange || exchange.answer) {
      throw new Error("There is no unanswered Morris question");
    }

    if (!ctx.hasUI) {
      throw new Error("Open the Pi TUI to answer");
    }

    const record = await requireBinding(ctx);
    await checkCurrent(record, spec.acceptedRevision, ctx);
    approvalPending(true);
    try {
      const answer = await askWithEvidence(ctx, exchange.prompt, signal, workspaceKeys);
      if (!answer) {
        return undefined;
      }

      await requireBinding(ctx);
      await checkCurrent(record, spec.acceptedRevision, ctx);
      db.change(scope.identity(record), (row) => {
        if (
          row.leadPlan?.mode !== LeadMode.Planning ||
          row.revision !== spec.acceptedRevision ||
          !isDeepStrictEqual(row.leadPlan.draft, record.leadPlan?.draft) ||
          !isDeepStrictEqual(row.specification, spec)
        ) {
          throw new Error("This Morris question changed before the answer was saved");
        }

        row.specification = { ...spec, exchange: { ...exchange, answer } };
      });
      presentation.refresh(ctx);
      return answer;
    } finally {
      approvalPending(false);
    }
  }

  registerQuestionTool(
    pi,
    Type.Object({
      ...questionToolFields,
      decisionId: Type.Optional(
        Type.String({
          description: "Required for a saved Morris decision. Omit for a standalone question.",
        }),
      ),
      evidence: questionEvidenceParameter,
      options: questionOptions({ evidence: questionEvidenceParameter }),
    }),
    "A Morris question must match its saved open decision. Esc leaves that question available for /morris.",
    async (_call, params, signal, _update, ctx) => {
      if (!ctx.hasUI) {
        throw new Error("Open the Pi TUI to answer");
      }

      if (
        params.decisionId === undefined &&
        scope.discovery === true &&
        scope.snapshot?.(ctx)?.specification?.status !== SpecStatus.Interrogating
      ) {
        const prompt = decisionWithEvidence.parse(params);
        approvalPending(true);
        presentation.setDecisionActive(true);
        try {
          const answer = await askWithEvidence(ctx, prompt, signal);

          return {
            content: [
              { type: "text", text: answer?.text ?? "The operator dismissed the question." },
            ],
            details: { answer },
          };
        } finally {
          presentation.setDecisionActive(false);
          approvalPending(false);
        }
      }

      const record = await requireBinding(ctx);
      const prompt = specQuestion.parse(params);
      const spec = record.specification;
      if (
        spec?.status !== SpecStatus.Interrogating ||
        record.leadPlan?.mode !== LeadMode.Planning ||
        spec.acceptedRevision !== record.revision ||
        spec.exchange
      ) {
        throw new Error("Resolve the saved Morris question before asking another");
      }

      if (
        !coverageFresh(spec, record.revision) ||
        !assessedSpecDraft.safeParse(spec.draft).success
      ) {
        throw new Error(
          "Save current assessments before asking a new question. Review recent changes and update the affected properties.",
        );
      }

      if (
        spec.draft?.blockingQuestions.includes(prompt.question) !== true ||
        !spec.draft.decisions.some(
          (entry) =>
            isTrackedDecision(entry) &&
            entry.id === prompt.decisionId &&
            entry.disposition === DecisionDisposition.Open,
        )
      ) {
        throw new Error("Save this exact question and its open decision in the draft first");
      }

      await checkCurrent(record, spec.acceptedRevision, ctx);
      const pending = { ...spec, exchange: { prompt } };
      db.change(scope.identity(record), (row) => {
        if (
          row.leadPlan?.mode !== LeadMode.Planning ||
          row.revision !== spec.acceptedRevision ||
          !isDeepStrictEqual(row.leadPlan.draft, record.leadPlan?.draft) ||
          !isDeepStrictEqual(row.specification, spec)
        ) {
          throw new Error("The Morris draft changed before asking");
        }

        checkReview?.(row, ctx);
        row.specification = pending;
      });
      presentation.refresh(ctx);
      const answer = await showQuestion(ctx, pending, signal);

      return {
        content: [
          {
            type: "text",
            text: !answer
              ? "Question remains open. Wait for the operator to resume with /morris."
              : `Operator answer for ${prompt.decisionId}: ${answer.text}`,
          },
        ],
        details: { answer, decisionId: prompt.decisionId },
      };
    },
  );

  const discovery =
    scope.discovery === true ? "Morris discovery" : `Morris discovery for ${scope.subject}`;
  pi.registerCommand(morrisCommand, {
    description: `Start or inspect ${discovery}`,
    async handler(_argument, ctx) {
      if (!ctx.isIdle()) {
        throw new Error("Wait for the lead turn to settle");
      }

      await scope.select?.(_argument, ctx);
      const record = await requireBinding(ctx);
      if (record.openSpec) {
        throw new Error("Use Indie discovery to resume the native OpenSpec change");
      }

      const spec = record.specification;
      if (spec) {
        presentation.open(ctx);
      }

      if (spec?.status === SpecStatus.Interrogating) {
        await socratesGuidance();
        if (record.revision !== spec.acceptedRevision) {
          throw new Error("Refresh the Morris brief before resuming");
        }

        await checkCurrent(record, spec.acceptedRevision, ctx);
        if (spec.exchange) {
          if (spec.exchange.answer || (await showQuestion(ctx, spec)) !== undefined) {
            pi.sendUserMessage("Resume Morris discovery using the recorded operator answer.");
          }

          return;
        }

        if (
          spec.draft === null ||
          spec.draft.blockingQuestions.length > 0 ||
          !specDraft.safeParse(spec.draft).success ||
          (scope.discovery === true
            ? specificationGaps(spec, record.revision)
            : propertyGaps(spec, record.revision)
          ).length > 0
        ) {
          pi.sendUserMessage(`Resume ${discovery}.`);
          return;
        }
      }

      if (spec) {
        if (
          scope.discovery === true &&
          record.approved === undefined &&
          !record.handoff &&
          spec.status === SpecStatus.Frozen
        ) {
          const blocker = scope.frozenHandoffBlocker?.(record);
          if (blocker !== undefined) {
            pi.sendUserMessage(
              `Resume Morris discovery for the frozen specification. Resolve this handoff blocker: ${blocker}\nRevise the plan or update its assessments, or offer /spec-reopen if the specification itself must change.`,
            );
            return;
          }
        }

        if (scope.discovery !== true) {
          await viewSpecification(ctx);
        }

        return;
      }

      if (record.revision === null || record.leadPlan?.mode !== LeadMode.Planning) {
        throw new Error("Start Morris before approving implementation");
      }

      await socratesGuidance();
      const acceptedRevision = record.revision;
      await checkCurrent(record, acceptedRevision, ctx);
      db.change(scope.identity(record), (row) => {
        if (
          row.specification ||
          row.leadPlan?.mode !== LeadMode.Planning ||
          row.revision !== acceptedRevision
        ) {
          throw new Error("The planning session changed");
        }

        row.specification = {
          status: SpecStatus.Interrogating,
          version: 1,
          authoringContract,
          draft: null,
          acceptedRevision,
        };
        if (scope.discovery !== true) {
          row.leadPlan = { ...row.leadPlan, draft: null };
        }
      });
      presentation.open(ctx);
      pi.sendUserMessage(`Begin ${discovery}.`);
    },
  });
  const specificationParameters = Type.Object({
    expectedRevision: Type.Optional(
      Type.String({
        description:
          "Required when updating an existing specification, including a coverage-only review. Use the exact revision from the document snapshot used to prepare this candidate.",
      }),
    ),
    objective: Type.Optional(Type.String()),
    scope: Type.Optional(Type.Array(Type.String())),
    requirements: Type.Optional(Type.Array(requirementParameter)),
    decisions: Type.Optional(Type.Array(decisionParameter)),
    blockingQuestions: Type.Optional(Type.Array(Type.String())),
    deliveryPolicy: deliveryPolicyParameter,
    coverage: Type.Object(
      {
        domains: Type.Optional(
          Type.Array(Type.Union(coverageDomains.map((domain) => Type.Literal(domain)))),
        ),
        assessments: Type.Array(
          Type.Object({
            propertyId: Type.Union(coveragePropertyIds.map((property) => Type.Literal(property))),
            status: Type.Union(coverageStatuses.map((status) => Type.Literal(status))),
            reason: Type.String({
              description:
                "Evidence or concrete rationale for every assessed property. For partial, name what holds and what is missing. Reference requirements, decisions, or sources where relevant.",
            }),
            nextAction: Type.Optional(
              Type.String({
                minLength: 1,
                maxLength: 2000,
                description:
                  "For open or partial properties, state the concrete next action. Use identical wording when one action addresses several properties.",
              }),
            ),
          }),
          { maxItems: coveragePropertyIds.length },
        ),
        focus: Type.Optional(
          Type.Union(coveragePropertyIds.map((property) => Type.Literal(property))),
        ),
      },
      {
        description:
          "List the applicable domains when supplying specification fields. Coverage-only updates inherit the saved domains. Assess all applicable properties on the first draft or a new baseline, and all new properties when adding a domain. Otherwise send only changed assessments. An empty assessments array records a review with no property changes. Focus identifies the next property to address.",
      },
    ),
  });

  async function saveSpecification(
    ctx: ExtensionContext,
    expectedRevision: string | undefined,
    prepare: (specification: LeadSpecification) => Record<string, unknown>,
    incremental: boolean,
    signal?: AbortSignal,
  ) {
    const record = await requireBinding(ctx);
    if (record.revision === null) {
      throw new Error("The accepted revision is missing");
    }

    await checkCurrent(record, record.revision, ctx);
    signal?.throwIfAborted();
    const saved = db.change(scope.identity(record), (row) => {
      const specification = row.specification;
      if (
        !specification ||
        (specification.status === SpecStatus.Frozen && scope.discovery !== true) ||
        row.approved !== undefined ||
        row.handoff ||
        specification.acceptedRevision !== row.revision ||
        record.revision !== row.revision ||
        row.leadPlan?.mode !== LeadMode.Planning
      ) {
        throw new Error("Start or refresh Morris before drafting");
      }

      if (incremental && specification.status === SpecStatus.Frozen) {
        throw new Error("Use /spec-reopen to change the frozen specification");
      }

      if (incremental && specification.markdown) {
        throw new Error("Edit spec.md directly and use validate_morris_documents");
      }

      if (specification.exchange && !specification.exchange.answer) {
        throw new Error("Resume /morris to resolve the open question before replacing the draft");
      }

      if (
        !isDeepStrictEqual(record.specification, specification) ||
        !isDeepStrictEqual(record.leadPlan?.draft, row.leadPlan.draft)
      ) {
        throw new Error(
          "The specification or work breakdown changed. Reassess the current draft before saving.",
        );
      }

      checkReview?.(row, ctx);
      documents?.assertAgent(
        DocumentKind.Specification,
        { ...row, id: scope.identity(row) },
        ctx,
        expectedRevision,
      );
      const candidate = prepare(specification);
      if (specification.markdown && Object.keys(candidate).some((key) => key !== "coverage")) {
        throw new Error(
          "Edit spec.md directly and use validate_morris_documents. Submit only coverage here.",
        );
      }

      const draft = applyDraftUpdate(
        specification,
        specification.acceptedRevision,
        candidate,
        incremental,
      );
      preserveDecisions(specification.draft, draft);
      const next = {
        ...specification,
        draft,
        exchange: undefined,
        pendingReview: undefined,
      };
      if (specification.status === SpecStatus.Frozen) {
        // The freeze protects the brief, requirements, decisions, delivery policy and applicable domains.
        const previousDomains = draftCoverage(specification.draft)?.domains ?? [];
        if (
          specificationToken(next) !== specificationToken(specification) ||
          !isDeepStrictEqual(new Set(draft.coverage.domains), new Set(previousDomains))
        ) {
          throw new Error(
            "Use /spec-reopen to change the frozen specification or its property domains",
          );
        }
      }

      row.specification = {
        ...next,
        coverageRevision: coverageToken(next),
      };
    });
    const snapshot = documents?.committed(DocumentKind.Specification, ctx, {
      ...saved,
      id: scope.identity(saved),
    });
    presentation.refresh(ctx);
    return { record, saved, snapshot };
  }

  const specificationUpdateParameters = Type.Object({
    expectedRevision: Type.String({
      description: "Exact revision from the current specification snapshot.",
    }),
    operations: specificationOperations,
    coverage: specificationParameters.properties.coverage,
    deliveryPolicy: deliveryPolicyParameter,
  });
  pi.registerTool({
    name: specUpdateTool,
    label: "Revise Morris specification",
    description:
      "Apply a batch of requirement and decision edits using stable IDs and the current specification revision. Resolve answered questions by exact text. Supply reassessments for changed evidence and reconcile affected tasks. Append a successor to supersede a settled decision.",
    executionMode: "sequential",
    parameters: specificationUpdateParameters,
    async execute(_call, params, signal, _update, ctx) {
      if (!documents) {
        throw new Error("The specification snapshot authority is unavailable");
      }

      if (!Check(specificationUpdateParameters, params)) {
        throw new Error("Supply the expected revision and valid specification operations");
      }

      let touched: string[] = [];
      const questionsChanged = params.operations.some(
        ({ op }) => op === "add-question" || op === "resolve-question",
      );
      const { snapshot } = await saveSpecification(
        ctx,
        params.expectedRevision,
        (specification) => {
          const revised = reviseSpecification(specification.draft, params.operations);
          touched = revised.touched;
          const domains = params.coverage.domains ?? draftCoverage(specification.draft)?.domains;

          return {
            ...revised.draft,
            ...(params.deliveryPolicy === undefined
              ? {}
              : { deliveryPolicy: params.deliveryPolicy }),
            coverage: { ...params.coverage, domains },
          };
        },
        true,
        signal,
      );
      if (!snapshot) {
        throw new Error(
          "Specification saved, but its binding changed. Refresh the current specification.",
        );
      }

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              revision: snapshot.revision,
              ids: touched,
              ...(questionsChanged ? { fields: ["blockingQuestions"] } : {}),
            }),
          },
        ],
        details: {},
      };
    },
  });
  pi.registerTool<typeof specificationParameters, { gaps: string[]; recap: string[] | undefined }>({
    name: specTool,
    label: "Draft Morris specification",
    renderCall(_args, theme) {
      return new Text(
        `${theme.fg("accent", morrisMark)} ${theme.fg("toolTitle", theme.bold("Morris · Draft specification"))}`,
        0,
        0,
      );
    },
    renderResult(result, _options, theme, context) {
      const text =
        (context.isError ? undefined : result.details.recap) ??
        result.content.flatMap((part) => (part.type === "text" ? [part.text] : []));

      return new Text(
        theme.fg(context.isError ? "error" : "muted", selectorText(text.join("\n"))),
        0,
        0,
      );
    },
    description:
      "For Markdown discoveries supply only coverage and expectedRevision after validate_morris_documents. For legacy or managed drafts save peer requirements and decisions with property evidence. Each new requirement is a falsifiable MUST/MUST NOT/bounded obligation, each decision a consequential choice with rationale (not 'the user selected'). Supply the complete specification fields when drafting or incorporating an answer. For a coverage-only review, supply just coverage. Start with all applicable assessments, then send only those affected by changes to the brief, decisions, evidence, or plan. The operator freezes the specification in /spec-freeze.",
    executionMode: "sequential",
    parameters: specificationParameters,
    async execute(_call, params, _signal, _update, ctx) {
      const { expectedRevision, ...candidate } = params;
      const { record, saved } = await saveSpecification(
        ctx,
        expectedRevision,
        () => candidate,
        false,
        _signal,
      );
      const spec = saved.specification;
      const gaps = !spec
        ? []
        : scope.discovery === true
          ? specificationGaps(spec, saved.revision)
          : propertyGaps(spec, saved.revision);
      const [firstGap] = gaps;
      let message: string;
      if (scope.discovery !== true && (spec?.draft?.blockingQuestions.length ?? 0) > 0) {
        message = "Draft saved. Resolve the blocking questions with the operator.";
      } else if (firstGap !== undefined) {
        message =
          spec?.status === SpecStatus.Frozen
            ? `Draft saved. Reconcile the proposed beads or use /spec-reopen if the specification must change. Open item: ${firstGap}`
            : `Draft saved. Update the proposed beads as the work changes. Use evidence or ask one focused question. Open item: ${firstGap}`;
      } else if (spec?.status === SpecStatus.Frozen) {
        message =
          "Properties satisfied or accounted for against the frozen specification and current plan. Studio can offer execution review when the turn settles.";
      } else if (scope.discovery === true) {
        message =
          "Properties satisfied or accounted for. Update the proposed beads if the specification changed. Studio opens freeze review when both are ready.";
      } else {
        message =
          "Draft saved. The operator can inspect it with /morris-status spec and freeze it with /spec-freeze.";
      }

      const answered = record.specification?.exchange;
      const draft = spec?.draft;
      const decision =
        answered?.answer &&
        draft?.decisions.find(
          (entry) => isTrackedDecision(entry) && entry.id === answered.prompt.decisionId,
        );
      const nextStep =
        scope.discovery === true
          ? "Review the proposed work for freeze"
          : "/spec-freeze to review the specification";
      const recap =
        !answered?.answer || !draft
          ? undefined
          : [
              decision &&
              isTrackedDecision(decision) &&
              decision.disposition === DecisionDisposition.Resolved
                ? `Decision ${decision.id} · ${decision.decision}`
                : `Answer ${answered.prompt.decisionId} recorded · ${answered.answer.text}`,
              ...draft.requirements
                .filter(
                  (requirement) =>
                    record.specification?.draft?.requirements.find(
                      ({ id }) => id === requirement.id,
                    )?.acceptance !== requirement.acceptance,
                )
                .map(({ id, acceptance }) => `${id} acceptance · ${acceptance}`),
              `Next · ${draft.blockingQuestions[0] ?? firstGap ?? nextStep}`,
            ];

      return {
        content: [{ type: "text", text: message }],
        details: { gaps, recap },
      };
    },
  });

  async function reviewFreeze(ctx: ExtensionContext) {
    if (!ctx.isIdle()) {
      throw new Error("Wait for the lead turn to settle");
    }

    const record = await requireBinding(ctx);
    const review = prepareSpecificationFreeze(
      record,
      scope.discovery === true ? "discovery" : "managed",
    );
    if (review.kind === "gaps") {
      throw new Error(`Continue /morris before freezing: ${review.gaps.join(", ")}`);
    }

    if (review.kind === "blocked") {
      throw new Error(`Resolve the blocking questions and draft against ${scope.subject}`);
    }

    approvalPending(true);
    try {
      if (
        !(await reviewPlan(
          ctx,
          `Freeze specification for ${scope.label(record)}`,
          specificationPanel(review.specification, "summary"),
          "freeze spec",
          specificationPanel(review.specification, "evidence"),
          workspaceKeys,
        ))
      ) {
        return;
      }

      await checkCurrent(record, review.specification.acceptedRevision, ctx);
      db.change(scope.identity(record), (row) => {
        row.specification = freezeReviewedSpecification(review, row, new Date().toISOString());
      });
      presentation.refresh(ctx);
    } finally {
      approvalPending(false);
    }
    if (scope.discovery === true) {
      pi.sendMessage(
        {
          customType: frozenDiscoveryTurn,
          display: false,
          content:
            "The operator froze the Morris specification. Review the proposed beads and requirement links now. If the work breakdown changes, save current property assessments against it. Studio offers execution review when the frozen plan is ready.",
        },
        { triggerTurn: true },
      );
    } else {
      pi.sendUserMessage(
        "The operator froze the Morris specification. Draft its implementation graph. Link each task to requirement IDs and own only normalized worktree-relative paths. Wait for /plan-approve before editing.",
      );
    }
  }

  pi.registerCommand("spec-freeze", {
    description: "Freeze the reviewed Morris specification",
    handler: (_argument, ctx) => reviewFreeze(ctx),
  });
  return { ...presentation, checkReview, reviewFreeze };
}
