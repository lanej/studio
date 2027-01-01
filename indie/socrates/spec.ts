import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  decisionId,
  deliveryPolicySchema,
  deliveryPolicyText,
  draftDeliveryPolicy,
} from "./delivery-policy.ts";

export {
  deliveryPolicySchema,
  draftDeliveryPolicy,
  type DeliveryPolicy,
} from "./delivery-policy.ts";
import { checkDecisionOptions, decisionFields, optionSchema } from "../decision/model.ts";
import { questionEvidence } from "./evidence.ts";
import {
  coverageBasisCurrent,
  coverageProperties,
  savedCoverageSchema,
  coverageSchema,
  draftCoverage,
  mergeCoverage,
} from "./assessment.ts";

export enum SpecStatus {
  Interrogating = "interrogating",
  Frozen = "frozen",
}

export enum DecisionDisposition {
  Open = "open",
  Resolved = "resolved",
  AcceptedUncertainty = "accepted-uncertainty",
  Superseded = "superseded",
}

/** Semantic authoring rules for new sessions. Historic approved specifications remain readable. */
export const authoringContract = "obligations-v1" as const;

const normative = /\bMUST(?:\s+NOT)?\b/iu;
const placeholderAcceptance =
  /^(?:check|verify|test)(?:\s+(?:it(?:\s+works)?|this(?:\s+works)?|that\s+it\s+works|the\s+change|the\s+outcome))?[.!]?$/iu;
const processDecision =
  /^(?:(?:observed|measured):|(?:decided:\s*)?(?:the\s+)?(?:user|operator|agent|assistant|socrates)\s+(?:selected|chose|picked)\b)/iu;
const morrisNarration = /^(?:decided:\s*)?(?:the\s+)?morris\s+(?:selected|chose|picked)\b/iu;
const selectionOnlyEvidence = /^(?:the\s+)?(?:user|operator)\s+(?:selected|chose|picked)\b/iu;

/** A syntactic safeguard, not a substitute for semantic critique of actual falsifiability. */
export function authoringGaps(draft: LeadSpecification["draft"]): string[] {
  if (draft === null) {
    return [];
  }

  const gaps: string[] = [];
  for (const requirement of draft.requirements) {
    if (!normative.test(requirement.outcome)) {
      gaps.push(`${requirement.id}: state a scoped MUST, MUST NOT, or bounded MUST property`);
    }

    if (placeholderAcceptance.test(requirement.acceptance)) {
      gaps.push(
        `${requirement.id}: replace generic verification language with an observable pass/fail case`,
      );
    }
  }
  for (const decision of draft.decisions) {
    const id = "id" in decision ? decision.id : "Decision";
    if (processDecision.test(decision.decision)) {
      gaps.push(
        `${id}: record a consequential choice and rationale, not an observation or who selected an option`,
      );
    }

    if (selectionOnlyEvidence.test(decision.evidence)) {
      gaps.push(
        `${id}: record substantive rationale or evidence, not just the option the operator selected`,
      );
    }
  }
  return gaps;
}

const text = z.string().trim().min(1).max(2000);
const requirementId = z.string().regex(/^R[1-9]\d*$/u);
const legacyDecision = z.strictObject({
  decision: text,
  basis: z.enum(["observed", "decided", "assumed"]),
  evidence: text,
});
const decision = legacyDecision.extend({
  id: decisionId,
  disposition: z.enum(DecisionDisposition),
  uncertainty: text,
  supersedes: decisionId.optional(),
});

