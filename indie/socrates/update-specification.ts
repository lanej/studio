import { Type, type Static } from "typebox";
import { DecisionDisposition, specDraft, type LeadSpecification } from "./spec.ts";

export const requirementParameter = Type.Object({
  id: Type.String(),
  outcome: Type.String({
    description:
      "Scoped, falsifiable obligation: MUST, MUST NOT, or bounded MUST with units/baseline where relevant. Not a proposed implementation or a general goal.",
  }),
  acceptance: Type.String({
    description:
      "Observable pass/fail criterion and a counterexample that would violate the requirement; never 'check it works'.",
  }),
});

export const decisionParameter = Type.Object({
  id: Type.String(),
  decision: Type.String({
    description:
      "Chosen approach or policy, stated independently of the interview. Do not write 'the user selected ...' or duplicate a requirement.",
  }),
  disposition: Type.Enum(DecisionDisposition),
  uncertainty: Type.String({
    description: "Remaining uncertainty, consequence, and check, or None",
  }),
  supersedes: Type.Optional(Type.String()),
  basis: Type.Union([Type.Literal("observed"), Type.Literal("decided"), Type.Literal("assumed")]),
  evidence: Type.String(),
});

const operation = Type.Union([
  Type.Object({ op: Type.Literal("add-requirement"), requirement: requirementParameter }),
  Type.Object({
    op: Type.Literal("amend-requirement"),
    id: Type.String(),
    changes: Type.Partial(Type.Omit(requirementParameter, ["id"]), {
      minProperties: 1,
      additionalProperties: false,
    }),
  }),
  Type.Object({ op: Type.Literal("remove-requirement"), id: Type.String() }),
  Type.Object({ op: Type.Literal("add-question"), question: Type.String() }),
  Type.Object({ op: Type.Literal("resolve-question"), question: Type.String() }),
  Type.Object({ op: Type.Literal("add-decision"), decision: decisionParameter }),
  Type.Object({
    op: Type.Literal("amend-decision"),
    id: Type.String(),
    changes: Type.Partial(Type.Omit(decisionParameter, ["id", "supersedes"]), {
      minProperties: 1,
      additionalProperties: false,
    }),
  }),
]);

export const specificationOperations = Type.Array(operation, { minItems: 1, maxItems: 24 });

export function reviseSpecification(
  draft: LeadSpecification["draft"],
  operations: Static<typeof specificationOperations>,
) {
  const parsed = specDraft.safeParse(draft);
  if (!parsed.success) {
    throw new Error("Save a structured specification with current decision IDs before amending it");
  }

  const requirements = new Map(parsed.data.requirements.map((item) => [item.id, item]));
  const decisions = new Map(parsed.data.decisions.map((item) => [item.id, item]));
  const questions = [...parsed.data.blockingQuestions];
  const touched = new Set<string>();
  for (const change of operations) {
    switch (change.op) {
      case "add-requirement": {
        const { requirement } = change;
        if (requirements.has(requirement.id)) {
          throw new Error(`Requirement ${requirement.id} already exists`);
        }

        requirements.set(requirement.id, requirement);
        touched.add(requirement.id);
        break;
      }
      case "amend-requirement": {
        const current = requirements.get(change.id);
        if (!current) {
          throw new Error(`No requirement named ${change.id}`);
        }

        requirements.set(change.id, { ...current, ...change.changes });
        touched.add(change.id);
        break;
      }
      case "remove-requirement":
        if (!requirements.delete(change.id)) {
          throw new Error(`No requirement named ${change.id}`);
        }

        touched.add(change.id);
        break;
      case "add-question": {
        const question = change.question.trim();
        if (questions.includes(question)) {
          throw new Error(`Blocking question already exists: ${question}`);
        }

        questions.push(question);
        break;
      }
      case "resolve-question": {
        const index = questions.indexOf(change.question);
        if (index < 0) {
          throw new Error(`No blocking question matches: ${change.question}`);
        }

        questions.splice(index, 1);
        break;
      }
      case "add-decision": {
        const { decision } = change;
        if (decisions.has(decision.id)) {
          throw new Error(`Decision ${decision.id} already exists`);
        }

        if (decision.supersedes !== undefined) {
          const prior = decisions.get(decision.supersedes);
          if (!prior) {
            throw new Error(`No decision named ${decision.supersedes}`);
          }

          decisions.set(prior.id, { ...prior, disposition: DecisionDisposition.Superseded });
          touched.add(prior.id);
        }

        decisions.set(decision.id, decision);
        touched.add(decision.id);
        break;
      }
      case "amend-decision": {
        const current = decisions.get(change.id);
        if (!current) {
          throw new Error(`No decision named ${change.id}`);
        }

        decisions.set(change.id, { ...current, ...change.changes });
        touched.add(change.id);
        break;
      }
    }
  }

  return {
    draft: {
      ...parsed.data,
      requirements: [...requirements.values()],
      decisions: [...decisions.values()],
      blockingQuestions: questions,
    },
    touched: [...touched],
  };
}
