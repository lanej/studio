import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  renderStatusMark,
  conditionMark,
  renderStatusDock,
  selectorText,
  statusPaint,
  type StatusColumn,
  type StatusItem,
  type StatusTheme,
} from "@lanej/pi-components";
import { Lexer } from "marked";
import { renderPlanSummary } from "../planning/summary.ts";
import { agentGlyph, reasoningGlyph } from "../components/status.ts";
import { ModelCapability } from "../config.ts";
import { planGraph, renderGraphPrefix } from "../planning/graph-renderer.ts";
import { withTaskAssignment, workerModelLabel } from "../tasks/presentation.ts";
import { renderBeadProgress } from "./bead-progress.ts";
import { planTaskMark } from "./columns.ts";
import { renderWorkerCompact, type WorkerSidebarView } from "./worker-section.ts";

export { renderWorkerCompact, type WorkerSidebarView } from "./worker-section.ts";
import {
  ImplementationPhase,
  ImplementationState,
  type ImplementationPresentation,
  type ImplementationRow,
} from "./implementation.ts";

type GraphTheme = StatusTheme & {
  lane: (lane: number, text: string) => string;
};

interface SidebarGraph {
  lines: string[];
  nodeEnds: number[];
  clippedFirst?: string;
  width: number;
}

const workerTier = {
  [ModelCapability.Fast]: "F",
  [ModelCapability.Standard]: "S",
  [ModelCapability.Advanced]: "A",
} satisfies Record<ModelCapability, string>;

function assignmentMark(task: ImplementationRow, theme: StatusTheme, available: number): string {
  const { worker, assignment } = task;
  const selection = worker ?? assignment;
  if (!selection) {
    return "";
  }

  const effort = reasoningGlyph[selection.reasoning];
  // Leave at least half of the available cells for the task title.
  const budget = Math.max(3, Math.floor(available / 2) - 4);
  const label =
    "model" in selection
      ? workerModelLabel(selection)
      : `${agentGlyph} ${workerTier[selection.capability]}`;

  return (
    theme.muted(truncateToWidth(label, budget, "…")) +
    (effort === "" ? "  " : ` ${theme.accent(effort)}`)
  );
}

/** The graph and the inspector use the same rails; live status belongs to its node. */
export function renderSidebarGraph(
  implementation: ImplementationPresentation,
  theme: GraphTheme,
  width: number,
): SidebarGraph {
  const lines: string[] = [];
  const nodeEnds: number[] = [];
  let clippedFirst: string | undefined;
  const local = implementation.phase === ImplementationPhase.Local;
  const tasks = implementation.rows.map((task) => ({ ...task, key: task.id }));
  for (const row of planGraph(tasks)) {
    const mark = planTaskMark(implementation, row.task.state);
    const paint = statusPaint(theme, mark.tone);
    const prefix = renderGraphPrefix(row.prefix, theme.lane, paint(mark.glyph));
    const available = width - visibleWidth(prefix) - 2;
    const settings = local || row.task.worker ? assignmentMark(row.task, theme, available) : "";
    // Keep the first line aligned with its settings and the continuation clear of the settings column.
    const reserved = settings === "" ? 0 : visibleWidth(settings) + 2;
    const showSettings = reserved > 0 && available - reserved >= 8;
    const titleWidth = showSettings ? available - reserved : available;
    const title = inline(row.task.label);
    const parts = titleWidth < 2 ? [title] : wrapTextWithAnsi(title, titleWidth);
    const [first = "", ...rest] =
      row.task.state === ImplementationState.InProgress ? parts.map(theme.bold) : parts;
    const subject = `${prefix}  ${first}`;
    const connectors = row.connectors.map((line) => renderGraphPrefix(line, theme.lane));
    let label = subject;
    if (showSettings) {
      label = align(subject, settings, width);
      if (lines.length === 0 && rest.length > 0) {
        clippedFirst = align(`${subject.trimEnd()}…`, settings, width);
      }
    } else if (!local && rest.length === 0) {
      label = withTaskAssignment(subject, row.task.assignment, width, theme.muted, row.task.worker);
    }

    lines.push(truncateToWidth(label, width, "…"));
    if (rest.length > 0) {
      const rail = renderGraphPrefix(row.continuation, theme.lane);
      lines.push(...rest.map((line) => `${rail}  ${line}`));
      // The continuation already draws a straight connector. Keep forks and joins on their own rows.
      if (rail.trim() !== "" && connectors[0] === rail) {
        connectors.shift();
      }
    }

    nodeEnds.push(lines.length);
    for (const line of connectors) {
      lines.push(truncateToWidth(line, width, "…"));
    }
  }
  return { lines, nodeEnds, width, ...(clippedFirst === undefined ? {} : { clippedFirst }) };
}

