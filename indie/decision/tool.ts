import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type TObject, type TProperties } from "typebox";

export const askTool = "ask_user_question";

const weightedTradeoff = Type.Object({
  text: Type.String({ minLength: 1, maxLength: 240, description: "One concrete consequence." }),
  weight: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)], {
    description:
      "Magnitude for this decision. 1 is minor, 2 is material, and 3 can determine the choice.",
  }),
});

const optionFields = {
  label: Type.String(),
  description: Type.String({
    description: "Describe the approach in Markdown. Lead with what the option changes.",
  }),
  tradeoffs: Type.Optional(
    Type.Object({
      benefits: Type.Array(weightedTradeoff, {
        minItems: 1,
        description: "Distinct upsides, most consequential first.",
      }),
      costs: Type.Array(weightedTradeoff, {
        minItems: 1,
        description: "Distinct downsides, most consequential first.",
      }),
      condition: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 240,
          description: "A condition that favors this option.",
        }),
      ),
    }),
  ),
  details: Type.Optional(
    Type.String({ description: "Supporting Markdown detail for the expanded view." }),
  ),
};

export const questionToolFields = {
  question: Type.String(),
  context: Type.Optional(
    Type.String({ description: "One short sentence with facts needed to decide." }),
  ),
  recommendation: Type.Optional(
    Type.Object({
      option: Type.String({ description: "Copy the exact label of your recommended option." }),
      rationale: Type.String({
        description: "Explain what tips the decision for this operator in one or two sentences.",
      }),
    }),
  ),
};

export function questionOptions<T extends TProperties>(extra: T) {
  return Type.Array(Type.Object({ ...optionFields, ...extra }), { maxItems: 4 });
}

export function registerQuestionTool<T extends TProperties>(
  pi: ExtensionAPI,
  parameters: TObject<T>,
  description: string,
  execute: ToolDefinition<TObject<T>>["execute"],
): void {
  pi.registerTool({
    name: askTool,
    label: "Ask a question",
    description:
      "Ask the operator to make a decision. Give options clear Markdown explanations and weighted trade-offs. Recommend an option when justified. Use no options for free text. " +
      description,
    executionMode: "sequential",
    renderCall(_args, theme) {
      return new Text(theme.fg("toolTitle", theme.bold("Ask a question")), 0, 0);
    },
    parameters,
    execute,
  });
}
