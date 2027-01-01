import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  Text,
  truncateToWidth,
  visibleWidth,
  type Component,
} from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { framePaneRows, reviewViewport } from "../components/floating-pane.ts";
import { NavigationKey } from "../components/navigation.ts";
import type { PaneKeybindings } from "../components/pane-keybindings.ts";
import type { PanelContent } from "../components/panels.ts";
import { showWorkspace } from "../components/workspace.ts";
import { renderPlanReview, type PlanReview } from "./review.ts";

type CustomContext = { ui: Pick<ExtensionContext["ui"], "custom"> };

type PanelTheme = Pick<Theme, "fg" | "bold">;

const planReviewBreakpoint = 100;
const reviewColumnGap = 5;

interface ApprovalBody {
  left: readonly string[];
  leftWidth: number;
  right?: readonly string[];
}

function approvalBody(
  details: string | PanelContent | PlanReview,
  theme: PanelTheme,
  width: number,
  split: boolean,
): ApprovalBody {
  if (typeof details !== "object") {
    return {
      left:
        typeof details === "string"
          ? new Text(selectorText(details), 0, 0).render(width)
          : details(theme).render(width),
      leftWidth: width,
    };
  }

  const leftWidth = split ? Math.floor((width - reviewColumnGap) * 0.4) : width;
  const rightWidth = split ? width - reviewColumnGap - leftWidth : width;
  const plan = renderPlanReview(details, theme, leftWidth, rightWidth);
  if (split) {
    return { left: plan.overview, leftWidth, right: plan.details };
  }

  const left = plan.details.length === 0 ? plan.overview : [...plan.overview, "", ...plan.details];
  return { left, leftWidth };
}

function approvalRows(
  body: ApprovalBody,
  theme: PanelTheme,
  offset: number,
  height: number,
): string[] {
  const start = Math.min(offset, Math.max(0, body.left.length - height));
  const left = body.left.slice(start, start + height);
  if (!body.right) {
    return left;
  }

  const rightStart = Math.min(offset, Math.max(0, body.right.length - height));
  const right = body.right.slice(rightStart, rightStart + height);
  const divider = `  ${theme.fg("border", "│")}  `;

  return Array.from({ length: Math.max(left.length, right.length) }, (_, row) => {
    const line = left[row] ?? "";
    const fill = " ".repeat(body.leftWidth - visibleWidth(line));
    return line + fill + divider + (right[row] ?? "");
  });
}

export async function reviewPlan(
  ctx: CustomContext,
  heading: string,
  details: string | PanelContent | PlanReview,
  action: string,
  evidence?: string | PanelContent,
  workspace?: PaneKeybindings["workspace"],
): Promise<boolean> {
  if (workspace) {
    return showWorkspace(
      ctx,
      false,
      (tui, theme, done, height) =>
        createPlanApproval(tui, theme, done, heading, details, action, evidence, height),
      workspace,
      { kind: "permission", message: heading },
    );
  }

  return ctx.ui.custom<boolean>(
    (tui, theme, _keys, done) =>
      createPlanApproval(tui, theme, done, heading, details, action, evidence),
    {
      ...reviewViewport,
      blocked: { kind: "permission", message: heading },
    },
  );
}

