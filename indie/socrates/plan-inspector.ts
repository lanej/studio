import {
  defaultPaneKeybindings,
  matchesPaneKey,
  paneKeyHint,
  paneKeyPair,
  type PaneKeybindings,
} from "../components/pane-keybindings.ts";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
  renderStatusCounts,
  renderStatusMark,
  selectorText,
  statusPaint,
  type StatusTheme,
} from "@lanej/pi-components";
import { renderPlanSummary } from "../planning/summary.ts";
import { planGraph, planGraphColor, renderGraphPrefix } from "../planning/graph-renderer.ts";
import { withTaskAssignment } from "../tasks/presentation.ts";
import { implementationColumn, planTaskMark } from "./columns.ts";
import {
  ImplementationPhase,
  ImplementationState,
  type ImplementationField,
  type ImplementationPresentation,
} from "./implementation.ts";
import { markdownGlyphTheme, markdownPanel } from "../components/panels.ts";

const fieldMarks = {
  Acceptance: ["◎", "accent"],
  Worker: ["◇", "thinkingHigh"],
  Reasoning: ["◐", "thinkingHigh"],
  Model: ["◇", "thinkingHigh"],
  Requirements: ["§", "accent"],
  "Proposed requirements": ["§", "accent"],
  "Depends on": ["↳", "muted"],
  Owns: ["▪", "muted"],
  Admission: ["–", "warning"],
  Delivery: ["↗", "syntaxFunction"],
  Verification: ["▸", "accent"],
  Bead: ["#", "muted"],
} satisfies Record<ImplementationField["label"], [string, ThemeColor]>;

const assignmentFields: ReadonlySet<ImplementationField["label"]> = new Set([
  "Worker",
  "Reasoning",
  "Model",
]);

function metadataValue(field: ImplementationField): string {
  if (field.label === "Worker" || field.label === "Reasoning") {
    return `**${field.value.charAt(0).toUpperCase()}${field.value.slice(1)}**`;
  }

  if (field.label === "Delivery" && field.pending) {
    return "Choose a delivery policy";
  }

  return field.value;
}

function graphRows(plan: ImplementationPresentation) {
  return planGraph(plan.rows.map((row) => ({ ...row, key: row.id })));
}

