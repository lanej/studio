import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Text, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { z } from "zod";
import { inlayText } from "../code-intelligence/diff.ts";

const previewLines = 5;
const timerState = z.object({
  startedAt: z.number(),
  endedAt: z.number().optional(),
});

export function shellElapsed(timerText: string | undefined, durationMs: number | undefined, state: unknown) {
  if (durationMs === undefined) {
    const clock = timerState.safeParse(state);
    if (clock.success) durationMs = (clock.data.endedAt ?? Date.now()) - clock.data.startedAt;
  }
  return durationMs !== undefined && durationMs >= 1000 ? timerText?.replace(/^Took /u, "") : undefined;
}

function appendMetadata(rows: readonly string[], label: string, width: number): readonly string[] {
  if (label === "") return rows;
  const labelWidth = visibleWidth(label);
  if (labelWidth > width) return [...rows, ...wrapTextWithAnsi(label, Math.max(1, width))];
  const last = rows.at(-1)?.trimEnd() ?? "";
  const gap = width - labelWidth - visibleWidth(last);
  if (gap >= 2 || last === "") return [...rows.slice(0, -1), last + " ".repeat(gap) + label];
  return [...rows, " ".repeat(width - labelWidth) + label];
}

// Pi renders the call and its result as siblings. The result supplies a label
// measured at render time so its hidden-row count follows terminal resizes.
export class ShellCommandHeader extends Text {
  metadata: ((width: number) => string) | undefined;

  override render(width: number): readonly string[] {
    return appendMetadata(super.render(width), this.metadata?.(width) ?? "", width);
  }
}

export function shellOutputPreview(
  output: string,
  theme: Theme,
  {
    expanded,
    tokens,
    elapsed,
    failed,
    exitCode,
    header,
  }: {
    expanded: boolean;
    tokens: number | undefined;
    elapsed: string | undefined;
    failed: boolean;
    exitCode: string | undefined;
    header: ShellCommandHeader | undefined;
  },
): Component {
  const text = new Text(output, 0, 0);
  const metadata = (width: number) => {
    const hidden = expanded ? 0 : Math.max(0, text.render(width).length - previewLines);
    const count = hidden > 0 ? `${hidden.toString()} more ${hidden === 1 ? "line" : "lines"}` : "";
    const size = tokens === undefined ? "" : `≈${tokens.toString()} tokens`;
    const fields = exitCode === undefined ? [] : [`exit ${exitCode}`];
    const ordered = failed ? [elapsed, count, size] : [count, size, elapsed];
    for (const field of ordered) {
      if (field !== undefined && field !== "" && visibleWidth([...fields, field].join(" · ")) <= width)
        fields.push(field);
    }
    return fields.length > 0 ? inlayText(theme, fields.join(" · ")) : "";
  };
  if (header) header.metadata = metadata;

  return {
    invalidate() {
      text.invalidate();
    },
    render(width) {
      const rows = text.render(width);
      const visible = expanded ? rows : rows.slice(-previewLines);
      return header ? visible : [...appendMetadata([], metadata(width), width), ...visible];
    },
  };
}
