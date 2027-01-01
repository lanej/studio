import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  framePaneRows,
  paintPaneLine,
  paneMouse,
  reviewViewport,
} from "../components/floating-pane.ts";
import { NavigationKey } from "../components/navigation.ts";
import { reviewChoiceRows, reviewFieldRows } from "../components/review-content.ts";

export interface ApprovalRequest {
  blockedReason: string;
  action: string;
  rationale: string;
}

export type ApprovalDecision = { decision: "approved" } | { decision: "denied"; notes?: string };

export const approvalTextLimit = 2000;

const actions = [
  { label: "Approve", tone: "positive", glyph: "✓" },
  { label: "Deny", tone: "negative", glyph: "✕" },
  { label: "Deny with notes", tone: "negative", glyph: "✎", withNotes: true },
] as const;

type Action = (typeof actions)[number]["label"];

export async function reviewUserApproval(
  ctx: Pick<ExtensionContext, "ui">,
  request: ApprovalRequest,
  signal?: AbortSignal,
): Promise<ApprovalDecision | undefined> {
  const aborted = () => signal?.aborted === true;
  if (aborted()) {
    return undefined;
  }

  const decision = await ctx.ui.custom<ApprovalDecision | undefined>(
    (tui, theme, _keys, done) => {
      const notes = new Input({
        prompt: "› ",
        placeholder: "Tell the agent what to change",
        placeholderStyle: (text) => theme.fg("muted", text),
      });
      // Lead with what the operator is authorizing; distinguish permission risk from rationale.
      const fields = [
        { label: "Proposed action", value: request.action, kind: "primary" },
        { label: "Why it was blocked", value: request.blockedReason, kind: "warning" },
        { label: "Why this action is needed", value: request.rationale, kind: "context" },
      ] as const;

      const cancel = () => {
        done(undefined);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      if (aborted()) {
        queueMicrotask(cancel);
      }

      let focused = false;
      let editing = false;
      let noteError: string | undefined;
      let selected: Action | undefined;
      let offset = 0;
      let maximum = 0;
      let page = 1;
      let reviewedThrough = 0;
      let fullyReviewed = false;
      let visible = false;
      let lastWidth = 0;

      notes.onSubmit = (value) => {
        const text = value.trim();
        if (text.length === 0) {
          noteError = "Enter a note to send with your denial.";
        } else if (text.length > approvalTextLimit) {
          noteError = "Use at most 2000 characters.";
        } else {
          done({ decision: "denied", notes: text });
        }
      };

      const scroll = (delta: number) => {
        offset = Math.max(0, Math.min(maximum, offset + delta));
      };
      const move = (direction: number) => {
        const start =
          selected === undefined
            ? direction > 0
              ? -1
              : 0
            : actions.findIndex(({ label }) => label === selected);
        selected = actions[(start + direction + actions.length) % actions.length]?.label;
      };

      return {
        capturesViewportInput: true,
        get focused() {
          return focused;
        },
        set focused(value: boolean) {
          focused = value;
          notes.focused = value && editing;
        },
        invalidate() {
          notes.invalidate();
        },
        render(width) {
          visible = width >= 30 && tui.terminal.rows >= 9;
          if (!visible) {
            return [truncateToWidth(theme.fg("warning", "Resize to review · Esc cancel"), width)];
          }

          const frameWidth = Math.min(86, width);
          const inner = frameWidth - 4;
          if (lastWidth !== inner) {
            offset = 0;
            reviewedThrough = 0;
            lastWidth = inner;
          }

          const details = reviewFieldRows(theme, fields, inner);
          const actionRows = editing
            ? [
                theme.fg("muted", theme.bold("Denial notes")),
                ...notes.render(inner),
                noteError === undefined ? "" : theme.fg("error", noteError),
              ]
            : reviewChoiceRows(theme, actions, selected, inner);
          // Reserve a stable action bar and feedback row even while details scroll.
          page = Math.max(1, Math.min(details.length, tui.terminal.rows - actionRows.length - 4));
          maximum = details.length - page;
          offset = Math.min(offset, maximum);
          if (offset <= reviewedThrough) {
            reviewedThrough = Math.max(reviewedThrough, offset + page);
          }

          fullyReviewed = reviewedThrough >= details.length;
          const more =
            maximum > 0
              ? ` · ${String(offset + 1)}–${String(offset + page)}/${String(details.length)}`
              : "";
          const scrollHint = maximum > 0 ? " · j/k Scroll" : "";
          const fullHints = `Tab or ←/→ Choose · ↵ Select · Esc Cancel${scrollHint}`;
          const hints = editing
            ? "↵ Send · Esc Back"
            : visibleWidth(fullHints) <= frameWidth - 6
              ? fullHints
              : `Tab · ↵ · Esc${scrollHint}`;
          const reviewState = editing
            ? theme.fg("muted", "Explain the denial")
            : fullyReviewed
              ? theme.fg("muted", "Choose a response")
              : theme.fg("warning", "Scroll to review before Approve");

          return framePaneRows({
            width: frameWidth,
            title:
              theme.fg("warning", "◇") +
              theme.fg("text", theme.bold(" User Approval")) +
              theme.fg("muted", more),
            body: [
              ...details.slice(offset, offset + page),
              theme.fg("border", "─".repeat(inner)),
              reviewState,
              ...actionRows,
            ],
            footer: theme.fg("muted", hints),
            border: (text) => theme.fg("border", text),
          }).map(
            (line) =>
              " ".repeat(Math.floor((width - frameWidth) / 2)) +
              paintPaneLine(theme, "userMessageBg", line),
          );
        },
        handleMouse(event) {
          return paneMouse(event, scroll);
        },
        handleInput(input) {
          if (matchesKey(input, NavigationKey.Cancel)) {
            cancel();
            return;
          }

          if (matchesKey(input, NavigationKey.Escape)) {
            if (!editing) {
              cancel();
              return;
            }

            editing = false;
            notes.focused = false;
            noteError = undefined;
          } else if (!visible) {
            return;
          } else if (editing) {
            noteError = undefined;
            notes.handleInput(input);
          } else if (
            matchesKey(input, NavigationKey.Tab) ||
            matchesKey(input, NavigationKey.Right)
          ) {
            move(1);
          } else if (
            matchesKey(input, NavigationKey.PreviousTab) ||
            matchesKey(input, NavigationKey.Left)
          ) {
            move(-1);
          } else if (
            matchesKey(input, NavigationKey.VimDown) ||
            matchesKey(input, NavigationKey.Down)
          ) {
            scroll(1);
          } else if (
            matchesKey(input, NavigationKey.VimUp) ||
            matchesKey(input, NavigationKey.Up)
          ) {
            scroll(-1);
          } else if (matchesKey(input, "pageDown")) {
            scroll(page);
          } else if (matchesKey(input, "pageUp")) {
            scroll(-page);
          } else if (matchesKey(input, NavigationKey.Enter)) {
            if (selected === "Approve" && fullyReviewed) {
              done({ decision: "approved" });
            }

            if (selected === "Deny") {
              done({ decision: "denied" });
            }

            if (selected === "Deny with notes") {
              editing = true;
              notes.focused = focused;
            }
          }

          tui.requestRender();
        },
        dispose() {
          signal?.removeEventListener("abort", cancel);
          cancel();
        },
      };
    },
    { ...reviewViewport, blocked: { kind: "permission", message: "User approval required" } },
  );
  return aborted() ? undefined : decision;
}
