import { renderPlanSummary } from "../planning/summary.ts";
import {
  defaultPaneKeybindings,
  matchesPaneKey,
  paneKeyHint,
  paneKeyLabel,
} from "../components/pane-keybindings.ts";
import type { ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { hyperlink, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { selectorText } from "@lanej/pi-components";
import { ModelCapability, ReasoningLevel } from "../config.ts";
import { paintPaneLine, reviewViewport } from "../components/floating-pane.ts";
import { showWorkspace } from "../components/workspace.ts";
import {
  orderedTasks,
  publicationGroups,
  TaskDelivery,
  type LeadDraft,
  type PlanWorkers,
} from "../planning/plan.ts";
import { reviewContextValue } from "../planning/review.ts";
import {
  linkedRequirements,
  specificationTextRows,
  type LeadSpecification,
} from "../socrates/spec.ts";
import { beadNames, handoffOverview, reviewBullet } from "./handoff-overview.ts";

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
  guidance?: string[] | undefined;
  workers?: PlanWorkers | undefined;
}

type ReviewTheme = Pick<Theme, "fg" | "bg" | "bold" | "underline" | "getBgAnsi" | "inverse">;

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

function reviewRule(theme: ReviewTheme, width: number): string {
  return theme.fg("borderMuted", "─".repeat(width));
}

function reviewFooter(
  theme: ReviewTheme,
  width: number,
  action: string,
  compactAction: string,
  keys: typeof defaultPaneKeybindings.handoff,
  canGoBack: boolean,
): string[] {
  // Reverse the semantic foreground onto the fill; this keeps the palette's
  // contrast with the review surface and makes actions distinct from metadata.
  const pill = (color: ThemeColor, label: string) =>
    theme.inverse(theme.fg(color, theme.bold(` ${label} `)));
  const scroll = [paneKeyLabel(keys.down.slice(-1)), paneKeyLabel(keys.up.slice(-1))]
    .filter(Boolean)
    .join("/");
  const items = [
    ...(action === ""
      ? []
      : [pill("success", visibleWidth(action) + 2 <= width ? action : compactAction)]),
    ...(keys.close.length === 0 ? [] : [pill("error", paneKeyHint(keys.close, "to cancel"))]),
    ...(scroll === "" ? [] : [theme.fg("muted", `${scroll} scroll`)]),
    ...(canGoBack && keys.back.length > 0
      ? [theme.fg("muted", paneKeyHint(keys.back, "back"))]
      : []),
  ];
  const lines: string[] = [];
  let line = "";
  for (const item of items) {
    if (line.length === 0) {
      line = item;
    } else if (visibleWidth(line) + 2 + visibleWidth(item) <= width) {
      line += `  ${item}`;
    } else {
      lines.push(line);
      line = item;
    }
  }
  return [...lines, line];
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
  const pill = (role: ThemeColor, text: string) =>
    theme.bg("selectedBg", theme.fg(role, theme.bold(` ${text} `)));
  const rule = reviewRule(theme, width);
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
      hyperlink(
        theme.fg("accent", theme.underline(selectorText(path))),
        pathToFileURL(resolve(project, path)).href,
      ),
    );
    const heading = `${reviewHeading(theme, selectorText(task.title))}  ${theme.fg("muted", selectorText(task.key))}`;
    const tags = [
      ...(task.assignment === undefined
        ? []
        : [
            pill(capabilityTone[task.assignment.capability], task.assignment.capability),
            pill(
              reasoningTone[task.assignment.reasoning],
              `${task.assignment.reasoning} reasoning`,
            ),
          ]),
      ...(worker === undefined
        ? []
        : [pill("muted", selectorText(`${worker.provider}/${worker.model}`))]),
    ];
    const title = [heading, ...tags].join("  ");

    return [
      rule,
      ...(visibleWidth(title) <= width
        ? [title]
        : [...wrap(heading), ...(tags.length === 0 ? [] : wrap(tags.join(" ")))]),
      ...linkedRequirements(task.requirements, specification).flatMap(({ id, outcome }) =>
        reviewBullet(theme, width, outcome, id),
      ),
      ...wrap(selectorText(task.description)),
      ...field(
        "Owns",
        owns.length === 0 ? "Entire isolated checkout" : owns.join(theme.fg("muted", " · ")),
      ),
      ...field("Delivery", delivery),
      ...(task.hold === true ? field("Admission", theme.fg("warning", "On hold")) : []),
      ...(task.blockedBy.length === 0
        ? []
        : field(
            "After",
            task.blockedBy.map((key) => names.get(key) ?? selectorText(key)).join(" · "),
          )),
    ];
  });
  return tasks.length === 0 ? renderPlanSummary(draft.summary, width) : tasks.slice(1);
}

