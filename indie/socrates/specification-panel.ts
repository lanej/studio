import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { conditionMark, type StatusTone } from "@lanej/pi-components";
import { markdownGlyphTheme, markdownPanel, type PanelContent } from "../components/panels.ts";
import { coverageBasisCurrent, coverageProperties, draftCoverage } from "./assessment.ts";
import { conditionStates } from "./columns.ts";
import { deliveryPolicyText, draftDeliveryPolicy } from "./delivery-policy.ts";
import {
  DecisionDisposition,
  isTrackedDecision,
  SpecStatus,
  type LeadSpecification,
} from "./spec.ts";

export const morrisMark = "◉";

const colors = {
  accent: "accent",
  error: "error",
  muted: "muted",
  review: "thinkingHigh",
  success: "success",
  warning: "warning",
} satisfies Record<StatusTone, ThemeColor>;
const decisionMarks = {
  [DecisionDisposition.Open]: conditionMark({ state: conditionStates.open }),
  [DecisionDisposition.Resolved]: conditionMark({ state: conditionStates.satisfied }),
  [DecisionDisposition.AcceptedUncertainty]: conditionMark({ state: conditionStates.partial }),
  [DecisionDisposition.Superseded]: conditionMark({ state: conditionStates["not-applicable"] }),
};

export function specificationPanel(
  spec: LeadSpecification,
  view: "full" | "summary" | "evidence" = "full",
  revision: string | null = spec.acceptedRevision,
): PanelContent {
  const draft = spec.draft;
  const marks = new Map<string, ThemeColor>();
  const glyph = (value: string, tone: StatusTone) => {
    marks.set(value, colors[tone]);
    return `\`${value}\``;
  };
  const panel =
    (lead: string, primary: string, secondary = "", appendix = ""): PanelContent =>
    (theme) =>
      markdownPanel(
        lead,
        primary,
        secondary,
        appendix,
        markdownGlyphTheme((value) => {
          const color = marks.get(value);
          return color === undefined ? undefined : theme.fg(color, value);
        }),
      );
  const frozen = spec.status === SpecStatus.Frozen;
  const phase = frozen ? `${glyph("◆", "accent")} Frozen` : `${glyph("◇", "muted")} Draft`;
  const title = `# ${glyph(morrisMark, "accent")} Morris v${String(spec.version)}  ${phase}`;
  const properties = coverageProperties(draft);

  function evidence() {
    const current = coverageBasisCurrent(spec, revision);
    const focus = draftCoverage(draft)?.focus;
    const groups = new Map<
      string,
      { names: string[]; reason: string; nextAction: string | undefined }
    >();
    const ordered = [...properties].sort((a, b) => Number(b.id === focus) - Number(a.id === focus));
    for (const { label, reason, nextAction, status, recorded } of ordered) {
      const key = JSON.stringify([reason, nextAction]);
      const mark = conditionMark({ state: conditionStates[status], stale: recorded && !current });
      const name = `${glyph(mark.glyph, mark.tone)} **${label}**`;
      const group = groups.get(key);
      if (group) {
        group.names.push(name);
      } else {
        groups.set(key, { names: [name], reason, nextAction });
      }
    }

    return [
      "## Property assessments",
      ...(!current && properties.some(({ recorded }) => recorded)
        ? ["Recheck the saved evidence against the current brief."]
        : []),
      ...(spec.pendingReview ? ["Recent changes still need review."] : []),
      ...[...groups.values()].map(
        ({ names, reason, nextAction }) =>
          `${names.join(", ")} — ${reason}${nextAction === undefined ? "" : `  \n**Next action** · ${nextAction}`}`,
      ),
    ].join("\n\n");
  }

  if (view === "evidence") {
    return panel("", evidence());
  }

  if (draft === null) {
    return panel(title, "No specification drafted yet.", "", evidence());
  }

  const policy = draftDeliveryPolicy(draft);
  const decisions = draft.decisions.filter(
    (entry) =>
      view === "full" ||
      !isTrackedDecision(entry) ||
      entry.disposition !== DecisionDisposition.Superseded,
  );
  const questions = draft.blockingQuestions.filter(
    (question) => question !== spec.exchange?.prompt.question,
  );
  const requirements = [
    ...(questions.length === 0 ? [] : ["## Open questions", questions.join("  \n")]),
    ...(spec.exchange === undefined
      ? []
      : [
          "## Current question",
          spec.exchange.prompt.question,
          ...(spec.exchange.answer === undefined
            ? []
            : [`**Operator answer** · ${spec.exchange.answer.text}`]),
        ]),
    "## Requirements",
    ...draft.requirements.map(
      ({ id, outcome, acceptance }) =>
        `\`${id}\` ${outcome}  \n${glyph("◎", "accent")} **Acceptance** · ${acceptance}`,
    ),
    "## Scope",
    draft.scope.join("  \n"),
  ].join("\n\n");
  const context = [
    ...(decisions.length === 0 ? [] : ["## Decisions"]),
    ...decisions.map((entry) => {
      const basis = view === "full" ? [`**${entry.basis}** · ${entry.evidence}`] : [];
      if (!isTrackedDecision(entry)) {
        return [entry.decision, ...basis].join("  \n");
      }

      const mark = decisionMarks[entry.disposition];

      return [
        `${glyph(mark.glyph, mark.tone)} \`${entry.id}\` ${entry.decision}`,
        ...basis,
        ...(/^none\.?$/iu.test(entry.uncertainty)
          ? []
          : [`**Uncertainty** · ${entry.uncertainty}`]),
        ...(entry.supersedes === undefined ? [] : [`**Supersedes** · \`${entry.supersedes}\``]),
      ].join("  \n");
    }),
    ...(policy === undefined ? [] : ["## Pull request policy", deliveryPolicyText(policy)]),
  ].join("\n\n");

  return panel(
    `${title}\n\n${draft.objective}`,
    requirements,
    context,
    view === "full" ? evidence() : "",
  );
}
