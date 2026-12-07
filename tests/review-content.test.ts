import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { theme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { reviewChoiceRows, reviewFieldRows } from "../components/review-content.ts";

initTheme("dark", false);

await test("review fields prioritize the action, signal only the blocker, and wrap at narrow widths", () => {
  const fields = [
    { label: "Proposed action", value: "Publish release notes to the public project changelog.", kind: "primary" },
    { label: "Why it was blocked", value: "Publishing outside the workspace requires your consent.", kind: "warning" },
    { label: "Why this action is needed", value: "Make the migration steps available to users.", kind: "context" },
  ] as const;
  for (const width of [80, 36]) {
    const colored = reviewFieldRows(theme, fields, width);
    const plain = colored.map(stripTerminalSequences);
    const output = plain.join("\n");
    const at = (label: string) => output.indexOf(label);
    const actionAt = at("Proposed action");
    const blockerAt = at("Why it was blocked");
    const rationaleAt = at("Why this action is needed");
    assert(actionAt >= 0 && actionAt < blockerAt && blockerAt < rationaleAt, "review field hierarchy");
    assert(
      plain.every((line) => visibleWidth(line) <= width),
      `overflow at width ${String(width)}`,
    );
    assert(
      colored.some((line) => line.includes(theme.fg("warning", "!"))),
      "blocker has warning signal",
    );
    assert(
      colored.some((line) => line.includes(theme.fg("accent", "›"))),
      "action has structural emphasis",
    );
  }
});

await test("review choices express keyboard focus, not predicted approval", () => {
  for (const width of [80, 24]) {
    const rows = reviewChoiceRows(theme, ["Approve", "Deny", "Deny with notes"], "Approve", width);
    const content = rows.join("\n");
    assert(content.includes(theme.fg("borderAccent", theme.bold(" › Approve "))));
    assert(!content.includes(theme.fg("success", "Approve")), "unsubmitted approval is not a success state");
    assert(!content.includes(theme.fg("error", "Deny")), "denial is not an error state");
    assert(
      rows.every((row) => visibleWidth(row) <= width),
      `choice overflow at width ${String(width)}`,
    );
  }
});
