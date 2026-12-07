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
    return [...(index === 0 ? [] : [""]), heading, ...new Text(theme.fg("text", content), 1, 0).render(width)];
  });
}

/** Selection is a focus state, not a success or failure state. */
export function reviewChoiceRows(
  theme: Pick<Theme, "fg" | "bg" | "bold">,
  choices: readonly string[],
  selected: string | undefined,
  width: number,
): string[] {
  const items = choices.map((choice) =>
    choice === selected
      ? theme.bg("selectedBg", theme.fg("borderAccent", theme.bold(` › ${choice} `)))
      : theme.fg("text", `   ${choice} `),
  );
  const row = items.join(" ");
  return visibleWidth(row) <= width ? [row] : items;
}
