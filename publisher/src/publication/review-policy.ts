import { Type, type Static } from "typebox";
import { Check } from "typebox/value";
import { PublicationError } from "./contract.js";
import { evidenceProgram, validateEvidenceProgram } from "./evidence-definition.js";
import { supportedEvidenceGlob } from "./evidence-paths.js";
import {
  defaultReviewPolicy,
  LegacyReviewRuleSchema,
  LegacyReviewTemplateSchema,
  ReviewIntakeContractSchema,
  type ReviewLevel,
  type ReviewTemplate,
} from "./review-definition.js";

const legacyIntake = Type.Object({ schemaVersion: Type.Literal(1) });
export const ReviewIntakeV2Schema = Type.Object(
  {
    $schema: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
    schemaVersion: Type.Literal(2),
    levels: Type.Object(
      {
        brief: LegacyReviewTemplateSchema,
        focused: LegacyReviewTemplateSchema,
        consequential: LegacyReviewTemplateSchema,
      },
      { additionalProperties: false },
    ),
    rules: Type.Array(LegacyReviewRuleSchema, { maxItems: 24 }),
  },
  { additionalProperties: false },
);

type ReviewIntakeContract =
  | Static<typeof legacyIntake>
  | Static<typeof ReviewIntakeV2Schema>
  | Static<typeof ReviewIntakeContractSchema>;

export const reviewIntakePath = ".publisher/review-intake.json";
export const reviewIntakeMaxBytes = 16 * 1024;

export function effectiveReviewLevels(contract?: ReviewIntakeContract): ReviewLevel[] {
  if (contract?.schemaVersion === 3) {
    return contract.levels;
  }

  if (contract?.schemaVersion !== 2) {
    return defaultReviewPolicy.levels;
  }

  const templates = new Map(Object.entries(contract.levels));

  return defaultReviewPolicy.levels.flatMap((level) => {
    const template = templates.get(level.id);

    return template === undefined
      ? []
      : [{ ...level, schema: { ...level.schema, ...template, sections: [] } }];
  });
}

function validateLevels(levels: ReviewLevel[]) {
  const ids = new Set(levels.map(({ id }) => id));
  if (
    ids.size !== levels.length ||
    new Set(levels.map(({ name }) => name.trim().toLowerCase())).size !== levels.length
  ) {
    throw new PublicationError("review_policy", "Use unique review level IDs and names.");
  }

  const boundaries = levels.flatMap((level) =>
    level.boundaries.map((boundary) => ({ level, boundary })),
  );
  const fallbacks = boundaries.filter(({ boundary }) => Object.keys(boundary.when).length === 0);
  if (fallbacks.length !== 1 || fallbacks[0]?.level !== levels[0]) {
    throw new PublicationError(
      "review_policy",
      "Put one unconditional boundary in the first review level.",
    );
  }

  if (new Set(boundaries.map(({ boundary }) => boundary.id)).size !== boundaries.length) {
    throw new PublicationError("review_policy", "Use unique review boundary IDs.");
  }

  for (const {
    boundary: { when },
  } of boundaries) {
    if (
      (when.reach !== undefined || when.hasQuestion === false) &&
      when.status !== undefined &&
      !when.status.includes("observed")
    ) {
      throw new PublicationError(
        "review_policy",
        "Reach and missing questions only match observed findings.",
      );
    }
  }
  return ids;
}

function validateDescription(
  name: string,
  { limits, scanning, decision, sections }: ReviewTemplate,
) {
  if (new Set(sections.map(({ id }) => id)).size !== sections.length) {
    throw new PublicationError(
      "review_policy",
      "Use unique description section IDs in " + name + ".",
    );
  }

  if ((limits.visibleMin ?? 0) > limits.visible) {
    throw new PublicationError(
      "review_policy",
      "Invalid visible word range for " + name + " reviews.",
    );
  }

  if (limits.opening.min > Math.min(limits.opening.max, limits.visible)) {
    throw new PublicationError(
      "review_policy",
      "Invalid opening word range for " + name + " reviews.",
    );
  }

  const leadMin = scanning === null ? 0 : scanning.leadWords.min + 1;
  const openingMin = scanning?.blocks.includes("opening") === true ? leadMin : 0;
  const markedMin = scanning?.blocks.includes("marked_prose") === true ? leadMin : 0;
  if (
    (scanning !== null && scanning.leadWords.min > scanning.leadWords.max) ||
    openingMin > limits.opening.max ||
    markedMin > Math.min(limits.paragraphMax, limits.listItemMax, limits.visible)
  ) {
    throw new PublicationError(
      "review_policy",
      "Invalid F-pattern lead word range for " + name + " reviews.",
    );
  }

  const needsProse = decision || sections.some(({ format }) => format === "prose");
  const needsTable = sections.some(({ format }) => format === "table");
  const supportMin = (needsProse ? Math.max(1, markedMin) : 0) + (needsTable ? 1 : 0);
  const minimum =
    Math.max(limits.opening.min, openingMin) + Math.max(supportMin, Number(sections.length > 0));
  if (minimum > limits.visible) {
    throw new PublicationError(
      "review_policy",
      "The visible word limit is too small for " + name + " reviews.",
    );
  }
}

export function parseReviewIntakeContract(raw: string): ReviewIntakeContract {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new PublicationError("review_policy", reviewIntakePath + " must contain valid JSON.");
  }
  if (Check(legacyIntake, value)) {
    return value;
  }

  if (!Check(ReviewIntakeContractSchema, value) && !Check(ReviewIntakeV2Schema, value)) {
    throw new PublicationError(
      "review_policy",
      reviewIntakePath + " must match a supported review intake schema (version 1, 2, or 3).",
    );
  }

  const levels = effectiveReviewLevels(value);
  const ids = validateLevels(levels);
  for (const level of levels) {
    validateDescription(level.name, level.schema);
  }
  for (const rule of value.rules) {
    if (!ids.has(rule.minimum)) {
      throw new PublicationError(
        "review_policy",
        "Review rule " + rule.id + " names an unknown level " + rule.minimum + ".",
      );
    }
  }
  if (value.schemaVersion === 3) {
    const contracts = value.evidenceContracts ?? [];
    if (new Set(contracts.map(({ id }) => id)).size !== contracts.length) {
      throw new PublicationError("review_policy", "Use unique evidence contract IDs.");
    }

    for (const contract of contracts) {
      const { id, paths } = contract;
      if (
        !paths.some((path) => !path.startsWith("!")) ||
        paths.some((path) => !supportedEvidenceGlob(path))
      ) {
        throw new PublicationError(
          "review_policy",
          "Evidence contract " +
            id +
            " needs repository-relative paths using literal segments, *, **, and ordered ! exclusions, with at least one inclusion.",
        );
      }

      const problem = validateEvidenceProgram(evidenceProgram(contract));
      if (problem !== undefined) {
        throw new PublicationError("review_policy", "Evidence contract " + id + ": " + problem);
      }
    }
  }

  return value;
}