const draftFields = {
  objective: text,
  scope: z.array(text).min(1).max(20),
  requirements: z
    .array(
      z.strictObject({
        id: requirementId,
        outcome: text,
        acceptance: text,
      }),
    )
    .min(1)
    .max(20)
    .refine(
      (entries) => new Set(entries.map(({ id }) => id)).size === entries.length,
      "Requirement IDs must be unique",
    ),
  blockingQuestions: z.array(text).max(12),
};
const legacyDraft = z.strictObject({
  ...draftFields,
  decisions: z.array(legacyDecision).max(20),
});
export const specDraft = z
  .strictObject({
    ...draftFields,
    decisions: z.array(decision),
    coverage: savedCoverageSchema.optional(),
    deliveryPolicy: deliveryPolicySchema.optional(),
  })
  .superRefine((value, ctx) => {
    const decisions = new Map(value.decisions.map((entry) => [entry.id, entry]));
    const replacements = value.decisions.flatMap((entry) =>
      entry.supersedes === undefined ? [] : [entry.supersedes],
    );
    if (
      decisions.size !== value.decisions.length ||
      new Set(replacements).size !== replacements.length ||
      value.decisions.some(
        (entry) =>
          (entry.disposition === DecisionDisposition.Superseded &&
            !replacements.includes(entry.id)) ||
          (entry.supersedes !== undefined &&
            (Number(entry.id.slice(1)) <= Number(entry.supersedes.slice(1)) ||
              decisions.get(entry.supersedes)?.disposition !== DecisionDisposition.Superseded)),
      )
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Use unique decision IDs and link superseded decisions to their successors",
      });
    }
  });

/** Every writable draft includes a complete assessment; specRecord also reads historical formats. */
export const assessedSpecDraft = specDraft.safeExtend({
  coverage: coverageSchema,
});

const draftUpdate = specDraft.safeExtend({ coverage: savedCoverageSchema });
const coverageOnly = z.strictObject({
  coverage: z.strictObject({
    ...savedCoverageSchema.shape,
    domains: savedCoverageSchema.shape.domains.optional(),
  }),
});

/** The tool accepts a delta. Storage, freeze and handoff always see the complete draft. */
export function applyDraftUpdate(
  spec: LeadSpecification,
  revision: string,
  input: unknown,
  preserveFocus = false,
): z.infer<typeof assessedSpecDraft> {
  const review = coverageOnly.safeParse(input);
  const saved = draftCoverage(spec.draft);
  if (review.success && review.data.coverage.domains) {
    const domains = review.data.coverage.domains;
    if (saved?.domains.some((domain) => !domains.includes(domain)) === true) {
      throw new Error("Supply the revised specification when removing a property domain");
    }
  }

  const draft = draftUpdate.parse(
    review.success
      ? {
          ...spec.draft,
          coverage: {
            ...review.data.coverage,
            domains: review.data.coverage.domains ?? saved?.domains,
          },
        }
      : input,
  );
  if (spec.authoringContract === authoringContract && !review.success) {
    const gaps = authoringGaps(draft);
    if (gaps.length > 0) {
      throw new Error(`Correct requirement/decision authoring: ${gaps.join("; ")}`);
    }
  }

  requireAnswerInDraft(spec, draft);
  const baseline = coverageBasisCurrent(spec, revision) ? spec.draft : null;
  const coverage = mergeCoverage(baseline, draft);
  const previousFocus = (preserveFocus ? saved : draftCoverage(baseline))?.focus;
  if (
    (review.success || preserveFocus) &&
    coverage.focus === undefined &&
    previousFocus !== undefined &&
    coverage.assessments.some(({ propertyId }) => propertyId === previousFocus)
  ) {
    coverage.focus = previousFocus;
  }

  return { ...draft, coverage };
}

export function requireAnswerInDraft(
  spec: LeadSpecification,
  draft: z.infer<typeof specDraft>,
): void {
  if (spec.exchange?.answer) {
    const id = spec.exchange.prompt.decisionId;
    const prior = trackedDecision(spec.draft, id);
    const updated = draft.decisions.find((entry) => entry.id === id);
    if (
      !updated ||
      (updated.disposition === prior?.disposition &&
        updated.evidence === prior.evidence &&
        updated.uncertainty === prior.uncertainty)
    ) {
      throw new Error(
        `Incorporate the recorded answer in decision ${id}'s evidence, uncertainty, or disposition before saving`,
      );
    }
  }
}

