import type { Theme, ThemeBg } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { z } from "zod";
import { shellColorAnsi } from "./shell-palette.ts";

const offset = z.int().nonnegative();
const color = z
  .int()
  .min(-1)
  .max(256 + 0xffffff);
// The executor emits only bounded numeric ranges; persisted transcripts and
// extension-supplied details cross the same validation boundary on replay.
const ranges = z.array(z.tuple([offset, offset, z.int().min(0).max(63), color, color]));

type Range = z.infer<typeof ranges>[number];

function colorAnsi(theme: Theme, packed: number, background: boolean) {
  if (packed < 0) {
    return "";
  }

  const rgb = packed - 256;

  return shellColorAnsi(
    theme,
    rgb < 0 ? packed : [rgb >> 16, (rgb >> 8) & 255, rgb & 255],
    background,
  );
}

function paint(text: string, [, , attrs, fg, bg]: Range, theme: Theme, background: ThemeBg) {
  const attributes = [1, 2, 3, 4, 9, 7].filter((_, bit) => (attrs & (1 << bit)) !== 0);
  const prefix =
    (attributes.length > 0 ? `\x1b[${attributes.join(";")}m` : "") +
    colorAnsi(theme, fg, false) +
    colorAnsi(theme, bg, true);
  const styled = prefix + text + (attrs !== 0 ? "\x1b[22;23;24;27;29m" : "");

  // Restore the tool's surface after an explicit background inside the card.
  return (
    (fg < 0 ? theme.fg("toolOutput", styled) : `${styled}\x1b[39m`) +
    (bg < 0 ? "" : theme.getBgAnsi(background))
  );
}

export function shellStyleRows(
  output: string,
  original: string,
  metadata: unknown,
  theme: Theme,
  background: ThemeBg,
  displayedRows?: readonly string[],
): Map<number, string> {
  const rows = new Map<number, string>();
  if (!Array.isArray(metadata) || metadata.length === 0 || metadata.length > 1024) {
    return rows;
  }

  const parsed = ranges.safeParse(metadata);
  if (!parsed.success) {
    return rows;
  }

  let previous = 0;
  for (const [start, end] of parsed.data) {
    if (start < previous || start >= end || end > original.length) {
      return rows;
    }

    previous = end;
  }
  if (!original.startsWith(output)) {
    // Pi's display sanitizer removes carriage returns, binary NULs, and
    // Unicode interlinear annotation controls from model-visible text.
    const displayed = (text: string) =>
      text
        .replaceAll("\r", "")
        .replaceAll("\0", "")
        .replace(/[\ufff9-\ufffb]/gu, "");
    if (!displayed(original).startsWith(output)) {
      return rows;
    }

    let rawOffset = 0;
    let displayOffset = 0;
    for (const range of parsed.data) {
      const [from, to] = range;
      displayOffset += displayed(original.slice(rawOffset, from)).length;
      range[0] = displayOffset;
      displayOffset += displayed(original.slice(from, to)).length;
      range[1] = displayOffset;
      rawOffset = to;
    }
  }

  let start = 0;
  let index = 0;
  for (const [row, line] of output.split("\n").entries()) {
    const end = start + line.length;
    // A compact search row drops leading path components. Clip source ranges
    // in UTF-16 offsets so wide characters in that prefix cannot shift its colors.
    const rendered = displayedRows?.[row];
    const suffix =
      rendered === undefined || rendered === line ? line : stripTerminalSequences(rendered);
    const visibleStart = line.endsWith(suffix) ? end - suffix.length : end;
    let cursor = visibleStart;
    let styled = "";
    while (index < parsed.data.length) {
      const range = parsed.data[index];
      if (!range || range[0] >= end) {
        break;
      }

      const from = Math.max(visibleStart, range[0]);
      const to = Math.min(end, range[1]);
      if (from < to) {
        if (cursor < from) {
          styled += theme.fg("toolOutput", output.slice(cursor, from));
        }

        styled += paint(output.slice(from, to), range, theme, background);
        cursor = to;
      }

      if (range[1] > end) {
        break;
      }

      index++;
    }
    if (styled !== "") {
      rows.set(
        row,
        styled + (cursor < end ? theme.fg("toolOutput", output.slice(cursor, end)) : ""),
      );
    }

    start = end + 1;
  }
  return rows;
}