/** End a clipped preview on a task; a dangling join could imply a different dependency. */
export function fitSidebarGraph(graph: SidebarGraph, height: number, theme: StatusTheme): string[] {
  if (height < 1) {
    return [];
  }

  if (graph.lines.length <= height) {
    return graph.lines;
  }

  const footer = height > 1 && graph.nodeEnds.length > 1;
  const room = height - Number(footer);
  const shown = graph.nodeEnds.filter((end) => end <= room);
  const end = shown.at(-1);
  const rows = graph.lines.slice(0, end ?? room);
  if (end === undefined) {
    // Even the first title needs more space than the preview has.
    rows[room - 1] =
      room === 1 && graph.clippedFirst !== undefined
        ? graph.clippedFirst
        : `${truncateToWidth(rows[room - 1] ?? "", graph.width - 1, "")}…`;
  }

  if (footer) {
    const omitted = graph.nodeEnds.length - Math.max(1, shown.length);
    rows.push(theme.muted(`+${String(omitted)} more · /plan`));
  }

  return rows;
}

function inline(text: string): string {
  return selectorText(text).replace(/\s+/gu, " ").trim();
}

/** Place the lifecycle at the right edge of the section heading. */
function align(left: string, right: string, width: number): string {
  const subject = truncateToWidth(left, Math.max(1, width - visibleWidth(right) - 1), "…");

  return (
    subject + " ".repeat(Math.max(1, width - visibleWidth(subject) - visibleWidth(right))) + right
  );
}

interface SidebarSnapshot {
  dockColumns: readonly StatusColumn[];
  implementation: ImplementationPresentation;
  prioritizeSpecification: boolean;
}

function sectionHeading(column: StatusColumn, theme: StatusTheme, width: number): string {
  const title = theme.bold(inline(column.title));
  if (!column.status) {
    return title;
  }

  const phase = renderStatusMark(column.status, theme);
  const phaseWidth = Math.max(0, width - visibleWidth(title) - 1);
  if (visibleWidth(phase) <= phaseWidth) {
    return align(title, phase, width);
  }

  // A tracked plan's spec version also appears in the inspector.
  const short = renderStatusMark(
    {
      ...column.status,
      label: column.status.label
        .replace(/ · spec v\d+$/u, "")
        .replace(/^Awaiting approval$/u, "For approval"),
    },
    theme,
  );
  return `${title} ${truncateToWidth(short, phaseWidth, "…")}`;
}

function wrapped(text: string | undefined, width: number): string[] {
  if (text === undefined || text.length === 0 || width <= 0) {
    return [];
  }

  return wrapTextWithAnsi(inline(text), width);
}

/** Ellipsize only the last visible line when the viewport really runs out. */
function excerpt(lines: string[], height: number, width: number): string[] {
  if (height <= 0) {
    return [];
  }

  if (lines.length <= height) {
    return lines;
  }

  return [
    ...lines.slice(0, height - 1),
    truncateToWidth(lines.slice(height - 1).join(" "), width, "…"),
  ];
}

function propertyTitle(item: StatusItem, focusId: string | undefined, theme: StatusTheme): string {
  const mark = statusPaint(theme, item.status.tone);
  const label = inline(item.label);
  const glyph = mark(inline(item.status.glyph));
  const focus = item.id === focusId ? ` ${theme.accent("◆")}` : "";
  return `${glyph} ${theme.bold(label)}${focus}`;
}

function propertyGroups(items: readonly StatusItem[]) {
  const groups = new Map<string, { text: string; items: StatusItem[] }>();
  const staleLabel = conditionMark({ stale: true }).label;
  for (const item of items) {
    const text = inline(item.summary ?? item.details ?? "");
    const key =
      item.status.label === staleLabel || text.length === 0
        ? `property:${item.id}`
        : `${item.summary === undefined ? "rationale" : "action"}:${text}`;
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(item);
    } else {
      groups.set(key, { text, items: [item] });
    }
  }
  return [...groups.values()];
}

