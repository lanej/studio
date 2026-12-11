import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { PublicationError } from "./contract.js";
import { ReviewRuleSchema } from "./review-model.js";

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
const levelTemplate = Type.Object(
  {
    limits: Type.Object(
      { opening: wordRange, paragraphMax: words, listItemMax: words, visible: words },
      { additionalProperties: false },
    ),
    visual: Type.Union([Type.Literal("required"), Type.Literal("optional")]),
    decision: Type.Boolean(),
    supporting: Type.Union([Type.Literal("gfm"), Type.Literal("marked-only")]),
    scanning: Type.Union([scanning, Type.Null()]),
  },
  { additionalProperties: false },
);
const levels = Type.Object(
  { brief: levelTemplate, focused: levelTemplate, consequential: levelTemplate },
  { additionalProperties: false },
);
export const ReviewIntakeContractSchema = Type.Object(
  {
    $schema: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    schemaVersion: Type.Literal(2),
    levels,
    rules: Type.Array(ReviewRuleSchema, { maxItems: 24 }),
  },
  { additionalProperties: false },
);
const legacyIntake = Type.Object({ schemaVersion: Type.Literal(1) });
type ReviewIntakeContract = Static<typeof ReviewIntakeContractSchema>;
export type ReviewTemplate = Static<typeof levelTemplate>;

export const reviewIntakePath = ".publisher/review-intake.json";
export const reviewIntakeMaxBytes = 16 * 1024;

const limits = { opening: { min: 6, max: 45 }, paragraphMax: 60, listItemMax: 32 };
const scan: Static<typeof scanning> = {
  pattern: "f-pattern",
  blocks: ["opening", "marked_prose"],
  leadWords: { min: 2, max: 8 },
};
export const defaultReviewTemplates: ReviewIntakeContract["levels"] = {
  brief: {
    limits: { ...limits, visible: 90 },
    visual: "optional",
    decision: false,
    supporting: "marked-only",
    scanning: null,
  },
  focused: {
    limits: { ...limits, visible: 220 },
    visual: "required",
    decision: false,
    supporting: "gfm",
    scanning: scan,
  },
  consequential: {
    limits: { ...limits, visible: 420 },
    visual: "required",
    decision: true,
    supporting: "gfm",
    scanning: scan,
  },
};

export function parseReviewIntakeContract(raw: string): ReviewIntakeContract | Static<typeof legacyIntake> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new PublicationError("review_policy", reviewIntakePath + " must contain valid JSON.");
  }
  if (Check(legacyIntake, value)) return value;
  if (!Check(ReviewIntakeContractSchema, value))
    throw new PublicationError(
      "review_policy",
      reviewIntakePath + " must match the version 2 review intake schema or the version 1 opt-in.",
    );
  for (const [level, { limits, scanning, decision }] of Object.entries(value.levels)) {
    if (limits.opening.min > Math.min(limits.opening.max, limits.visible))
      throw new PublicationError("review_policy", "Invalid opening word range for " + level + " reviews.");
    const leadMin = scanning === null ? 0 : scanning.leadWords.min + 1;
    const openingMin = scanning?.blocks.includes("opening") === true ? leadMin : 0;
    const markedMin = scanning?.blocks.includes("marked_prose") === true ? leadMin : 0;
    if (
      (scanning !== null && scanning.leadWords.min > scanning.leadWords.max) ||
      openingMin > limits.opening.max ||
      markedMin > Math.min(limits.paragraphMax, limits.listItemMax, limits.visible)
    )
      throw new PublicationError("review_policy", "Invalid F-pattern lead word range for " + level + " reviews.");
    const minimum = Math.max(limits.opening.min, openingMin) + (decision ? Math.max(1, markedMin) : 0);
    if (minimum > limits.visible)
      throw new PublicationError("review_policy", "The visible word limit is too small for " + level + " reviews.");
  }
  return value;
}
