import { renderPlanSummary } from "../planning/summary.ts";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { ConditionState, conditionMark, selectorText } from "@lanej/pi-components";
import { orderedTasks, type LeadDraft, publicationGroups } from "../planning/plan.ts";
import { coverageBasisCurrent, coverageProperties } from "../socrates/assessment.ts";
import { conditionStates } from "../socrates/columns.ts";
import { linkedRequirements, type LeadSpecification, SpecStatus } from "../socrates/spec.ts";

type ReviewTheme = Pick<Theme, "fg" | "bold">;

function inline(text: string): string {
  return selectorText(text).replace(/\s+/gu, " ").trim();
}

function heading(theme: ReviewTheme, title: string, context: string): string {
  return `${theme.fg("text", theme.bold(title))}  ${theme.fg("muted", context)}`;
}

function specificationRows(
  theme: ReviewTheme,
  width: number,
  draft: LeadDraft,
  spec: LeadSpecification | undefined,
): string[] {
  const badges: string[] = [];
  if (spec) {
    const basisCurrent = coverageBasisCurrent(spec, spec.acceptedRevision);
    const properties = coverageProperties(spec.draft);
    const states = [
      ConditionState.Open,
      ConditionState.Partial,
      ConditionState.Satisfied,
      ConditionState.NotApplicable,
    ] as const;
    for (const state of ["recheck", ...states] as const) {
      const stale = state === "recheck";
      const total = properties.filter((property) =>
        stale
          ? property.recorded && !basisCurrent
          : (basisCurrent || !property.recorded) && conditionStates[property.status] === state,
      ).length;
      if (total === 0) {
        continue;
      }

      const mark = stale ? conditionMark({ stale: true }) : conditionMark({ state });
      const color = mark.tone === "review" ? "thinkingHigh" : mark.tone;
      badges.push(theme.fg(color, `${mark.glyph} ${String(total)} ${mark.label.toLowerCase()}`));
    }
  }

  const status = !spec
    ? "No saved specification"
    : `${spec.status === SpecStatus.Frozen ? "◆ Frozen" : "◇ Draft"} · v${String(spec.version)}`;
  const objective = spec?.draft?.objective;
  const lines =
    objective === undefined
      ? renderPlanSummary(draft.summary, width)
      : wrapTextWithAnsi(theme.fg("text", inline(objective)), width);

  return [
    ...wrapTextWithAnsi([heading(theme, "Specification", status), ...badges].join("   "), width),
    ...lines,
  ];
}

export function beadNames(draft: LeadDraft): ReadonlyMap<string, string> {
  const titles = draft.tasks.map(({ title }) => inline(title));

  return new Map(
    draft.tasks.map(({ key }, index) => {
      const title = titles[index] ?? key;

      return [
        key,
        titles.indexOf(title) === titles.lastIndexOf(title) ? title : `${title} (${inline(key)})`,
      ];
    }),
  );
}

export function reviewBullet(
  theme: ReviewTheme,
  width: number,
  text: string,
  id?: string,
): string[] {
  const label = id === undefined ? "" : `${theme.fg("accent", theme.bold(selectorText(id)))}  `;

  return wrapTextWithAnsi(label + selectorText(text), width - 2).map(
    (line, index) => (index === 0 ? theme.fg("muted", "• ") : "  ") + line,
  );
}

function graphRows(
  theme: ReviewTheme,
  width: number,
  draft: LeadDraft,
  spec: LeadSpecification | undefined,
  localOnly = false,
): string[] {
  const tasks = orderedTasks(draft);
  const names = beadNames(draft);
  const wrap = (text: string) => wrapTextWithAnsi(text, width);
  const rows = wrap(
    heading(
      theme,
      "Implementation",
      `${String(tasks.length)} ${tasks.length === 1 ? "bead" : "beads"}${localOnly ? " · Local delivery" : ""}`,
    ),
  );
  for (const task of tasks) {
    const order =
      task.blockedBy.length === 0
        ? theme.fg("muted", "No prerequisites")
        : theme.fg("accent", "After  ") +
          task.blockedBy.map((key) => names.get(key) ?? inline(key)).join(" · ");
    rows.push(
      "",
      ...wrap(`${theme.bold(inline(task.title))}  ${theme.fg("muted", inline(task.key))}`),
      ...wrap(task.hold === true ? `${theme.fg("warning", "On hold")}  ·  ${order}` : order),
      ...linkedRequirements(task.requirements, spec).flatMap(({ id, outcome }) =>
        reviewBullet(theme, width, inline(outcome), id),
      ),
    );
  }
  return rows;
}

function deliveryRows(
  theme: ReviewTheme,
  width: number,
  draft: LeadDraft,
  groups: ReturnType<typeof publicationGroups>,
): string[] {
  const rows = wrapTextWithAnsi(
    heading(theme, "Delivery", `${String(groups.length)} ${groups.length === 1 ? "PR" : "PRs"}`),
    width,
  );
  const names = beadNames(draft);
  const published = new Set<string>();
  for (const { publisher, local } of groups) {
    published.add(publisher.key);
    rows.push(
      ...wrapTextWithAnsi(
        theme.fg("text", theme.bold(names.get(publisher.key) ?? inline(publisher.key))),
        width,
      ),
    );
    if (local.length > 0) {
      for (const task of local) {
        published.add(task.key);
      }
      rows.push(
        ...wrapTextWithAnsi(
          theme.fg("muted", "  Also includes ") +
            local.map(({ key }) => names.get(key) ?? inline(key)).join(", "),
          width,
        ),
      );
    }
  }
  const staying = draft.tasks.filter((task) => !published.has(task.key));
  if (staying.length > 0) {
    rows.push("");
    rows.push(...wrapTextWithAnsi(theme.fg("text", theme.bold("Stays local")), width));
    rows.push(
      ...wrapTextWithAnsi(
        staying.map(({ key }) => names.get(key) ?? inline(key)).join(", "),
        width,
      ),
    );
  }

  const rule =
    draft.pullRequestMerge === "manual"
      ? "Manual approval"
      : draft.pullRequestMerge === "project-policy"
        ? "Project policy"
        : "Project policy (runtime default)";
  rows.push("", ...wrapTextWithAnsi(theme.fg("muted", "Merge · ") + theme.fg("text", rule), width));
  return rows;
}

export function handoffOverview(
  theme: ReviewTheme,
  width: number,
  draft: LeadDraft,
  specification: LeadSpecification | undefined,
): string[] {
  if (width < 1) {
    return [];
  }

  const summary = specificationRows(theme, width, draft, specification);
  const groups = publicationGroups(draft);
  if (groups.length === 0) {
    return [...summary, "", ...graphRows(theme, width, draft, specification, true)];
  }

  if (width < 88) {
    return [
      ...summary,
      "",
      ...graphRows(theme, width, draft, specification),
      "",
      ...deliveryRows(theme, width, draft, groups),
    ];
  }

  const leftWidth = Math.floor((width - 3) * 0.64);
  const left = graphRows(theme, leftWidth, draft, specification);
  const right = deliveryRows(theme, width - leftWidth - 3, draft, groups);
  const divider = theme.fg("borderMuted", " │ ");
  const body = Array.from({ length: Math.max(left.length, right.length) }, (_, index) => {
    const line = left[index] ?? "";

    return (
      line +
      " ".repeat(Math.max(0, leftWidth - visibleWidth(line))) +
      divider +
      (right[index] ?? "")
    );
  });
  return [...summary, "", ...body];
}