export function createPlanApproval(
  tui: { terminal: { readonly rows: number }; requestRender: () => void },
  theme: PanelTheme,
  done: (decision: boolean) => void,
  heading: string,
  details: string | PanelContent | PlanReview,
  action: string,
  evidence?: string | PanelContent,
  height = () => tui.terminal.rows,
): Component & { dispose(): void } {
  const title = selectorText(heading).replace(/\s+/gu, " ");
  const fullScreen = typeof details === "object";
  const framed = typeof details !== "string";
  let rendered: ApprovalBody | undefined;
  let lastWidth: number | undefined;
  let offset = 0;
  let maximum = 0;
  let page = 1;
  let renderedOffset: number | undefined;
  let viewingEvidence = false;
  let summaryOffset = 0;

  return {
    invalidate() {
      rendered = undefined;
      renderedOffset = undefined;
    },
    render(width) {
      renderedOffset = undefined;
      if (width < 1) {
        return [];
      }

      const rows = height();
      if (rows < (fullScreen ? 4 : framed ? 7 : 5) || (framed && width < 5)) {
        return [
          truncateToWidth(theme.fg("warning", "Enlarge terminal to review · Esc cancel"), width),
        ];
      }

      const split = fullScreen && width >= planReviewBreakpoint;
      const inner = framed ? width - 4 : width;
      if (width !== lastWidth) {
        // Rewrapped content has new line positions, so show it from the start.
        offset = 0;
        summaryOffset = 0;
        rendered = undefined;
        lastWidth = width;
      }

      rendered ??= approvalBody(
        viewingEvidence ? (evidence ?? details) : details,
        theme,
        inner,
        split,
      );
      const spacer = fullScreen && rows >= 5 ? [""] : [];
      const showToggle = evidence !== undefined && !viewingEvidence;
      const combinedToggle =
        typeof details === "function" &&
        inner >=
          Math.max(`Enter ${action}`.length, "Enter next page".length) +
            "   Tab property evidence   Esc cancel".length;
      const hasToggleRow = showToggle && !combinedToggle;
      page = fullScreen
        ? rows - 3 - spacer.length
        : Math.max(1, rows - (hasToggleRow ? 6 : 5) + Number(!framed));
      maximum = Math.max(0, rendered.left.length - page, (rendered.right?.length ?? 0) - page);
      offset = Math.min(offset, maximum);
      renderedOffset = offset;
      const endDisplayed = offset === maximum;
      const body = approvalRows(rendered, theme, offset, page);
      if (fullScreen) {
        body.push(...Array<string>(page - body.length).fill(""));
      }

      const hint =
        typeof details === "function"
          ? viewingEvidence
            ? "j/k scroll   Tab summary   Esc cancel"
            : [
                endDisplayed ? `Enter ${action}` : "Enter next page",
                ...(showToggle && combinedToggle ? ["Tab property evidence"] : []),
                "Esc cancel",
              ].join("   ")
          : viewingEvidence
            ? "↑↓ scroll · Tab summary · Esc cancel"
            : endDisplayed
              ? `Enter ${action} · Esc cancel`
              : fullScreen
                ? "↑↓ scroll · Enter next page · Esc cancel"
                : "↓ More · Esc cancel";
      const compact = endDisplayed ? "Enter confirm · Esc cancel" : "↓ More · Esc cancel";
      const heading = theme.fg("accent", theme.bold(title));
      const instructions = truncateToWidth(
        theme.fg(
          endDisplayed && !viewingEvidence ? "accent" : "dim",
          !fullScreen || visibleWidth(hint) <= inner ? hint : compact,
        ),
        inner,
      );
      const toggleHint = hasToggleRow
        ? [truncateToWidth(theme.fg("muted", "Tab property evidence"), inner)]
        : [];

      return framed
        ? framePaneRows({
            title: heading,
            body: [...spacer, ...body, ...toggleHint, instructions],
            width,
            border: (line) => theme.fg("border", line),
          })
        : [truncateToWidth(heading, inner), ...body, ...toggleHint, instructions];
    },
    handleInput(input) {
      if (matchesKey(input, NavigationKey.Escape) || matchesKey(input, NavigationKey.Cancel)) {
        done(false);
        return;
      }

      // Buffered navigation cannot skip a page before the terminal displays it.
      if (offset !== renderedOffset) {
        return;
      }

      if (evidence !== undefined && matchesKey(input, NavigationKey.Tab)) {
        if (!viewingEvidence) {
          summaryOffset = offset;
        }

        viewingEvidence = !viewingEvidence;
        offset = viewingEvidence ? 0 : summaryOffset;
        rendered = undefined;
        renderedOffset = undefined;
      } else if (matchesKey(input, NavigationKey.Enter)) {
        if (viewingEvidence) {
          return;
        }

        if (offset === maximum) {
          done(true);
        } else {
          offset = Math.min(maximum, offset + Math.max(1, page - 1));
        }
      } else if (
        matchesKey(input, NavigationKey.Down) ||
        matchesKey(input, NavigationKey.VimDown)
      ) {
        offset = Math.min(maximum, offset + 1);
      } else if (matchesKey(input, NavigationKey.Up) || matchesKey(input, NavigationKey.VimUp)) {
        offset = Math.max(0, offset - 1);
      }

      tui.requestRender();
    },
    dispose() {
      if (fullScreen) {
        done(false);
      }
    },
  };
}