function specificationRows(
  column: StatusColumn,
  theme: StatusTheme,
  width: number,
  height: number,
  prioritize: boolean,
): string[] {
  if (height <= 0) {
    return [];
  }

  const rows = [sectionHeading(column, theme, width)];
  const attention = column.groups.find(({ id }) => id === "attention")?.items ?? [];
  const cards = propertyGroups(attention).sort(
    (a, b) =>
      Number(b.items.some(({ id }) => id === column.focusId)) -
      Number(a.items.some(({ id }) => id === column.focusId)),
  );
  const groups = column.groups.filter((group) => group.collapsed === true);
  const reserve = cards.length === 0 ? Math.min(2, groups.length) : 3;
  const contextHeight = Math.min(
    prioritize ? 5 : 2,
    Math.floor(height / 3),
    Math.max(0, height - 1 - reserve),
  );
  rows.push(
    ...excerpt(wrapped(column.summary ?? column.emptyMessage, width), contextHeight, width).map(
      theme.muted,
    ),
  );

  let room = height - rows.length;
  let omitted = attention.length;
  const shown: { lines: string[]; height: number }[] = [];
  for (const card of cards) {
    const items = [...card.items].sort(
      (a, b) => Number(b.id === column.focusId) - Number(a.id === column.focusId),
    );
    const labels = items.map((item) => propertyTitle(item, column.focusId, theme));
    let count = labels.length;
    const title = () =>
      labels.slice(0, count).join(" · ") + (card.text.length === 0 ? "" : theme.bold(":"));
    let titleHeight = wrapTextWithAnsi(title(), width).length;
    while (count > 1 && titleHeight > room - Number(omitted > count)) {
      count--;
      titleHeight = wrapTextWithAnsi(title(), width).length;
    }
    const available = room - Number(omitted > count);
    if (available <= 0) {
      break;
    }

    if (titleHeight > available && shown.length > 0) {
      break;
    }

    const lines = wrapTextWithAnsi(
      title() + (card.text.length === 0 ? "" : theme.muted(` ${card.text}`)),
      width,
    );
    const height = Math.min(titleHeight, available);
    shown.push({ lines, height });
    omitted -= count;
    room -= height;
    if (count < labels.length) {
      break;
    }
  }
  const footerHeight = Math.min(room, omitted > 0 ? 1 : groups.length);
  room -= footerHeight;
  while (room > 0) {
    const unfinished = shown.filter((card) => card.height < card.lines.length);
    if (unfinished.length === 0) {
      break;
    }

    for (const card of unfinished.slice(0, room)) {
      card.height++;
      room--;
    }
  }
  for (const card of shown) {
    rows.push(...excerpt(card.lines, card.height, width));
  }
  if (omitted > 0) {
    if (footerHeight > 0) {
      rows.push(theme.muted(`+${String(omitted)} more properties`));
    }

    return rows;
  }

  for (const group of groups.slice(0, footerHeight)) {
    rows.push(
      statusPaint(
        theme,
        group.tone ?? "muted",
      )(`▸ ${inline(group.label)} ${String(group.items.length)}`),
    );
  }
  return rows;
}

function localProgress(
  plan: ImplementationPresentation,
  theme: StatusTheme,
  width: number,
  dock = false,
): string {
  const done = plan.counts[ImplementationState.Closed];
  const total = plan.rows.length;
  const fraction = done / total;
  const label = `${dock && width >= 32 ? (plan.native === true ? "OpenSpec  " : "Local plan  ") : ""}${String(done)}/${String(total)} done`;
  const percent = `${String(Math.round(100 * fraction))}%`;
  const cells = width - visibleWidth(label) - 8;
  if (cells < 4) {
    return truncateToWidth(`${label} · ${percent}`, width);
  }

  const filled = Math.round(cells * fraction);
  const bar = theme.success("━".repeat(filled)) + theme.muted("─".repeat(cells - filled));
  return `${theme.bold(label)}  ${bar}  ${theme.bold(percent.padStart(4))}`;
}

