import { keyText, type Theme, type ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { render, type MermaidArt } from "lovely-mermaid";
import {
  diagramNodeLabel,
  diagramProjection,
  initialView,
  type Diagram,
  type DiagramView,
} from "./model.ts";

type ThemeInk = Pick<Theme, "fg" | "bold">;

type Node = Diagram["nodes"][number];

type Edge = Diagram["edges"][number];

interface Canvas {
  lines: string[];
  focusLine: number;
  nodeOrder: string[];
  legend?: string[];
}

function kindLabel(node: Node, focal: string): string {
  if (node.kind === "person") {
    return "Person";
  }

  if (node.kind === "system") {
    return node.id === focal ? "Software system" : "External system";
  }

  return node.technology === undefined ? "Container" : `Container · ${node.technology}`;
}

function nodeColor(node: Node, focal: string): ThemeColor {
  if (node.kind === "person") {
    return "syntaxString";
  }

  if (node.kind === "system" && node.id !== focal) {
    return "syntaxNumber";
  }

  return "accent";
}

function verb(edge: Edge) {
  return edge.technology === undefined ? edge.label : `${edge.label} · ${edge.technology}`;
}

function edgeText(edge: Edge, names: Map<string, string>) {
  return `${names.get(edge.from) ?? edge.from} → ${names.get(edge.to) ?? edge.to}  ·  ${verb(edge)}`;
}

const previewRows = 28;

const wrap = (text: string, width: number) =>
  wrapTextWithAnsi(text, Math.max(1, width)).map((line) =>
    visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line.trimEnd(),
  );

function relationshipMap(
  diagram: Diagram,
  view: DiagramView,
  density: "detailed" | "compact" | "narrow",
) {
  const compact = density !== "detailed";
  const projection = diagramProjection(diagram, view);
  const { nodes, system, edges } = projection;
  const names = new Map(nodes.map((node) => [node.id, diagramNodeLabel(diagram, node)]));
  const keys = new Map(nodes.map((node, index) => [node.id, `N${String(index)}`]));
  const members = new Set(nodes.filter((node) => node.kind === "container").map((node) => node.id));
  // The engine attaches boundary crossings to the frame, so a port
  // must identify the container inside it and the corresponding caller.
  const ports = new Map<string, string[]>();
  const departures = new Map<string, string[]>();

  // A boundary crossing shares the outer diagram's destination port with
  // other edges entering that frame. Internal destinations are separate.
  function drawnTarget(edge: Edge) {
    return !members.has(edge.from) && members.has(edge.to) ? "#boundary" : edge.to;
  }

  const routes = edges.map((edge, i) => {
    const joins = edges.some((other) => other !== edge && drawnTarget(other) === drawnTarget(edge));
    let port = "";
    if (members.has(edge.from) !== members.has(edge.to)) {
      const [owner, peer] = members.has(edge.from) ? [edge.from, edge.to] : [edge.to, edge.from];
      port = `[${String(i + 1)}]`;
      if (!compact || members.size > 1) {
        const endpoint =
          compact || edge.technology === undefined ? port : `${port} ${edge.technology}`;
        ports.set(owner, [...(ports.get(owner) ?? []), endpoint]);
        // A shared or unlabelled arrow cannot identify the peer. Put the
        // same marker on both endpoints so the graph works without a legend.
        if (compact || joins) {
          ports.set(peer, [...(ports.get(peer) ?? []), port]);
        }
      }
    }

    // Shared stems cannot carry a source-specific verb. Put the action on its
    // source when there's only one local destination, or spell out both ends.
    const local = port === "";
    const atSource =
      !compact &&
      local &&
      joins &&
      edges.filter(
        (other) => other.from === edge.from && members.has(other.to) === members.has(edge.to),
      ).length === 1;
    if (atSource) {
      departures.set(edge.from, [`→ ${verb(edge)}`]);
    }

    const caption = local ? verb(edge) : `${port} ${edge.label}`;
    const abbreviated = visibleWidth(caption) + 1 > 28;
    // Reserve one column between the arrowhead and its caption.
    const label = ` ${abbreviated ? port : caption}`;
    // Only fixed-width placeholders enter the diagram grammar. The renderer
    // replaces entire parsed spans, so punctuation in model text stays literal.
    const symbol = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".charAt(i);

    return {
      edge,
      abbreviated,
      port,
      label,
      neutral: joins || compact || (local && abbreviated),
      atSource,
      token: symbol.repeat(Math.max(1, visibleWidth(label))),
    };
  });
  const boxes = nodes.map((node, index) => {
    const name = names.get(node.id) ?? node.label;
    // At 18 text cells, three framed nodes and their connectors can fit
    // across an 80-column terminal. Avoid introducing extra truncation.
    let nameLines = wrap(name, density === "narrow" ? 18 : 24).map(stripTerminalSequences);
    if (density === "narrow" && nameLines.length > 4) {
      nameLines = wrap(name, 24).map(stripTerminalSequences);
    }

    const meta = compact
      ? [(ports.get(node.id) ?? []).join(" ")]
      : [
          kindLabel(node, system.id),
          (ports.get(node.id) ?? []).join("   "),
          ...(departures.get(node.id) ?? []),
        ];
    const lines = [
      ...nameLines,
      ...meta.filter(Boolean).flatMap((line) => wrap(line, 24).map(stripTerminalSequences)),
    ];
    if (compact && lines.length > 4) {
      // Keep identically prefixed long names distinct when even the name alone overflows.
      const identifier = node.id.length <= 19 ? node.id : `node ${String(index + 1)}`;
      const suffix = nameLines.length >= 4 ? `… (${identifier})` : "…";
      lines.splice(
        3,
        lines.length,
        sliceByColumn(lines[3] ?? "", 0, 24 - visibleWidth(suffix), true) + suffix,
      );
    }

    // lovely-mermaid wraps at 24 columns and paints up to four lines per box.
    // Two tokens of 12 cells plus their separator always occupy separate lines.
    const width = Math.max(12, ...lines.map(visibleWidth));
    const placeholder = lines.map((_, i) => String.fromCharCode(65 + i).repeat(width)).join(" ");
    const key = `N${String(index)}`;
    const shape = node.kind === "person" ? `(${placeholder})` : `[${placeholder}]`;

    return {
      node,
      key,
      lines,
      nameLines: nameLines.length,
      declaration: `${key}${shape}:::${key}`,
    };
  });
  const title = diagramNodeLabel(diagram, system);
  const boundary = compact ? stripTerminalSequences(truncateToWidth(title, 24, "…")) : title;
  const body = boxes.filter((box) => box.node.kind !== "container").map((box) => box.declaration);
  if (view === "container") {
    body.push(
      `subgraph boundary[${"G".repeat(visibleWidth(boundary))}]`,
      ...boxes.filter((box) => box.node.kind === "container").map((box) => box.declaration),
      "end",
    );
  }

  for (const route of routes) {
    body.push(
      `${keys.get(route.edge.from) ?? ""} -->${route.neutral ? "" : `|${route.token}|`} ${keys.get(route.edge.to) ?? ""}`,
    );
  }

  return {
    compact,
    projection,
    names,
    routes,
    boxes,
    boundary,
    source: body.join("\n"),
  };
}

type ArchitectureMap = ReturnType<typeof relationshipMap>;

const heavyLines = new Map(
  Object.entries({
    "┌": "┏",
    "┐": "┓",
    "└": "┗",
    "┘": "┛",
    "╭": "┏",
    "╮": "┓",
    "╰": "┗",
    "╯": "┛",
    "─": "━",
    "│": "┃",
    "├": "┣",
    "┤": "┫",
    "┬": "┳",
    "┴": "┻",
  }),
);

function paintArt(
  art: MermaidArt,
  map: ArchitectureMap,
  theme: ThemeInk,
  selectedId: string | undefined,
  width: number,
  inline: boolean,
): Canvas | undefined {
  const order = new Set<string>();
  const labeled = new Set<Edge>();
  let focusLine = 0;
  let focusColumn = 0;
  let focusWidth = 0;
  const lines = art.styled.map((row, y) => {
    let column = 0;
    let boundaryPainted = false;

    return row
      .map((span) => {
        // All layout tokens and box-drawing characters occupy one cell.
        column += span.text.length;
        const key = span.classes?.[0];
        const box = key === undefined ? undefined : map.boxes.find((item) => item.key === key);
        if (box) {
          const node = box.node;
          const selected = node.id === selectedId;
          if (span.role === "text") {
            const i = span.text.charCodeAt(0) - 65;
            const text = box.lines[i] ?? "";
            const padding = Math.max(0, span.text.length - visibleWidth(text));
            const inset = Math.floor(padding / 2);
            if (i === 0) {
              order.add(node.id);
              if (selected) {
                focusLine = y;
                focusWidth = span.text.length + 4;
                focusColumn = column - Math.ceil(span.text.length / 2);
              }
            }

            const ink =
              i < box.nameLines
                ? theme.bold(theme.fg("text", text))
                : theme.fg(nodeColor(node, map.projection.system.id), text);
            return " ".repeat(inset) + ink + " ".repeat(padding - inset);
          }

          if (span.role === "border") {
            const border = selected
              ? span.text.replace(/[┌┐└┘╭╮╰╯─│├┤┬┴]/gu, (c) => heavyLines.get(c) ?? c)
              : span.text;

            return theme.fg(
              selected ? "borderAccent" : nodeColor(node, map.projection.system.id),
              border,
            );
          }
        }

        if (span.role === "edgeLabel") {
          // The engine may overlay or shorten captions at crowded joins. Never
          // infer a missing character or leave layout tokens in the finished view.
          const caption = span.text.replace(/([a-zA-Z])\1*/gu, (token) => {
            const route = map.routes.find((item) => item.token === token);
            if (!route) {
              return " ".repeat(token.length);
            }

            labeled.add(route.edge);
            return route.label;
          });
          return theme.fg("text", caption);
        }

        // A return arrow can mark one cell of the frame title as an edge.
        // Its placeholder still belongs to the same, single boundary title.
        if (span.role === "text" || (span.role === "edge" && span.text.includes("G"))) {
          const title = span.text.replace(/G+/gu, () => {
            if (boundaryPainted) {
              return "";
            }

            boundaryPainted = true;
            return map.boundary;
          });
          return theme.bold(theme.fg("accent", title));
        }

        if (span.role === "edge") {
          return theme.fg("muted", span.text);
        }

        if (span.role === "border") {
          return theme.fg("accent", span.text);
        }

        return span.text;
      })
      .join("")
      .trimEnd();
  });

  if (order.size !== map.boxes.length) {
    return undefined;
  }

  if (art.width > width) {
    // Pan every row by the same number of cells. Keep a gutter at the
    // clipped edge and preserve wide graphemes and terminal styling.
    const left = Math.max(
      0,
      Math.min(focusColumn - Math.floor((width - 2) / 2), art.width - width + 1),
    );
    for (const [i, line] of lines.entries()) {
      const marker = i === focusLine && focusWidth > width - 2 ? "▸" : "…";
      const gutter = left > 0 ? theme.fg("muted", marker) : "";
      const tail = left > 0 ? sliceByColumn(line, left, art.width, true) : line;
      lines[i] = gutter + truncateToWidth(tail, width - visibleWidth(gutter), "…");
    }
  }

  const legend: string[] = [];
  if (inline) {
    // A static transcript has no live inspector. Preserve every omitted caption.
    for (const route of map.routes) {
      if (
        art.width > width ||
        (!route.atSource && (route.abbreviated || !labeled.has(route.edge)))
      ) {
        const id = !map.compact && route.port !== "" ? `${route.port} ` : "";
        legend.push(...wrap(theme.fg("text", id + edgeText(route.edge, map.names)), width));
      }
    }
  }

  return { lines, focusLine, nodeOrder: [...order], legend };
}

function groupedList(
  map: ArchitectureMap,
  theme: ThemeInk,
  selectedId: string | undefined,
  width: number,
): Canvas {
  const { nodes, edges, system } = map.projection;
  const lines: string[] = [];
  const nodeOrder: string[] = [];
  let focusLine = 0;

  function append(node: Node, inside: boolean) {
    const frame = inside && width >= 8;
    const room = frame ? width - 4 : width;
    const rows = [
      ...wrap(
        theme.bold(
          theme.fg(
            nodeColor(node, system.id),
            (node.id === selectedId ? "▸ " : "") + (map.names.get(node.id) ?? node.label),
          ),
        ),
        room,
      ),
      ...wrap(theme.fg("muted", kindLabel(node, system.id)), room),
      ...edges
        .filter((edge) => edge.from === node.id)
        .flatMap((edge) =>
          wrap(`${theme.fg("text", verb(edge))} → ${map.names.get(edge.to) ?? edge.to}`, room),
        ),
    ];
    nodeOrder.push(node.id);
    if (node.id === selectedId) {
      focusLine = lines.length;
    }

    for (const row of rows) {
      lines.push(
        frame
          ? theme.fg("accent", "│ ") +
              row +
              " ".repeat(Math.max(0, room - visibleWidth(row))) +
              theme.fg("accent", " │")
          : row,
      );
    }
  }

  for (const node of nodes.filter((n) => n.kind !== "container")) {
    append(node, false);
  }
  const containers = nodes.filter((n) => n.kind === "container");
  if (containers.length > 0) {
    lines.push(...wrap(theme.bold(theme.fg("accent", map.boundary)), width));
    if (width >= 8) {
      lines.push(theme.fg("accent", `┌${"─".repeat(width - 2)}┐`));
    }

    for (const node of containers) {
      append(node, true);
    }
    if (width >= 8) {
      lines.push(theme.fg("accent", `└${"─".repeat(width - 2)}┘`));
    }
  }

  return { lines, focusLine, nodeOrder };
}

function prepare(diagram: Diagram, view: DiagramView) {
  const detailed = relationshipMap(diagram, view, "detailed");
  const compact = relationshipMap(diagram, view, "compact");
  const maps = [detailed, compact];
  if (
    compact.boxes.some((box) =>
      box.lines.slice(0, box.nameLines).some((line) => visibleWidth(line) > 18),
    )
  ) {
    maps.push(relationshipMap(diagram, view, "narrow"));
  }

  const layouts = maps.flatMap((map) => {
    if (
      map.boxes.some((box) => box.lines.length > 4) ||
      (view === "container" && visibleWidth(map.boundary) > 24)
    ) {
      return [];
    }

    return ["LR", "TD"].flatMap((dir) => {
      const art = render(`flowchart ${dir}\n${map.source}`);
      return art === null || art.warnings.length > 0 ? [] : [{ map, art }];
    });
  });
  return { detailed, layouts };
}

// Layout is independent of focus, terminal dimensions and theme.
const cache = new WeakMap<Diagram, Partial<Record<DiagramView, ReturnType<typeof prepare>>>>();

export function renderDiagramCanvas(
  diagram: Diagram,
  theme: ThemeInk,
  view: DiagramView,
  selectedId: string | undefined,
  width: number,
  inspector?: { rows: number; list: boolean },
): Canvas {
  if (width < 1) {
    return { lines: [], focusLine: 0, nodeOrder: [] };
  }

  let views = cache.get(diagram);
  if (!views) {
    views = {};
    cache.set(diagram, views);
  }

  views[view] ??= prepare(diagram, view);
  const { detailed, layouts } = views[view];
  if (inspector?.list === true) {
    return groupedList(detailed, theme, selectedId, width);
  }

  // Prefer complete drawings, then richer labels, then the shorter orientation.
  // If both orientations overflow, minimize the amount of panning required.
  const rows = inspector?.rows ?? previewRows;
  const scale = (art: MermaidArt) => Math.max(1, art.width / width, art.plain.length / rows);
  const candidates = layouts.toSorted((a, b) => {
    // A transcript can grow vertically on expansion but cannot pan sideways.
    const aFits = a.art.width <= width;
    const bFits = b.art.width <= width;
    if (!inspector && aFits !== bFits) {
      return aFits ? -1 : 1;
    }

    const overflow = scale(a.art) - scale(b.art);
    if (overflow !== 0) {
      return overflow;
    }

    if (a.map.compact !== b.map.compact) {
      return a.map.compact ? 1 : -1;
    }

    return a.art.plain.length - b.art.plain.length;
  });
  for (const { map, art } of candidates) {
    const canvas = paintArt(art, map, theme, selectedId, width, inspector === undefined);
    if (canvas) {
      return canvas;
    }
  }

  // Never pass a partial drawing off as a complete graph. Keep selection,
  // details and the explicit list available on a layout engine failure.
  const nodeOrder = detailed.boxes.map((box) => box.node.id);
  const lines = wrap(theme.fg("warning", "Graph unavailable"), width);
  const focusLine = lines.length;
  if (selectedId !== undefined) {
    lines.push(...wrap(`▸ ${detailed.names.get(selectedId) ?? selectedId}`, width));
  }

  if (!inspector) {
    lines.push(...groupedList(detailed, theme, selectedId, width).lines);
  }

  return { lines, focusLine, nodeOrder };
}

export function renderDiagram(
  diagram: Diagram,
  theme: ThemeInk,
  expanded: boolean,
  view: DiagramView = initialView(diagram),
  selectedId?: string,
): Component {
  return {
    invalidate() {},
    render(width) {
      if (width < 1) {
        return [];
      }

      const { nodes, edges, system } = diagramProjection(diagram, view);
      const heading = theme.bold(theme.fg("toolTitle", diagram.title));
      const level = view === "context" ? "System context" : "Containers";
      const kind = theme.fg(
        "muted",
        expanded && view === "container"
          ? `${level} · ${diagramNodeLabel(diagram, system)}`
          : level,
      );
      const canvas = renderDiagramCanvas(diagram, theme, view, selectedId, width);
      const lines = [...wrap(`${heading}   ${kind}`, width), ""];
      if (!expanded && canvas.lines.length > previewRows) {
        const names = new Map(nodes.map((node) => [node.id, diagramNodeLabel(diagram, node)]));
        lines.push(
          ...wrap(
            `${system.label} · ${String(nodes.length)} elements · ${String(edges.length)} relationships`,
            width,
          ),
        );
        for (const edge of edges.slice(0, 3)) {
          const text = wrap(edgeText(edge, names), width);
          if (lines.length + text.length > 12) {
            break;
          }

          lines.push(...text);
        }
        lines.push(...wrap(theme.fg("muted", "Expand to see the full architecture."), width));
      } else {
        lines.push(...canvas.lines);
        const legend = canvas.legend ?? [];
        if (expanded || canvas.lines.length + legend.length <= previewRows) {
          lines.push(...legend);
        }
      }

      if (expanded) {
        for (const node of nodes) {
          const label = theme.bold(diagramNodeLabel(diagram, node));
          const type = theme.fg("muted", kindLabel(node, system.id));
          lines.push("", ...wrap(`${label}  ${type}`, width), ...wrap(node.detail, width));
        }
      }

      const hints = [];
      if (!expanded) {
        const key = keyText("app.tools.expand");
        if (key !== "") {
          hints.push(`${key} for details`);
        }
      }

      if (diagram.question === undefined) {
        hints.push("/diagram to inspect");
      }

      if (hints.length > 0) {
        lines.push(...wrap(theme.fg("muted", hints.join(" · ")), width));
      }

      return lines;
    },
  };
}
