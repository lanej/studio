import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { renderDiagram, renderDiagramCanvas } from "../diagram/render.ts";
import { scopedAccess } from "./fixtures/diagram.ts";
import type { Diagram, DiagramView } from "../diagram/model.ts";

const monochrome: Parameters<typeof renderDiagram>[1] = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

const architecture: Diagram = {
  title: "Parcel tracking",
  systemId: "visibility",
  nodes: [
    {
      id: "merchant",
      kind: "person",
      label: "Merchant",
      detail: "Follows a parcel.",
    },
    {
      id: "visibility",
      kind: "system",
      label: "Parcel visibility",
      detail: "Tracks a parcel across carriers.",
    },
    {
      id: "carrier",
      kind: "system",
      label: "Carrier network",
      detail: "Reports scans.",
    },
    {
      id: "api",
      kind: "container",
      label: "Tracking API",
      technology: "Go",
      detail: "Serves tracking history.",
    },
    {
      id: "worker",
      kind: "container",
      label: "Event worker",
      technology: "Rust",
      detail: "Normalizes scans.",
    },
    {
      id: "store",
      kind: "container",
      label: "Scan store",
      technology: "PostgreSQL",
      detail: "Stores parcel events.",
    },
  ],
  edges: [
    {
      from: "merchant",
      to: "api",
      label: "Looks up shipments",
      technology: "HTTPS",
    },
    {
      from: "worker",
      to: "carrier",
      label: "Fetches scans",
      technology: "HTTPS",
    },
    { from: "api", to: "store", label: "Reads history", technology: "SQL" },
    { from: "worker", to: "store", label: "Appends scans", technology: "SQL" },
  ],
};

function canvas(diagram: Diagram, view: DiagramView, width: number, selected?: string) {
  const result = renderDiagramCanvas(diagram, monochrome, view, selected, width);

  return {
    ...result,
    lines: [...result.lines, ...(result.legend ?? [])].map(stripTerminalSequences),
  };
}

await test("context draws people and systems with directional relationships in a 60-column terminal", () => {
  const { lines, nodeOrder } = canvas(architecture, "context", 60);
  const text = lines.join("\n");
  assert.match(text, /╭─/u);
  assert.match(text, /▼ Looks up shipments/u);
  assert.match(text, /▼ Fetches scans/u);
  assert.match(text, /Software system/u);
  assert.match(text, /External system/u);
  assert.doesNotMatch(text, /HTTP|Tracking API|Rust/u);
  assert.deepEqual(nodeOrder, ["merchant", "visibility", "carrier"]);
  assert.ok(lines.every((line) => visibleWidth(line) <= 60));
  assert.ok(canvas(architecture, "context", 120).lines.length < lines.length);
});

await test("containers sit inside the named boundary; verbs and protocols belong to the correct sources", () => {
  const { lines, focusLine, nodeOrder } = canvas(architecture, "container", 60, "worker");
  const top = lines.findIndex((line) => line.includes("┌ Parcel visibility "));
  const lastMember = lines.findIndex((line) => line.includes("Container · PostgreSQL"));
  const firstOutside = lines.findIndex((line) => line.includes("Merchant"));
  const lastOutside = lines.findIndex((line) => line.includes("Carrier network"));
  assert.ok(
    firstOutside >= 0 &&
      firstOutside < top &&
      top < focusLine &&
      focusLine < lastMember &&
      lastMember < lastOutside,
  );
  assert.match(lines[focusLine] ?? "", /┃\s*Event worker\s*┃/u);
  assert.match(lines.join("\n"), /→ Reads history · SQL\s*│.*┃\s*→ Appends scans · SQL/u);
  assert.match(lines.join("\n"), /\[1\] HTTPS.*\[2\] HTTPS/u);
  assert.ok(lines.every((line) => !/▼\s*(Reads|Appends)/u.test(line) && visibleWidth(line) <= 60));
  assert.deepEqual(nodeOrder, ["merchant", "api", "worker", "store", "carrier"]);
  assert.equal(
    lines.slice(top + 1, lastMember + 1).every((line) => line.trimStart().startsWith("│")),
    true,
  );
});