function localFocus(plan: ImplementationPresentation, theme: StatusTheme, width: number) {
  if (plan.phase !== ImplementationPhase.Local) {
    return undefined;
  }

  const task =
    plan.rows.find((row) => row.state === ImplementationState.InProgress) ??
    plan.rows.find((row) => row.state === ImplementationState.Blocked);
  if (!task) {
    return undefined;
  }

  const mark = planTaskMark(plan, task.state);
  const label = statusPaint(theme, mark.tone)(`${mark.glyph} ${mark.label}`);

  return {
    index: plan.rows.indexOf(task),
    lines: wrapTextWithAnsi(`${label}  ${inline(task.label)}`, width),
  };
}

const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

function localSummary(
  summary: string,
  width: number,
  height: number,
  theme: StatusTheme,
): string[] {
  const text = selectorText(summary).replace(/\t/gu, " ").trim();
  // Only old, unformatted paragraphs need the sentence-based layout.
  const first = text.includes("\n") ? undefined : Lexer.lex(text)[0];
  if (
    first?.type !== "paragraph" ||
    first.tokens?.every((token) => token.type === "text") !== true
  ) {
    return renderPlanSummary(summary, width, { height, color: theme.muted });
  }

  const lines = wrapTextWithAnsi(text, width);
  if (lines.length > 3 && width > 4) {
    const paragraphs = Array.from(sentences.segment(text), ({ segment }) => segment.trim());
    if (paragraphs.length > 1) {
      const points = paragraphs.flatMap((paragraph) =>
        wrapTextWithAnsi(paragraph, width - 2).map((line, i) => `${i === 0 ? "• " : "  "}${line}`),
      );
      if (points.length <= height) {
        return points.map(theme.muted);
      }

      if (lines.length > height) {
        const last = truncateToWidth(points[height - 1]?.trimEnd() ?? "", width - 1, "");
        return [...points.slice(0, height - 1), `${last}…`].map(theme.muted);
      }
    }
  }

  return excerpt(lines, height, width).map(theme.muted);
}

function implementationRows(
  implementation: ImplementationPresentation,
  column: StatusColumn,
  graph: SidebarGraph,
  theme: StatusTheme,
  width: number,
  height: number,
  preview: boolean,
): string[] {
  if (height <= 0) {
    return [];
  }

  const rows = [sectionHeading(column, theme, width)];
  if (height === 1) {
    return rows;
  }

  const local =
    implementation.phase === ImplementationPhase.Local && implementation.rows.length > 0;
  if (local) {
    rows.push(localProgress(implementation, theme, width));
  }

  rows.push(...renderBeadProgress(implementation, theme, width, Math.min(3, height - rows.length)));
  const room = height - rows.length;
  if (room <= 0) {
    return rows;
  }

  const summaryRows = (height: number) => {
    if (column.summary !== undefined && column.summary === implementation.planSummary) {
      return renderPlanSummary(column.summary, width, { height, color: theme.muted });
    }

    return excerpt(
      wrapped(
        column.summary ?? (graph.lines.length === 0 ? column.emptyMessage : undefined),
        width,
      ),
      height,
      width,
    ).map(theme.muted);
  };
  if (graph.lines.length > 0 && graph.lines.length <= room) {
    const spare = room - graph.lines.length;
    if (local) {
      if (spare > 0) {
        rows.push("");
      }

      rows.push(...graph.lines);
      if (column.summary !== undefined && spare >= 4) {
        rows.push(
          "",
          theme.bold("Summary"),
          ...localSummary(column.summary, width, spare - 3, theme),
        );
      }

      return rows;
    }

    const summary = summaryRows(spare);
    return [...rows, ...summary, ...graph.lines];
  }

  const context = preview || local ? [] : summaryRows(room);
  // Reserve a short summary, then give it any rows left after fitting whole tasks.
  const reserved = Math.min(context.length, 2, Math.max(0, room - Math.min(graph.lines.length, 2)));
  // Give the current task the summary's space before calling it out separately.
  const focus = localFocus(implementation, theme, width);
  const focusEnd = focus && graph.nodeEnds[focus.index];
  if (focus && focusEnd !== undefined && focusEnd > room - reserved - 1) {
    if (focus.index === 0 || focusEnd <= room - 1) {
      return [...rows, ...fitSidebarGraph(graph, room, theme)];
    }

    const current = excerpt(focus.lines, Math.min(3, room), width);
    const remaining = room - current.length;
    if (remaining < 2) {
      return [...rows, ...current];
    }

    return [...rows, ...current, ...fitSidebarGraph(graph, remaining, theme)];
  }

  const tasks = fitSidebarGraph(graph, room - reserved, theme);
  const summary = context.length > room - tasks.length ? summaryRows(room - tasks.length) : context;
  return [...rows, ...summary, ...tasks];
}

