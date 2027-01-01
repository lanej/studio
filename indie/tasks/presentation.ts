import { usesThemeBase } from "../components/theme-identity.ts";
import sageUI from "../resources/sage-terminal-ui.json" with { type: "json" };
import sage from "../resources/sage-midnight.json" with { type: "json" };
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { parseColor, visibleWidth } from "@earendil-works/pi-tui";
import { knownTaskStatus, TaskStatus } from "./contracts.ts";
import { compactModelLabel, reasoningGlyph } from "../components/status.ts";
import type { ModelSelection, TaskAssignment } from "../config.ts";

const statusTones = {
  [TaskStatus.Open]: { glyph: sageUI.symbols["task.open"], tone: "muted" },
  [TaskStatus.InProgress]: { glyph: sageUI.states["execution.running"], tone: "accent" },
  [TaskStatus.Blocked]: { glyph: sageUI.states["execution.blocked"], tone: "error" },
  [TaskStatus.Deferred]: { glyph: sageUI.symbols["task.deferred"], tone: "warning" },
  [TaskStatus.Closed]: { glyph: sageUI.symbols["task.closed"], tone: "success" },
} satisfies Record<TaskStatus, { glyph: string; tone: ThemeColor }>;

export function taskStatusGlyph(status: string, theme: Pick<Theme, "fg">): string {
  const recognized = knownTaskStatus(status);
  const { glyph, tone } =
    recognized === undefined
      ? { glyph: sageUI.symbols["task.unknown"], tone: "muted" as const }
      : statusTones[recognized];
  return theme.fg(tone, glyph);
}

/** Passive tree linework shares the optional-guide contrast target. */
export function taskTreeConnectors(
  connectors: string,
  selected: boolean,
  theme: Pick<Theme, "fg"> & Partial<Pick<Theme, "name" | "style">>,
): string {
  if (!usesThemeBase(theme.name, sage.name) || theme.style === undefined) {
    return theme.fg("muted", connectors);
  }

  const role = selected ? "annotation.guide.selected" : "annotation.guide";
  return theme.style(connectors, { fg: parseColor(sageUI.roles[role]) });
}

export function workerModelLabel(worker: ModelSelection): string {
  return compactModelLabel(worker.model.replace(/\p{Cc}/gu, " ").trim());
}

export function withTaskAssignment(
  row: string,
  assignment: TaskAssignment | undefined,
  width: number,
  muted: (text: string) => string,
  worker?: ModelSelection,
): string {
  if (worker) {
    const suffix = `  ·  ${workerModelLabel(worker)} ${reasoningGlyph[worker.reasoning]}`.trimEnd();
    return visibleWidth(row) + visibleWidth(suffix) <= width ? row + muted(suffix) : row;
  }

  if (!assignment) {
    return row;
  }

  const suffix = `  ·  ${assignment.capability} · ${assignment.reasoning}`;
  return visibleWidth(row) + visibleWidth(suffix) <= width ? row + muted(suffix) : row;
}