await test("model text is painted literally, including diagram syntax, wide characters and duplicate labels", () => {
  const diagram: Diagram = {
    title: "Literal labels",
    systemId: "a",
    nodes: [
      {
        id: "a",
        kind: "system",
        label: "API [v2]",
        detail: "Owns quoted text.",
      },
      { id: "b", kind: "person", label: "API [v2]", detail: "Uses it." },
      {
        id: "c",
        kind: "system",
        label: '中 --> "B"',
        detail: "Receives a request.",
      },
    ],
    edges: [
      { from: "b", to: "a", label: 'A --> B | "ok"' },
      { from: "a", to: "c", label: "Calls [v2]" },
    ],
  };
  const text = canvas(diagram, "context", 75).lines.join("\n");
  for (const literal of [
    'A --> B | "ok"',
    "API [v2] (a)",
    "API [v2] (b)",
    '中 --> "B"',
    "Calls [v2]",
  ]) {
    assert.ok(text.includes(literal), literal);
  }
});

await test("dense architecture previews are bounded; expansion and the narrow inspector retain full relationships", () => {
  const nodes: Diagram["nodes"] = Array.from({ length: 18 }, (_, i) => ({
    id: `n${String(i)}`,
    kind: i === 0 ? "system" : "container",
    label: `Service ${String(i)}`,
    detail: `Responsibility ${String(i)}.`,
    technology: "TypeScript",
  }));
  const edges = nodes.slice(2).map((node, index) => ({
    from: `n${String(index + 1)}`,
    to: node.id,
    label: `Delivers payload ${String(index + 1)} to its subscriber`,
    technology: "gRPC",
  }));
  const dense: Diagram = {
    title: "Delivery",
    systemId: "n0",
    view: "container",
    nodes,
    edges,
  };
  const preview = renderDiagram(dense, monochrome, false).render(60);
  assert.ok(preview.length < 18);
  assert.match(preview.join(" "), /17 elements · 16 relationships/u);
  const full = renderDiagram(dense, monochrome, true)
    .render(60)
    .map(stripTerminalSequences)
    .join(" ");
  assert.match(full, /Delivers payload 16/u);
  assert.match(full, /Responsibility 17/u);
  const narrow = canvas(dense, "container", 12, "n16");
  assert.equal(narrow.nodeOrder.length, 17);
  assert.match(narrow.lines[narrow.focusLine] ?? "", /▸Service 16/u);
  const list = renderDiagramCanvas(dense, monochrome, "container", "n16", 12, {
    rows: 12,
    list: true,
  });
  assert.match(list.lines[list.focusLine] ?? "", /▸/u);
  assert.match(list.lines.join(" "), /gRPC/u);
  assert.ok(narrow.lines.every((line) => visibleWidth(line) <= 12));
  assert.match(narrow.lines.join(" "), /gRPC/u);
  assert.deepEqual(canvas(dense, "container", 0).lines, []);
});

await test("a parallel relationship or cycle keeps each verb even if the layout shares its connectors", () => {
  const graph: Diagram = {
    ...architecture,
    edges: [
      { from: "merchant", to: "visibility", label: "Reviews history" },
      { from: "merchant", to: "visibility", label: "Creates label" },
      { from: "visibility", to: "merchant", label: "Sends status" },
      { from: "visibility", to: "visibility", label: "Recalculates" },
    ],
  };
  const text = canvas(graph, "context", 80).lines.join("\n");
  for (const label of ["Reviews history", "Creates label", "Sends status", "Recalculates"]) {
    assert.ok(text.includes(label), label);
  }
});

await test("scoped access keeps both incoming paths and the API boundary at wide and narrow sizes", () => {
  for (const [width, rows] of [
    [156, 24],
    [196, 31],
    [76, 12],
  ] as const) {
    const pane = { rows, list: false };
    const context = renderDiagramCanvas(
      scopedAccess,
      monochrome,
      "context",
      "service",
      width,
      pane,
    );
    const containers = renderDiagramCanvas(
      scopedAccess,
      monochrome,
      "container",
      "api",
      width,
      pane,
    );
    for (const graph of [context, containers]) {
      assert.ok(graph.lines.length <= rows);
      assert.ok(graph.lines.every((line) => visibleWidth(line) <= width));
      assert.doesNotMatch(
        graph.lines.join("\n"),
        /Supplies the signed|configuration provider|Graph unavailable/u,
      );
      const end = graph.lines[graph.focusLine] ?? "";
      const direct = graph.lines.find((line) => line.includes("▲")) ?? "";
      assert.ok(
        direct.indexOf("▲") > end.indexOf("┃") && direct.indexOf("▲") < end.lastIndexOf("┃"),
      );
      assert.ok(
        graph.lines.some(
          (line) => line.includes("└──") && line.indexOf("┘") === direct.indexOf("▲"),
        ),
      );
    }
    assert.match(context.lines.join("\n"), /Client app\s+├┐/u);
    assert.match(context.lines.join("\n"), /Provisioner\s+├┘/u);
    assert.match(
      context.lines[context.focusLine] ?? "",
      /├─+▶│ Identity proxy ├─+▶┃ Status service ┃/u,
    );
    assert.equal(context.nodeOrder.length, 4);
    assert.equal(containers.nodeOrder.length, 3);
    const boundary = containers.lines.findIndex((line) => line.includes("┌ Status service "));
    assert.ok(boundary >= 0 && boundary < containers.focusLine);
    assert.match(containers.lines[containers.focusLine] ?? "", /│┃\s+Status API and\s+┃│/u);
    assert.match(
      containers.lines.join("\n"),
      /Provisioner\s+├─+▶│ Identity proxy ├─+▶│┃ application policy ┃│/u,
    );
  }
});

