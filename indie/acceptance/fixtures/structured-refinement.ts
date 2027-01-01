import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { ReasoningLevel } from "../../config.ts";
import { parseMorrisPlan, parseMorrisSpec } from "../../planning/markdown.ts";
import { coveragePropertyCatalog, coverageSchema } from "../../socrates/assessment.ts";
import type { Amendment, Artifact } from "./morris-refinement.ts";

export function structured(artifacts: Record<Artifact, string>) {
  const spec = parseMorrisSpec(artifacts["spec.md"]);

  return {
    spec: spec.draft,
    plan: parseMorrisPlan(artifacts["plan.md"], spec, ReasoningLevel.Off),
  };
}

export const initialCoverage = coverageSchema.parse({
  domains: [],
  assessments: coveragePropertyCatalog
    .filter(({ domain }) => domain === "universal")
    .map(({ id }) => ({
      propertyId: id,
      status: "open",
      reason: "The operator has not completed discovery review.",
      nextAction: "Review the proposed recovery behavior with the operator.",
    })),
});

export function editArtifacts(artifacts: Record<Artifact, string>, edits: Amendment[]) {
  const next = { ...artifacts };
  for (const edit of edits) {
    assert(next[edit.file].includes(edit.before), edit.before);
    next[edit.file] = next[edit.file].replace(edit.before, edit.after);
  }
  return next;
}

export function structuredChanges(
  before: ReturnType<typeof structured>,
  after: ReturnType<typeof structured>,
) {
  const plan = after.plan.tasks.flatMap(({ key, ...task }) => {
    const prior = before.plan.tasks.find((entry) => entry.key === key);
    assert(prior !== undefined, key);
    const changes = Object.fromEntries(
      Object.entries(task).filter(
        ([field, value]) => !isDeepStrictEqual(Reflect.get(prior, field), value),
      ),
    );
    return Object.keys(changes).length === 0 ? [] : [{ op: "amend", key, changes }];
  });
  const requirements = after.spec.requirements.flatMap(({ id, outcome, acceptance }) => {
    const prior = before.spec.requirements.find((entry) => entry.id === id);
    assert(prior !== undefined, id);
    const changes = {
      ...(prior.outcome === outcome ? {} : { outcome }),
      ...(prior.acceptance === acceptance ? {} : { acceptance }),
    };
    return Object.keys(changes).length === 0 ? [] : [{ op: "amend-requirement", id, changes }];
  });
  const decisions = after.spec.decisions
    .filter(({ id }) => !before.spec.decisions.some((entry) => entry.id === id))
    .map((decision) => ({ op: "add-decision", decision }));
  return { plan, spec: [...requirements, ...decisions] };
}
