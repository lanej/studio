import { Type, type Static } from "typebox";
import type { TriggeredEvidenceContract } from "./evidence-paths.js";
import {
  defaultReviewPolicy,
  reviewEvidence,
  reviewId,
  reviewImpact,
  reviewReach,
  reviewText,
  type ReviewBoundary,
  type ReviewEvidenceByImpact,
  type ReviewLevel,
  type ReviewRule,
} from "./review-definition.js";

const sha = Type.String({ pattern: "^[a-f0-9]{40}([a-f0-9]{24})?$" });
const source = Type.Object(
  {
    side: Type.Union([Type.Literal("before"), Type.Literal("after")]),
    path: reviewText,
    line: Type.Integer({ minimum: 1 }),
  },
  { additionalProperties: false },
);
const findings = {
  id: reviewId,
  impact: reviewImpact,
};
const finding = Type.Union([
  Type.Object(
    {
      ...findings,
      status: Type.Literal("observed"),
      consequence: reviewText,
      reach: reviewReach,
      question: Type.Optional(reviewText),
      sources: Type.Array(source, { minItems: 1, maxItems: 6 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...findings,
      status: Type.Literal("inferred"),
      consequence: reviewText,
      question: reviewText,
      sources: Type.Array(source, { minItems: 1, maxItems: 6 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...findings,
      status: Type.Literal("unknown"),
      question: reviewText,
      sources: Type.Array(source, { maxItems: 6 }),
    },
    { additionalProperties: false },
  ),
]);

export const ReviewRevisionSchema = Type.Object(
  { base: sha, head: sha, diffBase: sha, policyDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }) },
  { additionalProperties: false },
);

export type ReviewRevision = Static<typeof ReviewRevisionSchema>;

export const ReviewAssessmentSchema = Type.Object(
  { revision: ReviewRevisionSchema, findings: Type.Array(finding, { minItems: 1, maxItems: 24 }) },
  { additionalProperties: false },
);

export type ReviewAssessment = Static<typeof ReviewAssessmentSchema>;

export function repositoryPath(value: string): boolean {
  return (
    !/[\\\p{Cc}]/u.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function inScope(path: string, prefix: string) {
  return path === prefix || path.startsWith(prefix + "/");
}

function matchesBoundary(
  when: ReviewBoundary["when"],
  finding: ReviewAssessment["findings"][number],
) {
  return (
    (when.status === undefined || when.status.includes(finding.status)) &&
    (when.impact === undefined || when.impact.includes(finding.impact)) &&
    (when.reach === undefined ||
      (finding.status === "observed" && when.reach.includes(finding.reach))) &&
    (when.hasQuestion === undefined || when.hasQuestion === (finding.question !== undefined))
  );
}

export function resolveReviewPlan(
  assessment: ReviewAssessment,
  rules: ReviewRule[],
  changedPaths: string[],
  {
    levels,
    observedEvidence,
  }: { levels: ReviewLevel[]; observedEvidence: ReviewEvidenceByImpact } = defaultReviewPolicy,
  evidenceContracts: TriggeredEvidenceContract[] = [],
) {
  const order = new Map(levels.map((level, rank) => [level.id, { level, rank }]));
  const boundaries = levels
    .map((level, rank) => level.boundaries.map((boundary) => ({ level, rank, boundary })))
    .reverse()
    .flat();
  const reasons: { finding: string; rule: string; level: string }[] = [];
  let selected = levels[0];
  let selectedRank = 0;
  const recordReason = (finding: string, rule: string, level: ReviewLevel, rank: number) => {
    reasons.push({ finding, rule, level: level.id });
    if (rank > selectedRank) {
      selected = level;
      selectedRank = rank;
    }
  };
  const evidence = new Map<Static<typeof reviewEvidence>, Set<string>>();
  const unresolved: { finding: string; question: string }[] = [];
  const addEvidence = (kind: Static<typeof reviewEvidence>, id: string) => {
    const ids = evidence.get(kind) ?? new Set<string>();
    ids.add(id);
    evidence.set(kind, ids);
  };
  for (const item of assessment.findings) {
    if (item.question !== undefined) {
      unresolved.push({ finding: item.id, question: item.question });
    }

    const match = boundaries.find(({ boundary }) => matchesBoundary(boundary.when, item));
    if (match === undefined) {
      throw new Error("The review policy needs an unconditional boundary.");
    }

    recordReason(item.id, match.boundary.id, match.level, match.rank);
    if (item.status === "observed") {
      for (const kind of observedEvidence[item.impact] ?? []) {
        addEvidence(kind, item.id);
      }
    }

    for (const rule of rules) {
      const prefix = rule.pathPrefix;
      if (
        rule.impact !== item.impact ||
        (prefix !== undefined &&
          (!changedPaths.some((path) => inScope(path, prefix)) ||
            !item.sources.some(({ path }) => inScope(path, prefix))))
      ) {
        continue;
      }

      const minimum = order.get(rule.minimum);
      if (minimum === undefined) {
        throw new Error("Review rule names an unknown level: " + rule.minimum);
      }

      recordReason(item.id, "repository." + rule.id, minimum.level, minimum.rank);
      for (const kind of rule.evidence) {
        addEvidence(kind, item.id);
      }
    }
  }
  if (selected === undefined) {
    throw new Error("The review policy needs at least one level.");
  }

  return {
    kind: "review_plan" as const,
    revision: assessment.revision,
    level: selected.id,
    levelName: selected.name,
    reviewTemplate: selected.schema,
    status: assessment.findings.every(({ status }) => status === "observed")
      ? "assessed"
      : "provisional",
    verification: { citations: "checked_against_git", claimsAndCoverage: "caller_assessed" },
    proseFirst: true,
    guidance:
      "Use the selected description template to state the outcome and answer the review questions.",
    reasons,
    findings: assessment.findings,
    evidenceContracts,
    evidenceNeeded: [...evidence].map(([kind, ids]) => ({ kind, findings: [...ids] })),
    unresolved,
  };
}
