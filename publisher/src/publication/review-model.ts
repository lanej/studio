import { Type, type Static } from "typebox";

const impact = Type.Enum({
  Behavior: "behavior",
  ConsumerContract: "consumer_contract",
  DurableState: "durable_state",
  Authority: "authority",
  Rollout: "rollout",
  Visual: "visual",
} as const);
const level = Type.Enum({ Brief: "brief", Focused: "focused", Consequential: "consequential" } as const);
const evidenceKind = Type.Enum({
  Example: "example",
  Compatibility: "compatibility",
  Recovery: "recovery",
  Boundary: "boundary_test",
  Runtime: "runtime_check",
  Screenshot: "screenshot",
  Diagram: "diagram",
} as const);
const id = Type.String({ pattern: "^[a-z][a-z0-9_-]{0,63}$" });
const text = Type.String({ minLength: 1, maxLength: 500, pattern: "\\S" });
const sha = Type.String({ pattern: "^[a-f0-9]{40}([a-f0-9]{24})?$" });

export const ReviewRuleSchema = Type.Object(
  {
    id,
    impact,
    pathPrefix: Type.Optional(text),
    minimum: level,
    evidence: Type.Array(evidenceKind, { maxItems: 7, uniqueItems: true }),
  },
  { additionalProperties: false },
);
export type ReviewRule = Static<typeof ReviewRuleSchema>;

const source = Type.Object(
  { side: Type.Union([Type.Literal("before"), Type.Literal("after")]), path: text, line: Type.Integer({ minimum: 1 }) },
  { additionalProperties: false },
);
const finding = Type.Union([
  Type.Object(
    {
      id,
      impact,
      status: Type.Literal("observed"),
      consequence: text,
      reach: Type.Enum({ Local: "local", Boundary: "cross_boundary", Recovery: "hard_to_reverse" } as const),
      question: Type.Optional(text),
      sources: Type.Array(source, { minItems: 1, maxItems: 6 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      id,
      impact,
      status: Type.Literal("inferred"),
      consequence: text,
      question: text,
      sources: Type.Array(source, { minItems: 1, maxItems: 6 }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { id, impact, status: Type.Literal("unknown"), question: text, sources: Type.Array(source, { maxItems: 6 }) },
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
  return !/[\\\p{Cc}]/u.test(value) && value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function inScope(path: string, prefix: string) {
  return path === prefix || path.startsWith(prefix + "/");
}

const profile = {
  brief: "One opening paragraph. Include evidence only where it answers a reviewer question.",
  focused:
    "Open with the outcome and why it matters. Add a short paragraph or section for each distinct review question.",
  consequential:
    "Open with the outcome and decision. Keep compatibility, recovery and other consequential evidence beside the claims it supports.",
} as const;

const builtin = {
  behavior: [],
  consumer_contract: ["compatibility"],
  durable_state: ["compatibility", "recovery"],
  authority: ["boundary_test"],
  rollout: ["runtime_check"],
  visual: ["screenshot"],
} as const;

export function resolveReviewPlan(assessment: ReviewAssessment, rules: ReviewRule[], changedPaths: string[]) {
  const reasons: { finding: string; rule: string; level: Static<typeof level> }[] = [];
  const evidence = new Map<Static<typeof evidenceKind>, Set<string>>();
  const unresolved: { finding: string; question: string }[] = [];
  const addEvidence = (kind: Static<typeof evidenceKind>, id: string) => {
    const ids = evidence.get(kind) ?? new Set<string>();
    ids.add(id);
    evidence.set(kind, ids);
  };
  for (const item of assessment.findings) {
    if (item.question !== undefined) unresolved.push({ finding: item.id, question: item.question });
    if (item.status === "observed") {
      const level =
        item.reach === "hard_to_reverse"
          ? "consequential"
          : item.reach === "cross_boundary" || item.question !== undefined
            ? "focused"
            : "brief";
      reasons.push({ finding: item.id, rule: "builtin." + item.reach, level });
      for (const kind of builtin[item.impact]) addEvidence(kind, item.id);
    } else {
      reasons.push({ finding: item.id, rule: "builtin.unresolved", level: "focused" });
    }
    for (const rule of rules) {
      const prefix = rule.pathPrefix;
      if (
        rule.impact !== item.impact ||
        (prefix !== undefined &&
          (!changedPaths.some((path) => inScope(path, prefix)) ||
            !item.sources.some(({ path }) => inScope(path, prefix))))
      )
        continue;
      reasons.push({ finding: item.id, rule: "repository." + rule.id, level: rule.minimum });
      for (const kind of rule.evidence) addEvidence(kind, item.id);
    }
  }
  const selected: Static<typeof level> = reasons.some(({ level }) => level === "consequential")
    ? "consequential"
    : reasons.some(({ level }) => level === "focused")
      ? "focused"
      : "brief";
  return {
    kind: "review_plan" as const,
    revision: assessment.revision,
    level: selected,
    status: assessment.findings.every(({ status }) => status === "observed") ? "assessed" : "provisional",
    verification: { citations: "checked_against_git", claimsAndCoverage: "caller_assessed" },
    proseFirst: true,
    guidance: profile[selected],
    reasons,
    findings: assessment.findings,
    evidenceNeeded: [...evidence].map(([kind, ids]) => ({ kind, findings: [...ids] })),
    unresolved,
  };
}
