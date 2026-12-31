import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import shipped from "./default-review-intake.json" with { type: "json" };

export const reviewImpact = Type.Enum({
  Behavior: "behavior",
  ConsumerContract: "consumer_contract",
  DurableState: "durable_state",
  Authority: "authority",
  Rollout: "rollout",
  Visual: "visual",
} as const);
export const reviewReach = Type.Enum({
  Local: "local",
  Boundary: "cross_boundary",
  Recovery: "hard_to_reverse",
} as const);
export const reviewEvidence = Type.Enum({
  Example: "example",
  Compatibility: "compatibility",
  Recovery: "recovery",
  Boundary: "boundary_test",
  Runtime: "runtime_check",
  Screenshot: "screenshot",
  Diagram: "diagram",
} as const);
export const reviewId = Type.String({ pattern: "^[a-z][a-z0-9_-]{0,63}$" });
export const reviewText = Type.String({ minLength: 1, maxLength: 500, pattern: "\\S" });

const ruleFields = {
  id: reviewId,
  impact: reviewImpact,
  pathPrefix: Type.Optional(reviewText),
};
const ruleEvidence = Type.Array(reviewEvidence, { maxItems: 7, uniqueItems: true });
export const LegacyReviewRuleSchema = Type.Object(
  {
    ...ruleFields,
    minimum: Type.Enum({ Brief: "brief", Focused: "focused", Consequential: "consequential" } as const),
    evidence: ruleEvidence,
  },
  { additionalProperties: false },
);
const ruleSchema = Type.Object(
  { ...ruleFields, minimum: reviewId, evidence: ruleEvidence },
  { additionalProperties: false },
);
export type ReviewRule = Static<typeof ruleSchema>;

const words = Type.Integer({ minimum: 1, maximum: 4096 });
const wordRange = Type.Object({ min: words, max: words }, { additionalProperties: false });
const scanBlock = Type.Union([Type.Literal("opening"), Type.Literal("marked_prose")]);
const scanning = Type.Object(
  {
    pattern: Type.Literal("f-pattern"),
    blocks: Type.Array(scanBlock, { minItems: 1, maxItems: 2, uniqueItems: true }),
    leadWords: wordRange,
  },
  { additionalProperties: false },
);
const templateFields = {
  limits: Type.Object(
    { opening: wordRange, paragraphMax: words, listItemMax: words, visible: words },
    { additionalProperties: false },
  ),
  visual: Type.Union([Type.Literal("required"), Type.Literal("optional")]),
  decision: Type.Boolean(),
  supporting: Type.Union([Type.Literal("gfm"), Type.Literal("marked-only")]),
  scanning: Type.Union([scanning, Type.Null()]),
};
export const LegacyReviewTemplateSchema = Type.Object(templateFields, { additionalProperties: false });
const singleLine = Type.String({ minLength: 1, maxLength: 100, pattern: "^[^\\r\\n]*\\S[^\\r\\n]*$" });
const section = Type.Object(
  {
    id: reviewId,
    name: singleLine,
    format: Type.Union([Type.Literal("prose"), Type.Literal("table"), Type.Literal("prose-or-table")]),
  },
  { additionalProperties: false },
);
const description = Type.Object(
  {
    ...templateFields,
    limits: Type.Object(
      { ...templateFields.limits.properties, visibleMin: Type.Optional(words) },
      { additionalProperties: false },
    ),
    sections: Type.Array(section, { maxItems: 8 }),
  },
  { additionalProperties: false },
);
const status = Type.Union([Type.Literal("observed"), Type.Literal("inferred"), Type.Literal("unknown")]);
const boundary = Type.Object(
  {
    id: Type.String({ pattern: "^[a-z][a-z0-9_.-]{0,63}$" }),
    when: Type.Object(
      {
        status: Type.Optional(Type.Array(status, { minItems: 1, maxItems: 3, uniqueItems: true })),
        reach: Type.Optional(Type.Array(reviewReach, { minItems: 1, maxItems: 3, uniqueItems: true })),
        impact: Type.Optional(Type.Array(reviewImpact, { minItems: 1, maxItems: 6, uniqueItems: true })),
        hasQuestion: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
const reviewLevel = Type.Object(
  { id: reviewId, name: singleLine, boundaries: Type.Array(boundary, { maxItems: 8 }), schema: description },
  { additionalProperties: false },
);
const evidenceContract = Type.Object(
  {
    id: reviewId,
    paths: Type.Array(reviewText, { minItems: 1, maxItems: 32, uniqueItems: true }),
    kind: Type.Union([
      Type.Literal("ui"),
      Type.Literal("ui-comparison"),
      Type.Literal("tui"),
      Type.Literal("performance"),
    ]),
  },
  { additionalProperties: false },
);
export type EvidenceContract = Static<typeof evidenceContract>;

export const ReviewIntakeContractSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    schemaVersion: Type.Literal(3),
    levels: Type.Array(reviewLevel, { minItems: 1, maxItems: 8 }),
    rules: Type.Array(ruleSchema, { maxItems: 24 }),
    observedEvidence: Type.Partial(Type.Record(reviewImpact, ruleEvidence), { additionalProperties: false }),
    evidenceContracts: Type.Optional(Type.Array(evidenceContract, { maxItems: 24 })),
  },
  { additionalProperties: false },
);
export type ReviewLevel = Static<typeof reviewLevel>;
export type ReviewBoundary = Static<typeof boundary>;
export type ReviewTemplate = Static<typeof description>;
export type ReviewEvidenceByImpact = Static<typeof ReviewIntakeContractSchema>["observedEvidence"];

const defaults: unknown = shipped;
if (!Check(ReviewIntakeContractSchema, defaults)) throw new Error("Invalid shipped review intake default.");
export const defaultReviewPolicy = defaults;