export const decisionWithEvidence = z
  .strictObject({
    ...decisionFields,
    evidence: questionEvidence,
    options: z.array(optionSchema.extend({ evidence: questionEvidence })).max(4),
  })
  .superRefine(checkDecisionOptions);
export const specQuestion = decisionWithEvidence.safeExtend({ decisionId });

export type SpecQuestion = z.infer<typeof specQuestion>;

/** Keep delivered guidance available across sessions and transcript compaction until incorporated. */
export const reviewInput = z.object({
  timestamp: z.number(),
  content: z.union([
    z.string(),
    z.array(
      z.discriminatedUnion("type", [
        z.object({ type: z.literal("text"), text: z.string() }),
        z.object({
          type: z.literal("image"),
          mimeType: z.string(),
          data: z.string(),
        }),
      ]),
    ),
  ]),
});

export type ReviewInput = z.infer<typeof reviewInput>;

export const specRecord = z.strictObject({
  markdown: z.strictObject({ spec: z.string(), plan: z.string().optional() }).optional(),
  status: z.enum(SpecStatus),
  authoringContract: z.literal(authoringContract).optional(),
  version: z.number().int().positive(),
  draft: z.union([specDraft, legacyDraft]).nullable(),
  exchange: z
    .strictObject({
      prompt: specQuestion,
      answer: z
        .strictObject({
          text,
          kind: z.enum(["option", "custom"]),
        })
        .optional(),
    })
    .optional(),
  acceptedRevision: z.string(),
  approvalAt: z.string().optional(),
  pendingReview: z
    .strictObject({
      id: z.uuid(),
      cause: z.enum(["input", "plan", "input-and-plan"]),
      inputs: z.array(reviewInput).optional(),
      missingInput: z.literal(true).optional(),
    })
    .optional(),
  coverageRevision: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
});

export type LeadSpecification = z.infer<typeof specRecord>;

function trackedDecision(
  draft: LeadSpecification["draft"],
  id: string | undefined,
): z.infer<typeof decision> | undefined {
  for (const entry of draft?.decisions ?? []) {
    if (isTrackedDecision(entry) && entry.id === id) {
      return entry;
    }
  }
  return undefined;
}

function deliveryDecision(draft: LeadSpecification["draft"]) {
  return trackedDecision(draft, draftDeliveryPolicy(draft)?.decisionId);
}

function resolvedDeliveryDecision(entry: z.infer<typeof decision> | undefined): boolean {
  return entry?.disposition === DecisionDisposition.Resolved && entry.basis !== "assumed";
}

/** A PR rule is settled only when its recorded decision has an evidenced outcome. */
export function hasSettledDeliveryPolicy(draft: LeadSpecification["draft"]): boolean {
  return resolvedDeliveryDecision(deliveryDecision(draft));
}

/** Remaining decisions and evidence that prevent freezing a daily-driver specification. */
export function specificationGaps(
  spec: LeadSpecification,
  currentRevision: string | null,
): string[] {
  const draft = spec.draft;
  if (draft === null) {
    return ["Draft the specification"];
  }

  const gaps: string[] = [];
  if (spec.authoringContract === authoringContract) {
    gaps.push(...authoringGaps(draft));
  }

  if (spec.acceptedRevision !== currentRevision) {
    gaps.push("Refresh the specification against the current brief");
  }

  if (!specDraft.safeParse(draft).success) {
    gaps.push("Review the saved decisions in the current specification format");
  }

  if (spec.exchange) {
    gaps.push(
      !spec.exchange.answer ? "Answer the pending question" : "Incorporate the recorded answer",
    );
  }

  const policy = draftDeliveryPolicy(draft);
  if (!policy) {
    gaps.push("Settle which beads produce pull requests and who may merge them");
  } else if (!hasSettledDeliveryPolicy(draft)) {
    gaps.push(
      `Record the PR production rules in resolved decision ${policy.decisionId} with repository evidence or an operator decision`,
    );
  }

  gaps.push(...draft.blockingQuestions);
  for (const decision of draft.decisions) {
    if (isTrackedDecision(decision) && decision.disposition === DecisionDisposition.Open) {
      gaps.push(`Resolve decision ${decision.id}`);
    }
  }
  return [...gaps, ...propertyGaps(spec, currentRevision)];
}