/** Keep the plan in view during discovery, then give its dependency graph the available space. */
export function renderSocratesSections(
  snapshot: SidebarSnapshot,
  theme: GraphTheme,
  width: number,
  height: number,
  compact = false,
  workers?: WorkerSidebarView,
): string[] {
  const showWorkers =
    workers !== undefined && (workers.rows.length > 0 || workers.evidenceError !== undefined);
  if (!showWorkers) {
    return renderPlanSections(snapshot, theme, width, height, compact);
  }

  if (width < 3 || height < 1) {
    return [];
  }

  const gap = !compact && height >= 6 ? 1 : 0;
  const workerBudget = Math.max(1, Math.floor(height / 2));
  const roster = renderWorkerCompact(workers, theme, width, workerBudget, true);
  const plan = renderPlanSections(snapshot, theme, width, height - roster.length - gap, compact);

  return [
    ...plan,
    ...(plan.length > 0 && gap > 0 ? [theme.muted("─".repeat(width))] : []),
    ...(roster.length === workerBudget && plan.length + gap + workerBudget < height
      ? renderWorkerCompact(workers, theme, width, height - plan.length - gap, true)
      : roster),
  ];
}

function renderPlanSections(
  snapshot: SidebarSnapshot,
  theme: GraphTheme,
  width: number,
  height: number,
  compact: boolean,
): string[] {
  const spec = snapshot.dockColumns.find((column) => column.id === "specification");
  const plan = snapshot.dockColumns.find((column) => column.id === "implementation");
  if (width < 3 || height < 1) {
    return [];
  }

  if (!plan) {
    return !spec ? [] : specificationRows(spec, theme, width, height, true);
  }

  const graph = renderSidebarGraph(snapshot.implementation, theme, width);
  if (!spec) {
    return implementationRows(snapshot.implementation, plan, graph, theme, width, height, false);
  }

  const priority = snapshot.prioritizeSpecification;
  const gap = compact || height < 6 ? 0 : 1;
  const available = height - gap;
  // Before the first task, reserve a line for the implementation phase.
  const specBudget = priority
    ? available - Number(available >= 3)
    : Math.min(8, Math.max(1, Math.floor(available / 3)));
  const rows = specificationRows(spec, theme, width, specBudget, priority);
  const planHeight = available - rows.length;
  if (planHeight > 0) {
    if (gap > 0) {
      rows.push(theme.muted("─".repeat(width)));
    }

    rows.push(
      ...implementationRows(
        snapshot.implementation,
        plan,
        graph,
        theme,
        width,
        planHeight,
        priority,
      ),
    );
  }

  return rows;
}

/** The caller allocates room for worker questions before laying out the compact dock. */
export function renderSocratesDock(
  snapshot: SidebarSnapshot,
  theme: GraphTheme,
  width: number,
  height: number,
  expanded: boolean,
): string[] {
  const plan = snapshot.implementation;
  if (height < 1 || width < 1) {
    return [];
  }

  if (expanded) {
    return renderSocratesSections(snapshot, theme, width, height, true);
  }

  if (plan.phase === ImplementationPhase.Local && plan.rows.length > 0) {
    const current = localFocus(plan, theme, width);

    return [
      localProgress(plan, theme, width, true),
      ...excerpt(current?.lines ?? [], height - 1, width),
    ];
  }

  const grid = renderBeadProgress(plan, theme, width, height);
  if (grid.length > 0) {
    return grid;
  }

  return renderStatusDock({
    columns: snapshot.dockColumns,
    theme,
    width,
    expanded,
    maxRows: height,
  });
}

/** Passive companion to the lead. The editor retains keyboard focus. */
export function renderStatusSidebar(
  snapshot: SidebarSnapshot,
  theme: GraphTheme,
  width: number,
  height: number,
  workers?: WorkerSidebarView,
): string[] {
  if (width < 6 || height < 1 || snapshot.dockColumns.length === 0) {
    return [];
  }

  const inner = width - 3;
  const rows = renderSocratesSections(snapshot, theme, inner, height, false, workers);
  const divider = theme.muted("│");

  return Array.from(
    { length: height },
    (_, index) => `${divider} ${truncateToWidth(rows[index] ?? "", inner, "…", true)} `,
  );
}