await test("long boundary titles and duplicate prefixes keep distinct selectable nodes", () => {
  const label =
    "Shared application identity and grant verification for international parcel tracking workspaces";
  const diagram: Diagram = {
    title: "Service map",
    systemId: "service",
    nodes: [
      {
        id: "service",
        kind: "system",
        label: "Parcel visibility and status service",
        detail: "Boundary",
      },
      ...["reader", "writer"].map((id) => ({ id, label, kind: "container" as const, detail: id })),
    ],
    edges: [{ from: "reader", to: "writer", label: "Requests update" }],
  };
  const graph = renderDiagramCanvas(diagram, monochrome, "container", "writer", 110, {
    rows: 32,
    list: false,
  });
  const text = graph.lines.join("\n");
  assert.match(text, /┌ Parcel visibility and s…/u);
  assert.match(text, /… \(reader\)/u);
  assert.match(text, /… \(writer\)/u);
  assert.match(text, /▶/u);
  assert.deepEqual(graph.nodeOrder, ["reader", "writer"]);
  assert.match(
    renderDiagram(diagram, monochrome, true, "container").render(140).join("\n"),
    /workspaces \(writer\)/u,
  );
});

await test("a wide fan-out follows each focused endpoint across a resize", () => {
  const branches: Diagram["nodes"] = Array.from({ length: 9 }, (_, i) => ({
    id: `s${String(i)}`,
    label: `Receiver ${String(i)}`,
    detail: "Reads events",
    kind: "system",
  }));
  const diagram: Diagram = {
    title: "Distribution",
    systemId: "source",
    nodes: [{ id: "source", kind: "system", label: "Source", detail: "Emits events" }, ...branches],
    edges: branches.map((node) => ({ from: "source", to: node.id, label: "Sends event" })),
  };
  for (const node of branches) {
    for (const width of [40, 76, 200, 40]) {
      const graph = renderDiagramCanvas(diagram, monochrome, "context", node.id, width, {
        rows: 12,
        list: false,
      });
      assert.equal(graph.nodeOrder.length, diagram.nodes.length);
      assert.ok(graph.lines.every((line) => visibleWidth(line) <= width));
      const selected = graph.lines[graph.focusLine] ?? "";
      assert.ok(selected.includes(node.label) && selected.includes("┃"), selected);
    }
  }
});

await test("a return edge crossing the title keeps the boundary in one piece", () => {
  const diagram: Diagram = {
    title: "Subscriptions",
    systemId: "service",
    nodes: [
      {
        id: "service",
        label: "Availability notifications service",
        kind: "system",
        detail: "Tracks availability",
      },
      { id: "app", label: "Client", kind: "system", detail: "Receives updates" },
      { id: "api", label: "API", kind: "container", detail: "Sends updates" },
    ],
    edges: [
      { from: "app", to: "api", label: "Subscribe" },
      { from: "api", to: "app", label: "Notify" },
    ],
  };
  const { lines } = renderDiagramCanvas(diagram, monochrome, "container", "api", 40, {
    rows: 26,
    list: false,
  });
  assert.ok(lines.every((line) => visibleWidth(line) <= 40));
  assert.match(lines.join("\n"), /┌ Availability notificati… ┐/u);
  assert.match(lines.join("\n"), /▼ │/u);
  assert.match(lines.join("\n"), /│ ▲/u);
});