export function createPlanInspector(
  initial: ImplementationPresentation,
  theme: Theme,
  options: {
    title: string;
    theme: StatusTheme;
    height: () => number;
    requestRender: () => void;
    onClose: () => void;
    keybindings?: PaneKeybindings["plan"];
    workspace?: boolean;
    toggleDone?: ((key: string, token?: string) => void) | undefined;
  },
) {
  const keys = options.keybindings ?? defaultPaneKeybindings.plan;
  const moveHint = paneKeyPair(keys.up, keys.down);
  let plan = initial;
  let column = implementationColumn(plan);
  let rows = graphRows(plan);
  let selected = 0;
  let detail = false;
  let graphOffset = 0;
  let detailOffset = 0;
  let maximum = 0;
  let page = 1;
  let renderedToken: string | undefined;
  const color = planGraphColor(theme);
  const canToggle = () =>
    plan.phase === ImplementationPhase.Local &&
    options.toggleDone !== undefined &&
    (plan.native !== true || rows[selected]?.task.toggleToken !== undefined);
  const oneLine = (text: string) => selectorText(text).replace(/\s+/gu, " ").trim();

  function graphContext(width: number, height: number) {
    const status = !column.status ? "" : renderStatusMark(column.status, options.theme);
    const counts = renderStatusCounts(column.counts ?? [], options.theme);
    const header = [[status, counts].filter(Boolean).join("   ")];
    if (column.summary !== undefined) {
      const limit = Math.min(3, Math.max(1, height - 6));
      header.push(
        ...renderPlanSummary(column.summary, width, {
          height: limit,
          color: options.theme.muted,
          title: options.title,
        }),
      );
    }

    header.push("");
    return header;
  }

  function region(showDetail: boolean, width: number, height: number, includeContext = true) {
    const task = rows[selected]?.task;
    let header: string[];
    let body: string[];
    let targetLine = 0;
    let footer: string;
    if (showDetail && task) {
      const mark = planTaskMark(plan, task.state);
      const glyph = statusPaint(options.theme, mark.tone)(mark.glyph);
      header = [...wrapTextWithAnsi(`${glyph} ${theme.bold(oneLine(task.label))}`, width)];
      const colors = new Map<string, ThemeColor>();
      const labelText = (label: ImplementationField["label"]) => {
        const [symbol, color] = fieldMarks[label];
        colors.set(symbol, color);
        const caption =
          label === "Worker" ? "Capability" : label === "Owns" ? "Owned paths" : label;
        return `\`${symbol}\` **${caption}**`;
      };
      const prose = task.fields.filter(
        ({ label }) => label === "Acceptance" || label === "Verification",
      );
      const context = task.fields.filter((field) => !prose.includes(field));
      const details = [
        task.description,
        ...prose.map(({ label, value }) => `${labelText(label)}  \n${value}`),
        ...(task.issue === undefined ? [] : [`**Follow-up**  \n${task.issue}`]),
      ].join("\n\n");
      const metadata = [
        { title: "Assignment", fields: context.filter(({ label }) => assignmentFields.has(label)) },
        {
          title: "Scope and delivery",
          fields: context.filter(({ label }) => !assignmentFields.has(label)),
        },
      ]
        .filter(({ fields }) => fields.length > 0)
        .flatMap(({ title, fields }) => [
          `**${title}**`,
          ...fields.flatMap((field) => {
            const label = labelText(field.label);
            if (field.label === "Requirements" || field.label === "Proposed requirements") {
              return [label, ...field.value.split("\n")];
            }

            return [`${label}  ${metadataValue(field)}`];
          }),
        ])
        .join("  \n");
      body = [
        ...markdownPanel(
          "",
          details,
          metadata,
          "",
          markdownGlyphTheme((symbol) => {
            const color = colors.get(symbol);
            return color === undefined ? undefined : theme.fg(color, symbol);
          }),
        ).render(width),
      ];
      footer = [moveHint === "" ? "" : `${moveHint} scroll`, paneKeyHint(keys.back, "back")]
        .filter(Boolean)
        .join("  ·  ");
    } else {
      header = includeContext ? graphContext(width, height) : [];
      body = [];
      for (const [index, graph] of rows.entries()) {
        const item = graph.task;
        const mark = planTaskMark(plan, item.state);
        const prefix = renderGraphPrefix(
          graph.prefix,
          color,
          statusPaint(options.theme, mark.tone)(mark.glyph),
        );
        const label = oneLine(item.label);
        const current = index === selected;
        const pointer = current ? theme.fg("accent", "› ") : "  ";
        const row = truncateToWidth(
          withTaskAssignment(
            `${pointer}${prefix}  ${label}`,
            item.assignment,
            width,
            (text) => theme.fg("muted", text),
            item.worker,
          ),
          width,
        );
        if (current) {
          targetLine = body.length;
        }

        body.push(current ? options.theme.selected(truncateToWidth(row, width, "", true)) : row);
        body.push(...graph.connectors.map((line) => `  ${renderGraphPrefix(line, color)}`));
      }
      if (body.length === 0) {
        body.push(theme.fg("muted", oneLine(plan.detail)));
      }

      footer = [
        ...(rows.length === 0
          ? []
          : [moveHint === "" ? "" : `${moveHint} select`, paneKeyHint(keys.inspect, "details")]),
        canToggle() && task
          ? paneKeyHint(
              keys.toggleDone,
              task.state === ImplementationState.Closed ? "reopen" : "done",
            )
          : "",
        paneKeyHint(keys.close, "close"),
      ]
        .filter(Boolean)
        .join("  ·  ");
    }

    header = header.slice(0, Math.max(0, height - 1));
    const page = Math.max(1, height - header.length);
    const maximum = Math.max(0, body.length - page);
    let offset = Math.min(showDetail ? detailOffset : graphOffset, maximum);
    if (!showDetail) {
      offset = Math.min(targetLine, Math.max(offset, targetLine - page + 1));
    }

    const lines = [...header, ...body.slice(offset, offset + page)].map((line) =>
      truncateToWidth(line, width),
    );
    return { lines, footer, offset, maximum, page };
  }

  return {
    invalidate() {},
    setPlan(next: ImplementationPresentation) {
      const id = rows[selected]?.task.id;
      plan = next;
      column = implementationColumn(plan);
      rows = graphRows(plan);
      const index = rows.findIndex(({ task }) => task.id === id);
      if (index < 0) {
        detail = false;
        graphOffset = 0;
        detailOffset = 0;
      }

      selected = Math.max(index, 0);
      options.requestRender();
    },
    render(width: number) {
      const height = options.height();
      renderedToken = undefined;
      if (width < 1 || height < 1) {
        return [];
      }

      renderedToken = rows[selected]?.task.toggleToken;
      const heading = theme.bold(oneLine(options.title));
      const isSplit = options.workspace === true && width >= 96 && height >= 7 && rows.length > 0;
      if (!isSplit) {
        const view = region(detail, width, height - 2);
        graphOffset = detail ? graphOffset : view.offset;
        detailOffset = detail ? view.offset : detailOffset;
        maximum = view.maximum;
        page = view.page;

        return [heading, ...view.lines, theme.fg("dim", view.footer)]
          .slice(0, height)
          .map((line) => truncateToWidth(line, width));
      }

      const graphWidth = Math.floor((width - 3) * 0.36);
      const detailsWidth = width - graphWidth - 3;
      const context = graphContext(width, height - 2);
      const bodyHeight = height - context.length - 2;
      const graph = region(false, graphWidth, bodyHeight, false);
      const selectedTask = region(true, detailsWidth, bodyHeight);
      graphOffset = graph.offset;
      detailOffset = selectedTask.offset;
      const focused = detail ? selectedTask : graph;
      maximum = focused.maximum;
      page = focused.page;
      const divider = theme.fg("border", " │ ");
      const body = Array.from(
        { length: Math.max(graph.lines.length, selectedTask.lines.length) },
        (_, index) => {
          const left = graph.lines[index] ?? "";

          return (
            left +
            " ".repeat(Math.max(0, graphWidth - visibleWidth(left))) +
            divider +
            (selectedTask.lines[index] ?? "")
          );
        },
      );

      return [heading, ...context, ...body, theme.fg("dim", focused.footer)].map((line) =>
        truncateToWidth(line, width),
      );
    },
    handleInput(input: string) {
      if (matchesPaneKey(input, keys.close) && !(detail && matchesPaneKey(input, keys.back))) {
        options.onClose();
        return;
      }

      if (detail && matchesPaneKey(input, keys.back)) {
        detail = false;
      } else if (!detail && canToggle() && matchesPaneKey(input, keys.toggleDone)) {
        const task = rows[selected]?.task;
        if (task && (plan.native !== true || task.toggleToken === renderedToken)) {
          options.toggleDone?.(task.id, task.toggleToken);
        }
      } else if (matchesPaneKey(input, keys.inspect) && !detail && rows[selected]) {
        detail = true;
      } else {
        const last = detail ? maximum : Math.max(0, rows.length - 1);
        const at = detail ? detailOffset : selected;
        let next: number;
        if (matchesPaneKey(input, keys.first)) {
          next = 0;
        } else if (matchesPaneKey(input, keys.last)) {
          next = last;
        } else if (matchesPaneKey(input, keys.pageDown)) {
          next = at + page;
        } else if (matchesPaneKey(input, keys.pageUp)) {
          next = at - page;
        } else if (matchesPaneKey(input, keys.down)) {
          next = at + 1;
        } else if (matchesPaneKey(input, keys.up)) {
          next = at - 1;
        } else {
          return;
        }

        next = Math.max(0, Math.min(last, next));
        if (detail) {
          detailOffset = next;
        } else if (selected !== next) {
          selected = next;
          detailOffset = 0;
        }
      }

      options.requestRender();
    },
  };
}