export function propertyGaps(spec: LeadSpecification, currentRevision: string | null): string[] {
  const gaps: string[] = [];
  if (draftCoverage(spec.draft) !== undefined && !coverageBasisCurrent(spec, currentRevision)) {
    gaps.push("Reassess properties against the current specification and plan with /morris");
  }

  if (spec.pendingReview) {
    gaps.push("Review recent changes with /morris and update any affected property assessments");
  }

  for (const property of coverageProperties(spec.draft)) {
    if (property.status !== "satisfied" && property.status !== "not-applicable") {
      gaps.push(`${property.label} · ${property.status}`);
    }
  }
  return gaps;
}

type SpecificationTextRow =
  | string
  | { heading: string }
  | { text: string; bullet: string; id?: string | undefined; kind?: "requirement" };

type SpecificationSurface = "indie" | "legacy-beads";

export function propertyAssessmentLines(
  spec: LeadSpecification,
  revision: string | null,
): string[] {
  const coverage = draftCoverage(spec.draft);
  const properties = coverageProperties(spec.draft);

  return [
    ...(properties.some(({ recorded }) => recorded) && !coverageBasisCurrent(spec, revision)
      ? [
          "Needs review · Reassess the saved evidence against the current brief, specification, plan, and answers.",
        ]
      : []),
    ...(!spec.pendingReview ? [] : ["Recent changes are pending review."]),
    ...properties.map(
      ({ label, status, reason, nextAction }) =>
        `${label} · ${status} · ${reason}${nextAction === undefined ? "" : `\nNext action · ${nextAction}`}`,
    ),
    ...(coverage?.focus === undefined
      ? []
      : [
          `Saved focus · ${properties.find(({ id }) => id === coverage.focus)?.label ?? coverage.focus}`,
        ]),
  ];
}

export function specificationTextRows(
  spec: LeadSpecification,
  surface: SpecificationSurface = "indie",
): SpecificationTextRow[] {
  const draft = spec.draft;
  if (draft === null) {
    return [
      "No specification drafted yet.",
      "",
      { heading: "Open properties" },
      ...coverageProperties(null).map(({ label, reason }) => `${label} · open · ${reason}`),
    ];
  }

  const policy = draftDeliveryPolicy(draft);

  return [
    `${surface === "legacy-beads" ? "Socrates" : "Morris"} v${String(spec.version)} · ${spec.status}`,
    "",
    draft.objective,
    "",
    { heading: "Scope" },
    ...draft.scope.map((text) => ({ text, bullet: text })),
    "",
    { heading: "Requirements" },
    ...draft.requirements.map((requirement) => ({
      kind: "requirement" as const,
      id: requirement.id,
      bullet: requirement.outcome,
      text: `${requirement.id} · ${requirement.outcome}\nAcceptance · ${requirement.acceptance}`,
    })),
    "",
    { heading: "Decisions" },
    ...draft.decisions.map((entry) => {
      const basis = `${entry.decision} · ${entry.basis}: ${entry.evidence}`;
      if (!isTrackedDecision(entry)) {
        return { text: basis, bullet: entry.decision };
      }

      const history = entry.supersedes === undefined ? "" : ` · Supersedes ${entry.supersedes}`;

      return {
        id:
          entry.disposition === DecisionDisposition.Resolved
            ? entry.id
            : `${entry.id} · ${entry.disposition.replaceAll("-", " ")}`,
        bullet: entry.decision,
        text: `${entry.id} · ${entry.disposition} · ${basis}\nUncertainty · ${entry.uncertainty}${history}`,
      };
    }),
    "",
    ...(!policy ? [] : [{ heading: "Pull request policy" }, deliveryPolicyText(policy), ""]),
    { heading: "Property assessments" },
    ...propertyAssessmentLines(spec, spec.acceptedRevision),
    "",
    ...(!spec.exchange
      ? []
      : [
          `Question · ${spec.exchange.prompt.decisionId} · ${spec.exchange.prompt.question}`,
          ...(!spec.exchange.answer ? [] : [`Operator answer · ${spec.exchange.answer.text}`]),
          "",
        ]),
    ...(draft.blockingQuestions.length > 0
      ? [{ heading: "Open questions" }, ...draft.blockingQuestions]
      : []),
  ];
}

