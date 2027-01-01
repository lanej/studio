import assert from "node:assert/strict";
import { test } from "node:test";
import {
  alternateFlowchart,
  chooseDiagram,
  diagramBounds,
  diagramRasterScale,
  readablePlacement,
} from "../diagram/mermaid-layout.ts";

await test("change only top-level direction and leave other diagram types and explicit reverse directions alone", () => {
  const source =
    "---\ntitle: Test\n---\n%% comment\nflowchart TD\n subgraph X\n direction TB\n A[LR] --> B\n end";
  assert.equal(alternateFlowchart(source), source.replace("flowchart TD", "flowchart LR"));
  assert.equal(alternateFlowchart("graph LR; A --> B"), "graph TD; A --> B");
  assert.equal(alternateFlowchart("sequenceDiagram\n A->>B: flowchart TD"), undefined);
  assert.equal(alternateFlowchart("flowchart RL\n A --> B"), undefined);
});

await test("use actual SVG bounds and ignore unrelated tooltip font", () => {
  assert.deepEqual(
    diagramBounds(
      '<svg viewBox="-10 5 500 1200"><style>#my-svg{font-size:16px}.tooltip{font-size:12px}</style></svg>',
    ),
    { width: 500, height: 1200, fontSize: 16 },
  );
  assert.equal(diagramBounds('<svg viewBox="0 0 0 9"></svg>'), undefined);
});

const td = { width: 500, height: 1200, fontSize: 16, pixelWidth: 1000, pixelHeight: 2400 };
const lr = { width: 1200, height: 500, fontSize: 16, pixelWidth: 2400, pixelHeight: 1000 };
const viewport = { widthPx: 1500, heightPx: 600, cellWidthPx: 10, cellHeightPx: 20 };

await test("prefer LR for a wide short viewport, scroll TD when narrow, and reject unreadable width", () => {
  assert.equal(chooseDiagram([td, lr], viewport)?.variant, lr);
  assert.equal(chooseDiagram([td, lr], { ...viewport, widthPx: 650 })?.variant, td);
  assert.equal(chooseDiagram([td, lr], { ...viewport, widthPx: 250 }), undefined);
  assert.equal(chooseDiagram([td], viewport)?.variant, td);
  assert.equal(chooseDiagram([td, lr], { ...viewport, heightPx: 1400 })?.variant, td);
});

await test("a hard minimum accounts for smaller labels, actual PNG aspect and whole-row rounding", () => {
  assert.equal(
    diagramBounds(
      '<svg viewBox="0 0 500 600"><style>#my-svg{font-size:16px}#my-svg .edgeLabel{font-size:12px!important}.mermaidTooltip{font-size:10px}</style><text font-size="11px">x</text></svg>',
    )?.fontSize,
    11,
  );
  const variant = { ...td, width: 503, height: 121, pixelWidth: 1005, pixelHeight: 243 };
  const placement = readablePlacement(variant, viewport);
  assert(placement);
  assert(placement.labelPx >= 18);
  assert(((placement.rows * 20) / variant.height) * variant.fontSize >= 18);
  assert.equal(
    chooseDiagram([variant], { ...viewport, widthPx: (placement.columns - 1) * 10 }),
    undefined,
  );
  assert.equal(
    readablePlacement({ ...variant, pixelHeight: 121 }, viewport),
    undefined,
    "undersampled PNGs must not be enlarged to simulate detail",
  );
  assert.equal(readablePlacement({ ...variant, fontSize: 8 }, viewport), undefined);
});

await test("terminal font size and operator ratio change the presentation, not the SVG", () => {
  const normal = readablePlacement(td, viewport);
  const larger = readablePlacement(td, { ...viewport, cellHeightPx: 30 });
  const override = readablePlacement(td, { ...viewport, minLabelCellRatio: 1.2 });
  assert(normal && larger && override);
  assert(normal.labelPx >= 18);
  assert(larger.labelPx >= 27);
  assert(override.labelPx >= 24);
  assert(override.columns > normal.columns);
  assert(larger.columns > normal.columns);
});

await test("SVG exports reserve additional raster density within the existing PNG pixel budget", () => {
  assert.equal(diagramRasterScale({ width: 1550, height: 500, fontSize: 16 }), 4);
  assert.equal(diagramRasterScale({ width: 500, height: 1200, fontSize: 16 }), 2);
  assert.equal(diagramRasterScale({ width: 6000, height: 20000, fontSize: 16 }), 2);
  assert.equal(diagramRasterScale(undefined), 1);
});
