import { z } from "zod";

const text = z.string().trim().min(1).max(2000);
const tradeoffText = z.string().trim().min(1).max(240);
const weightedTradeoff = z.strictObject({
  text: tradeoffText,
  weight: z.union([z.literal(1), z.literal(2), z.literal(3)]),
});
const optionTradeoffs = z.union([
  z.strictObject({
    benefits: z.array(weightedTradeoff).min(1),
    costs: z.array(weightedTradeoff).min(1),
    condition: tradeoffText.optional(),
  }),
  z
    .strictObject({ benefit: tradeoffText, cost: tradeoffText, condition: tradeoffText.optional() })
    .transform(({ benefit, cost, condition }) => ({
      benefits: [{ text: benefit, weight: 1 as const }],
      costs: [{ text: cost, weight: 1 as const }],
      condition,
    })),
]);

export const decisionFields = {
  question: text,
  context: text.optional(),
  recommendation: z.strictObject({ option: text, rationale: text }).optional(),
};
export const optionSchema = z.strictObject({
  label: text,
  description: text,
  tradeoffs: optionTradeoffs.optional(),
  details: text.optional(),
});

type DecisionOptions = {
  readonly options: readonly { readonly label: string }[];
  readonly recommendation?: { readonly option: string } | undefined;
};

export function checkDecisionOptions(
  { options, recommendation }: DecisionOptions,
  ctx: z.RefinementCtx,
): void {
  const labels = options.map(({ label }) => label);
  if (labels.length === 1 || new Set(labels).size !== labels.length) {
    ctx.addIssue({
      code: "custom",
      message: "Use zero options for text or two to four distinct choices",
    });
  }

  if (recommendation !== undefined && !labels.includes(recommendation.option)) {
    ctx.addIssue({
      code: "custom",
      path: ["recommendation", "option"],
      message: "Use the exact label of an offered option",
    });
  }
}

export const decisionPrompt = z
  .strictObject({ ...decisionFields, options: z.array(optionSchema).max(4) })
  .superRefine(checkDecisionOptions);

export type DecisionPrompt = z.infer<typeof decisionPrompt>;