export function specText(spec: LeadSpecification, surface: SpecificationSurface = "indie"): string {
  return specificationTextRows(spec, surface)
    .map((row) => (typeof row === "string" ? row : "heading" in row ? row.heading : row.text))
    .join("\n");
}

export function isTrackedDecision(
  entry: z.infer<typeof legacyDecision>,
): entry is z.infer<typeof decision> {
  return "id" in entry;
}

export function preserveDecisions(
  previous: LeadSpecification["draft"],
  next: z.infer<typeof specDraft>,
): void {
  // A settled decision from before the rename cannot be rewritten, even when superseded.
  // Enforce the new name only when the agent or document editor authors a decision.
  for (const entry of next.decisions) {
    if (!morrisNarration.test(entry.decision)) {
      continue;
    }

    const prior = trackedDecision(previous, entry.id);
    if (
      !prior ||
      (prior.disposition === DecisionDisposition.Open && !isDeepStrictEqual(prior, entry))
    ) {
      throw new Error(
        `${entry.id}: record a consequential choice and rationale, not who selected an option`,
      );
    }
  }
  const priorPolicy = draftDeliveryPolicy(previous);
  if (priorPolicy && !isDeepStrictEqual(priorPolicy, next.deliveryPolicy)) {
    const prior = deliveryDecision(previous);
    if (resolvedDeliveryDecision(prior) || prior?.disposition === DecisionDisposition.Superseded) {
      const successor = deliveryDecision(next);
      let ancestor = successor?.supersedes;
      while (ancestor !== undefined && ancestor !== priorPolicy.decisionId) {
        ancestor = next.decisions.find((item) => item.id === ancestor)?.supersedes;
      }
      if (ancestor !== priorPolicy.decisionId || !resolvedDeliveryDecision(successor)) {
        throw new Error(
          `Supersede delivery decision ${priorPolicy.decisionId} with an evidenced, resolved decision before changing its PR production rules`,
        );
      }
    }
  }

  for (const entry of previous?.decisions ?? []) {
    if (!isTrackedDecision(entry)) {
      continue;
    }

    const updated = next.decisions.find(({ id }) => id === entry.id);
    if (!updated) {
      throw new Error(`Retain decision ${entry.id} in the record`);
    }

    if (entry.disposition === DecisionDisposition.Open) {
      continue;
    }

    const allowed =
      entry.disposition === DecisionDisposition.Superseded
        ? [entry.disposition]
        : [entry.disposition, DecisionDisposition.Superseded];
    if (
      !allowed.includes(updated.disposition) ||
      updated.decision !== entry.decision ||
      updated.basis !== entry.basis ||
      updated.evidence !== entry.evidence ||
      updated.uncertainty !== entry.uncertainty ||
      updated.supersedes !== entry.supersedes
    ) {
      throw new Error(`Preserve settled decision ${entry.id} and link a successor if it changed`);
    }
  }
}

export function linkedRequirements(
  ids: readonly string[],
  specification: LeadSpecification | undefined,
): { id: string; outcome: string; acceptance?: string }[] {
  return ids.map((id) => {
    const requirement = specification?.draft?.requirements.find((entry) => entry.id === id);

    return requirement === undefined
      ? { id, outcome: "Definition unavailable in the saved specification" }
      : requirement;
  });
}