await test("compact labels wrap before panning a three-column request path", () => {
  const names = new Map([
    ["service", "Notification service"],
    ["infra", "Platform provisioning"],
    ["auth", "Cloud identity gateway"],
    ["app", "Consuming application"],
    ["api", "Notification API and app policy"],
  ]);
  const diagram = {
    ...scopedAccess,
    nodes: scopedAccess.nodes.map((node) => ({ ...node, label: names.get(node.id) ?? node.label })),
  };
  for (const view of ["context", "container"] as const) {
    const selected = view === "container" ? "api" : "service";
    const { lines } = renderDiagramCanvas(diagram, monochrome, view, selected, 76, {
      rows: 12,
      list: false,
    });
    const text = lines.join("\n");
    assert.ok(lines.length <= 12 && lines.every((line) => visibleWidth(line) <= 76));
    assert.doesNotMatch(text, /…|▸/u);
    assert.match(text, /Platform/u);
    assert.match(text, /provisioning/u);
    assert.match(text, /Cloud identity/u);
    assert.match(text, /gateway/u);
    assert.match(text, /Notification/u);
    assert.match(text, /▲/u);
  }
});

await test("a shared frame arrow pairs each caller with the right container in both densities", () => {
  for (const label of ["Tracker", "Parcel tracking and notification service"]) {
    const diagram: Diagram = {
      title: "Two entry points",
      systemId: "tracker",
      nodes: [
        { id: "tracker", kind: "system", label, detail: "Tracks parcels" },
        { id: "merchant", kind: "person", label: "Merchant", detail: "Looks up status" },
        { id: "partner", kind: "system", label: "Partner", detail: "Pushes events" },
        { id: "api", kind: "container", label: "API", detail: "Returns status" },
        { id: "events", kind: "container", label: "Events", detail: "Ingests scans" },
      ],
      edges: [
        { from: "merchant", to: "api", label: "Reads status", technology: "HTTPS" },
        { from: "partner", to: "events", label: "Sends scan", technology: "gRPC" },
      ],
    };
    const { lines } = renderDiagramCanvas(diagram, monochrome, "container", "api", 150, {
      rows: 24,
      list: false,
    });
    // Each crossing terminates on the shared boundary. Its two endpoints need a matching marker.
    const text = lines.join("\n");
    assert.equal(text.match(/\[1\]/gu)?.length, 2, text);
    assert.equal(text.match(/\[2\]/gu)?.length, 2, text);
  }
});

await test("expanded transcripts retain full boundaries and container technologies in compact layouts", () => {
  const boundary = "Parcel tracking and notification service";
  const diagram: Diagram = {
    ...scopedAccess,
    nodes: scopedAccess.nodes.map((node) => {
      if (node.id === scopedAccess.systemId) {
        return { ...node, label: boundary };
      }

      if (node.kind === "container") {
        return { ...node, technology: "TypeScript" };
      }

      return node;
    }),
  };
  const expanded = renderDiagram(diagram, monochrome, true, "container").render(140).join("\n");
  assert.ok(expanded.includes(boundary), expanded);
  assert.match(expanded, /Container · TypeScript/u);
  assert.match(expanded, /Signed identity\s+assertion/u);
});

await test("static transcripts prefer a taller complete path over a clipped horizontal path", () => {
  const nodes: Diagram["nodes"] = Array.from({ length: 10 }, (_, i) => ({
    id: `s${String(i)}`,
    kind: "system",
    label: `Service ${String(i)}`,
    detail: "Processes requests",
  }));
  const diagram: Diagram = {
    title: "Request chain",
    systemId: "s0",
    nodes,
    edges: nodes
      .slice(1)
      .map((node, i) => ({ from: `s${String(i)}`, to: node.id, label: "Invokes" })),
  };
  const expanded = renderDiagram(diagram, monochrome, true)
    .render(140)
    .map(stripTerminalSequences)
    .join("\n");
  assert.match(expanded, /│\s*Service 9\s*│/u);
  assert.equal(expanded.match(/▼/gu)?.length, 9);
  assert.doesNotMatch(expanded, /…/u);
});

await test("an abbreviated local action has no orphaned number in the inspector", () => {
  const diagram: Diagram = {
    ...scopedAccess,
    edges: [
      { from: "app", to: "service", label: "Calls the service with short-lived credentials" },
    ],
  };
  const pane = renderDiagramCanvas(diagram, monochrome, "context", "app", 156, {
    rows: 24,
    list: false,
  });
  assert.doesNotMatch(pane.lines.join("\n"), /\[1\]/u);
  const expanded = renderDiagram(diagram, monochrome, true).render(156).join("\n");
  assert.match(
    expanded,
    /Client app → Status service\s+·\s+Calls the service with short-lived credentials/u,
  );
});
