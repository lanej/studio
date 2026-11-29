import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { hyperlink, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { selectorText } from "@lanej/pi-components";
import { ModelCapability, ReasoningLevel } from "../config.ts";
import { paintPaneLine, reviewViewport } from "../floating-pane.ts";
import { orderedTasks, publicationGroups, TaskDelivery, type LeadDraft, type PlanWorkers } from "../planning/plan.ts";
import { reviewContextValue } from "../plan-review.ts";
import { specificationTextRows, type LeadSpecification } from "../socrates/spec.ts";
import { beadNames, handoffOverview, requirementOutcomes } from "./handoff-overview.ts";

interface HandoffReview {
  title: string;
  draft: LeadDraft;
  specification?: LeadSpecification | undefined;
  includeSpecificationApproval?: boolean;
  startSupervision?: boolean;
  publishSpecification?: boolean;
  project: string;
  sourceId: string;
  profile: string;
  execution: string;
  workers?: PlanWorkers | undefined;
}

type ReviewTheme = Pick<Theme, "fg" | "bg" | "bold" | "underline" | "getBgAnsi">;
const sections = ["Overview", "Specification", "Bead details"] as const;

const capabilityTone = {
  [ModelCapability.Fast]: "success",
  [ModelCapability.Standard]: "accent",
  [ModelCapability.Advanced]: "thinkingHigh",
} satisfies Record<ModelCapability, ThemeColor>;

const reasoningTone = {
  [ReasoningLevel.Off]: "thinkingOff",
  [ReasoningLevel.Minimal]: "thinkingMinimal",
  [ReasoningLevel.Low]: "thinkingLow",
  [ReasoningLevel.Medium]: "thinkingMedium",
  [ReasoningLevel.High]: "thinkingHigh",
  [ReasoningLevel.ExtraHigh]: "thinkingXhigh",
} satisfies Record<ReasoningLevel, ThemeColor>;

function reviewHeading(theme: ReviewTheme, text: string): string {
  return theme.fg("accent", theme.bold(text));
}

function beadDetails(
  { draft, specification, workers, project }: HandoffReview,
  theme: ReviewTheme,
  width: number,
): string[] {
  const groups = publicationGroups(draft);
  const names = beadNames(draft);
  const wrap = (text: string) => wrapTextWithAnsi(text, width);
  const field = (label: string, value: string) => wrap(`${theme.bold(label)}  ${value}`);
  const pill = (role: ThemeColor, text: string) => theme.bg("selectedBg", theme.fg(role, theme.bold(` ${text} `)));
  const tasks = orderedTasks(draft).flatMap((task) => {
    const memberships = groups.filter(({ local }) => local.some(({ key }) => key === task.key));
    const delivery =
      task.delivery === TaskDelivery.PullRequest
        ? "Opens a PR"
        : memberships.length > 0
          ? `Included in PR · ${memberships.map(({ publisher }) => names.get(publisher.key) ?? publisher.key).join(", ")}`
          : "Stays local";
    const worker = workers?.[task.key];
    const owns = task.owns.map((path) =>
      hyperlink(theme.fg("accent", theme.underline(selectorText(path))), pathToFileURL(resolve(project, path)).href),
    );
    return [
      "",
      ...wrap(`${reviewHeading(theme, selectorText(task.title))}  ${theme.fg("muted", selectorText(task.key))}`),
      ...wrap(selectorText(task.description)),
      ...field("Acceptance", selectorText(task.acceptance)),
      ...(task.requirements.length === 0
        ? []
        : [
            ...wrap(reviewHeading(theme, "Requirements")),
            ...requirementOutcomes(task.requirements, specification).flatMap(({ id, outcome }) =>
              field(selectorText(id), selectorText(outcome)),
            ),
          ]),
      ...field("Owns", owns.length === 0 ? "Entire isolated checkout" : owns.join(theme.fg("muted", " · "))),
      ...(!task.assignment
        ? []
        : field(
            "Worker",
            [
              pill(capabilityTone[task.assignment.capability], task.assignment.capability),
              pill(reasoningTone[task.assignment.reasoning], `${task.assignment.reasoning} reasoning`),
              ...(worker === undefined ? [] : [theme.fg("muted", selectorText(`${worker.provider}/${worker.model}`))]),
            ].join(" "),
          )),
      ...field("Delivery", delivery),
      ...(task.hold === true ? field("Admission", theme.fg("warning", "On hold")) : []),
      ...(task.blockedBy.length === 0
        ? []
        : field("After", task.blockedBy.map((key) => names.get(key) ?? selectorText(key)).join(" · "))),
      ...wrap(
        theme.fg(
          "muted",
          task.check && task.check.length > 0
            ? `Controller check  ${selectorText(JSON.stringify(task.check))}`
            : "Verification  Independent review of the acceptance criterion",
        ),
      ),
    ];
  });
  return [...wrap(selectorText(draft.summary)), ...tasks];
}

type ReviewSection = (typeof sections)[number];

function sectionLines(sectionName: ReviewSection, input: HandoffReview, theme: ReviewTheme, inner: number): string[] {
  switch (sectionName) {
    case "Overview":
      return [
        ...handoffOverview(theme, inner, input.draft, input.specification),
        ...(input.publishSpecification === true
          ? wrapTextWithAnsi(
              "This approval records the specification on the root bead and queues the proposed work.",
              inner,
            )
          : []),
        ...(input.startSupervision === true
          ? wrapTextWithAnsi("Studio starts the lead’s supervision goal after Beads confirms the graph.", inner)
          : []),
        "",
        ...wrapTextWithAnsi(
          theme.fg("muted", "Execution  ") +
            reviewContextValue(input.execution) +
            "   " +
            theme.fg("muted", "Profile  ") +
            reviewContextValue(input.profile),
          inner,
        ),
        ...wrapTextWithAnsi(theme.fg("muted", "Project  ") + reviewContextValue(input.project), inner),
        ...wrapTextWithAnsi(theme.fg("muted", "Beads  ") + reviewContextValue(input.sourceId), inner),
      ];
    case "Specification":
      return input.specification === undefined
        ? wrapTextWithAnsi("Recovery of the previously approved handoff", inner)
        : specificationTextRows(input.specification).flatMap((row) =>
            wrapTextWithAnsi(typeof row === "string" ? selectorText(row) : reviewHeading(theme, row.heading), inner),
          );
    case "Bead details":
      return beadDetails(input, theme, inner);
  }
}

export function createHandoffReview(
  input: HandoffReview,
  theme: ReviewTheme,
  height: () => number,
  finish: (confirmed: boolean) => void,
  requestRender: () => void,
) {
  let section = 0;
  let offset = 0;
  let maximum = 0;
  let page = 1;
  let content: { section: ReviewSection; width: number; lines: string[] } | undefined;
  let displayed = false;
  let settled = false;
  const close = (confirmed: boolean) => {
    if (settled) return;
    settled = true;
    finish(confirmed);
  };
  const go = (next: number) => {
    section = next;
    offset = 0;
    displayed = false;
  };

  return {
    invalidate() {
      content = undefined;
      displayed = false;
    },
    render(width: number): string[] {
      const rows = height();
      if (width < 8 || rows < 5) {
        displayed = false;
        return [truncateToWidth("Enlarge pane · Esc cancel", width)];
      }
      const inner = width - 4;
      const frame = (text: string) => theme.fg("border", text);
      const framed = (line: string) =>
        paintPaneLine(theme, "customMessageBg", frame("│ ") + truncateToWidth(line, inner, "", true) + frame(" │"));
      const title = truncateToWidth(
        theme.bold("Approve " + selectorText(input.title).replace(/\s+/gu, " ")),
        width - 6,
      );
      const header = frame("╭─ ") + title + frame(" " + "─".repeat(width - 5 - visibleWidth(title)) + "╮");
      const steps = sections
        .map((name, i) => (i === section ? theme.bold("▸ " + name) : theme.fg("muted", name)))
        .join("   ");
      const sectionName = sections[section] ?? "Overview";
      if (content?.width !== inner || content.section !== sectionName) {
        if (content && content.width !== inner) offset = 0;
        content = {
          width: inner,
          section: sectionName,
          lines: sectionLines(sectionName, input, theme, inner),
        };
      }
      const body = content.lines;
      const progress = visibleWidth(steps) <= inner ? steps : theme.bold(sections[section] ?? "");
      const nextSection = sections[section + 1];
      const lastAction =
        nextSection === undefined
          ? input.includeSpecificationApproval === true
            ? "Enter approve spec and queue work"
            : "Enter create tasks and implement"
          : "Enter " + nextSection;
      const hints = theme.fg(
        "muted",
        section === 0 ? "  ·  j/k scroll  ·  Esc cancel" : "  ·  j/k scroll  ·  ← back  ·  Esc cancel",
      );
      const footer = (action: string) => wrapTextWithAnsi(theme.bold(action) + hints, inner);
      const finalFooter = footer(lastAction);
      const moreFooter = footer("Enter more");
      // Both footers share a page height so wrapping the final action cannot
      // move the last evidence row past the furthest reachable scroll offset.
      page = rows - 4 - Math.max(finalFooter.length, moreFooter.length);
      if (page < 1) {
        displayed = false;
        return [truncateToWidth("Enlarge pane · Esc cancel", width)];
      }
      maximum = Math.max(0, body.length - page);
      offset = Math.min(offset, maximum);
      const footerLines = offset === maximum ? finalFooter : moreFooter;
      displayed = true;
      return [
        header,
        framed(progress),
        framed(""),
        ...body.slice(offset, offset + page).map(framed),
        ...footerLines.map(framed),
        frame("╰" + "─".repeat(width - 2) + "╯"),
      ];
    },
    handleInput(input: string) {
      if (settled) return;
      if (matchesKey(input, "escape") || matchesKey(input, "ctrl+c")) {
        close(false);
        return;
      }
      if (!displayed) return;
      if (matchesKey(input, "enter")) {
        if (offset < maximum) offset = Math.min(maximum, offset + page);
        else if (section < sections.length - 1) go(section + 1);
        else {
          close(true);
          return;
        }
      } else if (matchesKey(input, "ctrl+d")) offset = Math.min(maximum, offset + page);
      else if (matchesKey(input, "ctrl+u")) offset = Math.max(0, offset - page);
      else if (matchesKey(input, "down") || input === "j") offset = Math.min(maximum, offset + 1);
      else if (matchesKey(input, "up") || input === "k") offset = Math.max(0, offset - 1);
      else if (matchesKey(input, "left") && section > 0) go(section - 1);
      else return;
      displayed = false;
      requestRender();
    },
    dispose() {
      close(false);
    },
  };
}

export function reviewHandoff(ctx: ExtensionContext, input: HandoffReview): Promise<boolean> {
  return ctx.ui.custom<boolean>(
    (tui, theme, _keys, done) =>
      createHandoffReview(
        input,
        theme,
        () => tui.terminal.rows,
        done,
        () => {
          tui.requestRender();
        },
      ),
    {
      ...reviewViewport,
      blocked: { kind: "permission", message: `Approve ${input.title}` },
    },
  );
}
