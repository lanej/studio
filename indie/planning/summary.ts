import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { Lexer, Parser, TextRenderer } from "marked";

export const planSummaryGuidance =
  "Write concise Markdown. Start with one short outcome sentence on its own line. For additional constraints, leave a blank line and use a tight list with one '- ' bullet per point. Use **bold** for key labels and backticks for identifiers. Omit a Summary heading and avoid repeating the task list.";

/** Keep the saved Markdown out of the discovery name and the inspector frame. */
export function planSummaryTitle(summary: string): string {
  const first = selectorText(summary).trim().split("\n", 1)[0] ?? "";
  const block = Lexer.lex(first)[0];
  const text = block?.type === "heading" ? String(block.text) : first;
  const title = new Parser().parseInline(Lexer.lexInline(text), new TextRenderer()).trim();
  return title.length > 0 ? title : "Implementation plan";
}

/** A preview may drop paragraph spacing, but never join two list items into one row. */
export function renderPlanSummary(
  summary: string,
  width: number,
  {
    height = Infinity,
    color,
    title,
  }: { height?: number; color?: (text: string) => string; title?: string } = {},
): string[] {
  if (width < 1 || height < 1) {
    return [];
  }

  const block = new Markdown(
    selectorText(summary),
    0,
    0,
    getMarkdownTheme(),
    color ? { color } : undefined,
  );
  const lines = block.render(width).map((line) => truncateToWidth(line.trimEnd(), width, "…"));
  if (
    title !== undefined &&
    visibleWidth(title) + 6 <= width &&
    stripTerminalSequences(lines[0] ?? "") === title
  ) {
    lines.shift();
    if (lines[0] === "") {
      lines.shift();
    }
  }

  if (lines.length <= height) {
    return lines;
  }

  const compact = lines.filter((line) => visibleWidth(line) > 0);
  if (compact.length <= height) {
    return compact;
  }

  const last = truncateToWidth(compact[height - 1] ?? "", width - 1, "");
  return [...compact.slice(0, height - 1), `${last}…`];
}
