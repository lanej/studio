import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Text,
  sliceByColumn,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { z } from "zod";
import { inlayText } from "../code-intelligence/diff.ts";
import { analyzeShell } from "../code-intelligence/shell-syntax.ts";
import { highlightLanguage } from "../code-intelligence/languages/highlight.ts";
import type { ShellHeredocs } from "../code-intelligence/shell-heredoc.ts";

export function isBunCall(tool: string, command: string): boolean {
  return (
    ["bash", "Bash", "shell_command"].includes(tool) &&
    command.includes("bun") &&
    analyzeShell(command)?.styles.some((style) => style.role === "bunScript") === true
  );
}

function highlightHeredocLines(lines: string[], heredocs: ShellHeredocs): string[] {
  // Keep the shell grammar from interpreting quotes or comments in another language.
  const shell = [...lines];
  for (const { startRow, endRow } of heredocs.documents) {
    shell.fill("", startRow, endRow);
  }
  const highlighted = highlightLanguage(shell.join("\n"), "bash");
  for (const { startRow, endRow, language } of heredocs.documents) {
    if (startRow === endRow) {
      continue;
    }

    const body = lines.slice(startRow, endRow).join("\n");
    highlighted.splice(startRow, endRow - startRow, ...highlightLanguage(body, language));
  }
  return highlighted;
}

export function highlightShellCommand(
  command: string,
  theme: Theme,
  heredocs?: ShellHeredocs,
  previews?: ReadonlyMap<number, string>,
): string {
  const lines = command.split("\n");
  const highlighted = heredocs
    ? highlightHeredocLines(lines, heredocs)
    : highlightLanguage(command, "bash");
  const styles = analyzeShell(command)?.styles;
  if (!styles) {
    return highlighted.join("\n");
  }

  return highlightSpans(lines, highlighted, styles, (style) => {
    if (style.role !== "bunScript") {
      return theme.fg(
        style.role,
        style.role === "syntaxFunction" ? theme.bold(style.raw) : style.raw,
      );
    }

    const formatted = previews?.get(style.start);
    const script = highlightLanguage(formatted ?? style.raw, "typescript");
    return formatted === undefined ? script.join("\n") : `\n  ${script.join("\n  ")}\n`;
  });
}

// Keep surrounding syntax, including quote colors, from the full outer grammar.
// Offsets are in source characters. ANSI slicing uses terminal columns.
export function highlightSpans<T extends { start: number; raw: string }>(
  lines: string[],
  highlighted: string[],
  styles: readonly T[],
  paint: (style: T) => string,
): string {
  if (styles.length === 0 || styles.length > 256) {
    return highlighted.join("\n");
  }

  let offset = 0;
  let cursor = 0;
  let index = 0;
  let rendered = "";
  // A single program may span several shell lines. Resume at its closing quote.
  for (const [row, line] of lines.entries()) {
    const syntax = highlighted[row] ?? line;
    const stop = offset + line.length;
    const column = (position: number) => visibleWidth(line.slice(0, position - offset));
    while (index < styles.length) {
      const style = styles[index];
      if (!style || style.start > stop) {
        break;
      }

      const start = column(cursor);
      rendered += sliceByColumn(syntax, start, column(style.start) - start);
      rendered += paint(style);
      cursor = style.start + style.raw.length;
      index++;
    }
    if (cursor <= stop) {
      rendered += sliceByColumn(syntax, column(cursor), Infinity);
      if (row < lines.length - 1) {
        rendered += "\n";
      }

      cursor = stop + 1;
    }

    offset = stop + 1;
  }
  return rendered;
}

const previewLines = 5;
const timerState = z.object({
  startedAt: z.number(),
  endedAt: z.number().optional(),
});

export function shellElapsed(
  timerText: string | undefined,
  durationMs: number | undefined,
  state: unknown,
) {
  if (durationMs === undefined) {
    const clock = timerState.safeParse(state);
    if (clock.success) {
      durationMs = (clock.data.endedAt ?? Date.now()) - clock.data.startedAt;
    }
  }

  return durationMs !== undefined && durationMs >= 1000
    ? timerText?.replace(/^Took /u, "")
    : undefined;
}

function appendMetadata(rows: readonly string[], label: string, width: number): readonly string[] {
  if (label === "") {
    return rows;
  }

  const labelWidth = visibleWidth(label);
  if (labelWidth > width) {
    return [...rows, ...wrapTextWithAnsi(label, Math.max(1, width))];
  }

  const last = rows.at(-1)?.trimEnd() ?? "";
  const gap = width - labelWidth - visibleWidth(last);
  if (gap >= 2 || last === "") {
    return [...rows.slice(0, -1), last + " ".repeat(gap) + label];
  }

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
      if (
        field !== undefined &&
        field !== "" &&
        visibleWidth([...fields, field].join(" · ")) <= width
      ) {
        fields.push(field);
      }
    }
    return fields.length > 0 ? inlayText(theme, fields.join(" · ")) : "";
  };
  if (header) {
    header.metadata = metadata;
  }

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
