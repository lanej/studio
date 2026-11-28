import { getMarkdownTheme, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, matchesKey, Text, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { floatingPaneHeight, floatingPaneOptions, framePaneRows, paintPaneLine, paneMouse } from "./floating-pane.ts";
import { NavigationKey } from "./runtime.ts";
import { renderPlanReview, type PlanReview } from "./plan-review.ts";

type CustomContext = { ui: Pick<ExtensionContext["ui"], "custom"> };
type PanelTheme = Pick<Theme, "fg" | "bold">;
export type PanelContent = (theme: PanelTheme) => Component;

export function markdownGlyphTheme(paint: (glyph: string) => string | undefined) {
  const theme = getMarkdownTheme();
  return { ...theme, code: (text: string) => paint(text) ?? theme.code(text) };
}

export function markdownPanel(
  lead: string,
  primary: string,
  secondary = "",
  appendix = "",
  theme = getMarkdownTheme(),
): Component {
  const block = (source: string) => new Markdown(selectorText(source), 0, 0, theme);
  const heading = block(lead);
  const main = block(primary);
  const context = block(secondary);
  const trailing = block(appendix);
  return {
    invalidate() {
      heading.invalidate();
      main.invalidate();
      context.invalidate();
      trailing.invalidate();
    },
    render(width) {
      if (width <= 0) return [];
      const intro = heading.render(width);
      const gap = intro.length > 0 && primary.length > 0 ? [""] : [];
      const end = appendix.length === 0 ? [] : ["", ...trailing.render(width)];
      if (width < 84 || secondary.length === 0)
        return [
          ...intro,
          ...gap,
          ...main.render(width),
          ...(secondary.length === 0 ? [] : ["", ...context.render(width)]),
          ...end,
        ];
      const gutter = 4;
      const leftWidth = Math.floor((width - gutter) * 0.56);
      const left = main.render(leftWidth);
      const right = context.render(width - leftWidth - gutter);
      const columns = Array.from({ length: Math.max(left.length, right.length) }, (_, row) => {
        const line = left[row] ?? "";
        return right[row] === undefined
          ? line
          : line + " ".repeat(Math.max(0, leftWidth + gutter - visibleWidth(line))) + right[row];
      });
      return [...intro, ...gap, ...columns, ...end];
    },
  };
}
// Editor-slot components can be clipped by retained widgets. These modal views own
// an explicit terminal region, so content and action rows share the same height budget.
const documentOverlay = {
  overlay: true,
  overlayOptions: { width: "100%", maxHeight: "100%", margin: 1 },
} as const;

export async function showTask(
  ctx: CustomContext,
  details: string | PanelContent,
  layout: "inline" | "floating" = "inline",
): Promise<void> {
  const floating = layout === "floating";
  await ctx.ui.custom<undefined>(
    (tui, theme, _keys, done) => {
      const text = typeof details === "string" ? new Text(theme.fg("text", details), 0, 0) : details(theme);
      let offset = 0;
      let maximum = 0;
      return {
        invalidate() {
          text.invalidate();
        },
        render(width) {
          const inner = floating ? Math.max(1, width - 4) : width;
          const lines = text.render(inner);
          const height = floating
            ? Math.max(0, floatingPaneHeight(tui.terminal.rows) - 2)
            : Math.max(1, tui.terminal.rows - 2);
          maximum = Math.max(0, lines.length - height);
          offset = Math.min(offset, maximum);
          const visible = lines.slice(offset, offset + height);
          return floating
            ? framePaneRows({
                body: visible,
                footer: theme.fg("muted", maximum > 0 ? "j/k scroll   Esc close" : "Esc close"),
                width,
                border: (line) => theme.fg("border", line),
              })
                .slice(0, floatingPaneHeight(tui.terminal.rows))
                .map((line) => paintPaneLine(theme, "userMessageBg", line))
            : visible;
        },
        handleMouse(event) {
          if (!floating) return undefined;
          return paneMouse(event, (delta) => {
            offset = Math.max(0, Math.min(maximum, offset + delta));
          });
        },
        handleInput(input) {
          if (
            matchesKey(input, NavigationKey.Escape) ||
            matchesKey(input, NavigationKey.Enter) ||
            matchesKey(input, NavigationKey.Cancel)
          )
            done(undefined);
          else if (matchesKey(input, NavigationKey.Down) || matchesKey(input, NavigationKey.VimDown))
            offset = Math.min(maximum, offset + 1);
          else if (matchesKey(input, NavigationKey.Up) || matchesKey(input, NavigationKey.VimUp))
            offset = Math.max(0, offset - 1);
          tui.requestRender();
        },
      };
    },
    floating ? { overlay: true, overlayOptions: floatingPaneOptions } : documentOverlay,
  );
}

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
  if (typeof details !== "object")
    return {
      left:
        typeof details === "string"
          ? new Text(selectorText(details), 0, 0).render(width)
          : details(theme).render(width),
      leftWidth: width,
    };

  const leftWidth = split ? Math.floor((width - reviewColumnGap) * 0.4) : width;
  const rightWidth = split ? width - reviewColumnGap - leftWidth : width;
  const plan = renderPlanReview(details, theme, leftWidth, rightWidth);
  if (split) return { left: plan.overview, leftWidth, right: plan.details };
  const left = plan.details.length === 0 ? plan.overview : [...plan.overview, "", ...plan.details];
  return { left, leftWidth };
}

