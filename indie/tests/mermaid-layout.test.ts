import assert from "node:assert/strict";
import { test } from "node:test";
import { alternateFlowchart, chooseDiagram, diagramBounds, diagramRasterScale } from "../diagram/mermaid-layout.ts";

await test("change only top-level direction and leave other diagram types and explicit reverse directions alone", () => {
  const source = "---\ntitle: Test\n---\n%% comment\nflowchart TD\n subgraph X\n direction TB\n A[LR] --> B\n end";
  assert.equal(alternateFlowchart(source), source.replace("flowchart TD", "flowchart LR"));
  assert.equal(alternateFlowchart("graph LR; A --> B"), "graph TD; A --> B");
  assert.equal(alternateFlowchart("sequenceDiagram\n A->>B: flowchart TD"), undefined);
  assert.equal(alternateFlowchart("flowchart RL\n A --> B"), undefined);
});

await test("use actual SVG bounds and ignore unrelated tooltip font", () => {
  assert.deepEqual(
    diagramBounds('<svg viewBox="-10 5 500 1200"><style>#my-svg{font-size:16px}.tooltip{font-size:12px}</style></svg>'),
    { width: 500, height: 1200, fontSize: 16 },
  );
  assert.equal(diagramBounds('<svg viewBox="0 0 0 9"></svg>'), undefined);
});

await test("prefer LR for a wide short viewport, scroll TD when narrow, and reject unreadable width", () => {
  const td = { width: 500, height: 1200, fontSize: 16 };
  const lr = { width: 1200, height: 500, fontSize: 16 };
  const viewport = { widthPx: 1500, heightPx: 600, cellHeightPx: 20 };
  assert.equal(chooseDiagram([td, lr], viewport)?.variant, lr);
  assert.equal(chooseDiagram([td, lr], { ...viewport, widthPx: 650 })?.variant, td);
  assert.equal(chooseDiagram([td, lr], { ...viewport, widthPx: 250 }), undefined);
  assert.equal(chooseDiagram([td], viewport)?.variant, td);
  assert.equal(chooseDiagram([td, lr], { ...viewport, heightPx: 1400 })?.variant, td);
});

await test("wide SVGs retain enough raster pixels, within the existing PNG pixel budget", () => {
  assert.equal(diagramRasterScale({ width: 1550, height: 500, fontSize: 16 }), 2);
  assert.equal(diagramRasterScale({ width: 500, height: 1200, fontSize: 16 }), 1);
  assert.equal(diagramRasterScale({ width: 6000, height: 20000, fontSize: 16 }), 2);
  assert.equal(diagramRasterScale(undefined), 1);
});