type ReviewSection = (typeof sections)[number];

function sectionLines(
  sectionName: ReviewSection,
  input: HandoffReview,
  theme: ReviewTheme,
  inner: number,
): string[] {
  switch (sectionName) {
    case "Overview":
      return [
        ...handoffOverview(theme, inner, input.draft, input.specification),
        ...(input.guidance ?? []).flatMap((line, i) =>
          wrapTextWithAnsi(
            theme.fg("muted", i === 0 ? "Guidance  " : "  ") + reviewContextValue(line),
            inner,
          ),
        ),
        ...(input.publishSpecification === true
          ? wrapTextWithAnsi(
              "This approval records the specification on the root bead and queues the proposed work.",
              inner,
            )
          : []),
        ...(input.startSupervision === true
          ? wrapTextWithAnsi(
              "Studio starts the lead’s supervision goal after Beads confirms the graph.",
              inner,
            )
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
        ...wrapTextWithAnsi(
          theme.fg("muted", "Project  ") + reviewContextValue(input.project),
          inner,
        ),
        ...wrapTextWithAnsi(
          theme.fg("muted", "Beads  ") + reviewContextValue(input.sourceId),
          inner,
        ),
      ];
    case "Specification":
      return input.specification === undefined
        ? wrapTextWithAnsi("Recovery of the previously approved handoff", inner)
        : specificationTextRows(input.specification).flatMap((row, index, rows) => {
            if (typeof row === "string") {
              return wrapTextWithAnsi(selectorText(row), inner);
            }

            if ("heading" in row) {
              return wrapTextWithAnsi(reviewHeading(theme, row.heading), inner);
            }

            const previous = rows[index - 1];
            const separate =
              row.kind === "requirement" &&
              typeof previous === "object" &&
              "bullet" in previous &&
              previous.kind === "requirement";

            return [
              ...(separate ? [reviewRule(theme, inner)] : []),
              ...reviewBullet(theme, inner, row.bullet, row.id),
            ];
          });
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
  keys = defaultPaneKeybindings.handoff,
  workspace = false,
) {
  let section = 0;
  let offset = 0;
  let maximum = 0;
  let page = 1;
  let content: { section: ReviewSection; width: number; lines: string[] } | undefined;
  let displayed = false;
  let settled = false;
  const close = (confirmed: boolean) => {
    if (settled) {
      return;
    }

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
      const paint = (text: string) => paintPaneLine(theme, "customMessageBg", text);
      const unavailable = () => {
        displayed = false;
        const cancel =
          width >= 13 ? paneKeyHint(keys.close, "to cancel") : paneKeyLabel(keys.close);
        const lines = rows > 1 ? ["Enlarge pane to review", cancel] : [cancel];

        return Array.from({ length: rows }, (_, index) =>
          paint(truncateToWidth(lines[index] ?? "", width, "…", true)),
        );
      };
      if (width < 24 || rows < 6) {
        return unavailable();
      }

      const inner = width - 4;
      const frame = (text: string) => theme.fg("border", text);
      const framed = (line: string) =>
        paint(frame("│ ") + truncateToWidth(line, inner, "", true) + frame(" │"));
      const title = truncateToWidth(
        `Approve ${selectorText(input.title).replace(/\s+/gu, " ")}`,
        width - 6,
        "…",
      );
      const titleHighlight = theme.inverse(theme.fg("borderAccent", theme.bold(title)));
      const header =
        frame("╭─ ") + titleHighlight + frame(` ${"─".repeat(width - 5 - visibleWidth(title))}╮`);
      const steps = sections
        .map((name, i) => (i === section ? theme.bold(`▸ ${name}`) : theme.fg("muted", name)))
        .join("   ");
      const sectionName = sections[section] ?? "Overview";
      if (content?.width !== inner || content.section !== sectionName) {
        if (content && content.width !== inner) {
          offset = 0;
        }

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
            ? "to approve and queue work"
            : "to create tasks and implement"
          : `to review ${nextSection.toLowerCase()}`;
      const finalFooter = reviewFooter(
        theme,
        inner,
        paneKeyHint(keys.activate, lastAction),
        paneKeyHint(keys.activate, nextSection === undefined ? "to approve" : nextSection),
        keys,
        section > 0,
      );
      const more = paneKeyHint(keys.activate, "for more");
      const moreFooter = reviewFooter(theme, inner, more, more, keys, section > 0);
      // Both footers share a page height so wrapping the final action cannot
      // move the last evidence row past the furthest reachable scroll offset.
      const spacer = workspace ? [] : [framed("")];
      const chrome = 3 + spacer.length;
      page = rows - chrome - Math.max(finalFooter.length, moreFooter.length);
      if (page < 1) {
        return unavailable();
      }

      maximum = Math.max(0, body.length - page);
      offset = Math.min(offset, maximum);
      const footerLines = offset === maximum ? finalFooter : moreFooter;
      const viewport = body.slice(offset, offset + page);
      // Pi composites only the rows returned by the overlay. Paint all rows so
      // even the shortest page hides the transcript, editor and inactive cursor.
      const fill = Array<string>(rows - chrome - viewport.length - footerLines.length).fill("");
      displayed = true;

      return [
        paint(header),
        framed(progress),
        ...spacer,
        ...[...viewport, ...fill, ...footerLines].map(framed),
        paint(frame(`╰${"─".repeat(width - 2)}╯`)),
      ];
    },
    handleInput(input: string) {
      if (settled) {
        return;
      }

      if (matchesPaneKey(input, keys.close)) {
        close(false);
        return;
      }

      if (!displayed) {
        return;
      }

      if (matchesPaneKey(input, keys.activate)) {
        if (offset < maximum) {
          offset = Math.min(maximum, offset + page);
        } else if (section < sections.length - 1) {
          go(section + 1);
        } else {
          close(true);
          return;
        }
      } else if (matchesPaneKey(input, keys.pageDown)) {
        offset = Math.min(maximum, offset + page);
      } else if (matchesPaneKey(input, keys.pageUp)) {
        offset = Math.max(0, offset - page);
      } else if (matchesPaneKey(input, keys.down)) {
        offset = Math.min(maximum, offset + 1);
      } else if (matchesPaneKey(input, keys.up)) {
        offset = Math.max(0, offset - 1);
      } else if (matchesPaneKey(input, keys.back) && section > 0) {
        go(section - 1);
      } else {
        return;
      }

      displayed = false;
      requestRender();
    },
    dispose() {
      close(false);
    },
  };
}

export function reviewHandoff(
  ctx: ExtensionContext,
  input: HandoffReview,
  keybindings = defaultPaneKeybindings,
): Promise<boolean> {
  const keys = keybindings.handoff;
  if (input.specification !== undefined) {
    return showWorkspace(
      ctx,
      false,
      (tui, theme, done, height) =>
        createHandoffReview(
          input,
          theme,
          height,
          done,
          () => {
            tui.requestRender();
          },
          keys,
          true,
        ),
      keybindings.workspace,
      { kind: "permission", message: `Approve ${input.title}` },
    );
  }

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
        keys,
      ),
    {
      ...reviewViewport,
      blocked: { kind: "permission", message: `Approve ${input.title}` },
    },
  );
}