function approvalRows(body: ApprovalBody, theme: PanelTheme, offset: number, height: number): string[] {
  const start = Math.min(offset, Math.max(0, body.left.length - height));
  const left = body.left.slice(start, start + height);
  if (!body.right) return left;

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
): Promise<boolean> {
  return ctx.ui.custom<boolean>(
    (tui, theme, _keys, done) => createPlanApproval(tui, theme, done, heading, details, action, evidence),
    {
      ...(typeof details !== "object"
        ? documentOverlay
        : {
            overlay: true,
            overlayOptions: {
              anchor: "top-left",
              width: "100%",
              maxHeight: "100%",
            },
          }),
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
      if (width < 1) return [];

      const rows = tui.terminal.rows;
      if (rows < (fullScreen ? 4 : framed ? 7 : 5) || (framed && width < 5))
        return [truncateToWidth(theme.fg("warning", "Enlarge terminal to review · Esc cancel"), width)];

      const split = fullScreen && width >= planReviewBreakpoint;
      const inner = framed ? width - 4 : width;
      if (width !== lastWidth) {
        // Rewrapped content has new line positions, so show it from the start.
        offset = 0;
        summaryOffset = 0;
        rendered = undefined;
        lastWidth = width;
      }
      rendered ??= approvalBody(viewingEvidence ? (evidence ?? details) : details, theme, inner, split);
      const spacer = fullScreen && rows >= 5 ? [""] : [];
      const showToggle = evidence !== undefined && !viewingEvidence;
      const combinedToggle =
        typeof details === "function" &&
        inner >=
          Math.max(`Enter ${action}`.length, "Enter next page".length) + "   Tab property evidence   Esc cancel".length;
      const hasToggleRow = showToggle && !combinedToggle;
      page = fullScreen ? rows - 3 - spacer.length : Math.max(1, rows - (hasToggleRow ? 6 : 5) + Number(!framed));
      maximum = Math.max(0, rendered.left.length - page, (rendered.right?.length ?? 0) - page);
      offset = Math.min(offset, maximum);
      renderedOffset = offset;
      const endDisplayed = offset === maximum;
      const body = approvalRows(rendered, theme, offset, page);
      if (fullScreen) body.push(...Array<string>(page - body.length).fill(""));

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
      const toggleHint = hasToggleRow ? [truncateToWidth(theme.fg("muted", "Tab property evidence"), inner)] : [];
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
      if (offset !== renderedOffset) return;
      if (evidence !== undefined && matchesKey(input, NavigationKey.Tab)) {
        if (!viewingEvidence) summaryOffset = offset;
        viewingEvidence = !viewingEvidence;
        offset = viewingEvidence ? 0 : summaryOffset;
        rendered = undefined;
        renderedOffset = undefined;
      } else if (matchesKey(input, NavigationKey.Enter)) {
        if (viewingEvidence) return;
        if (offset === maximum) done(true);
        else offset = Math.min(maximum, offset + Math.max(1, page - 1));
      } else if (matchesKey(input, NavigationKey.Down) || matchesKey(input, NavigationKey.VimDown)) {
        offset = Math.min(maximum, offset + 1);
      } else if (matchesKey(input, NavigationKey.Up) || matchesKey(input, NavigationKey.VimUp)) {
        offset = Math.max(0, offset - 1);
      }
      tui.requestRender();
    },
    dispose() {
      if (fullScreen) done(false);
    },
  };
}
