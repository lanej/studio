import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";

/** A review field's kind describes its meaning, never its position or column. */
export interface ReviewField {
  label: string;
  value: string;
  kind: "primary" | "warning" | "context";
}

/** Shared atoms for review surfaces: quiet labels, meaningful signals, and legible values. */
export function reviewFieldRows(
  theme: Pick<Theme, "fg" | "bold">,
  fields: readonly ReviewField[],
  width: number,
): string[] {
  return fields.flatMap(({ label, value, kind }, index) => {
    const marker =
      kind === "warning"
        ? theme.fg("warning", "!")
        : kind === "primary"
          ? theme.fg("accent", "›")
          : theme.fg("muted", "·");
    const heading = `${marker} ${theme.fg("muted", theme.bold(label))}`;
    const content = kind === "primary" ? theme.bold(value) : value;

    return [
      ...(index === 0 ? [] : [""]),
      heading,
      ...new Text(theme.fg("text", content), 1, 0).render(width),
    ];
  });
}

/** Color communicates action intent; the selection marker communicates keyboard focus. */
export interface ReviewChoice {
  label: string;
  tone: "positive" | "negative" | "neutral";
  glyph: string;
  withNotes?: boolean;
}

/** Use distinct, elevated action surfaces. Never imply a completed result from an offered action. */
export function reviewChoiceRows(
  theme: Pick<Theme, "fg" | "bg" | "bold">,
  choices: readonly ReviewChoice[],
  selected: string | undefined,
  width: number,
): string[] {
  const items = choices.map(({ label, tone, glyph, withNotes }) => {
    const active = label === selected;
    const ink = tone === "positive" ? "success" : tone === "negative" ? "error" : "text";
    const mark = withNotes === true ? theme.fg("warning", glyph) : theme.fg(ink, glyph);
    const caption = theme.fg(ink, active ? theme.bold(label) : label);
    const focus = active ? theme.fg("borderAccent", "›") : " ";
    const choice = ` ${focus} ${mark} ${caption} `;
    return theme.bg(active ? "selectedBg" : "toolPendingBg", choice);
  });
  const line = items.join(" ");
  return visibleWidth(line) <= width ? [line] : items;
}
