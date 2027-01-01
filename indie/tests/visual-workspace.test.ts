import assert from "node:assert/strict";
import { test } from "node:test";
import { previewSvg } from "../diagram/svg-preview.ts";
import { replaceViews, type Display, type View } from "../visual-workspace/buffers.ts";
import { change, describe, initial } from "../visual-workspace/workspace.ts";

const png = await previewSvg('<svg width="20" height="10"><rect width="8" height="4"/></svg>');
const view = { title: "Total", summary: "Two modeled groups", png };
const batch = new Map([
  ["total", view],
  ["unit", { ...view, title: "Per prospect" }],
]);

function open(): Display {
  return replaceViews({ state: initial(""), cache: new Map() }, "total", batch, 0);
}

await test("A provider batch seeds the picker in one revision without replacing other views", () => {
  const display = open();
  assert.equal(display.state.revision, 1);
  assert.equal(describe(display.state).selectedBuffer, "total");
  const input = { ...view, title: "\x1b[31mUpdated\x1b[0m\n  total" };
  const next = replaceViews(
    display,
    "total",
    new Map([
      ["total", input],
      ["unit", view],
    ]),
    1,
  );
  input.title = "Changed after delivery";
  assert.equal(next.cache.get("total")?.title, "Updated total");
  assert.equal(next.cache.get("unit")?.title, "Per prospect");
  assert.equal(display.cache.get("total")?.title, "Total");
  assert.equal(next.state.revision, 2);
});

await test("Bad batches, stale edits and invalid placements leave the complete last render intact", () => {
  const display = open();
  const before = structuredClone(display);
  const invalid: View[] = [
    { ...view, title: "\x1b[0m" },
    { ...view, summary: " " },
    { ...view, png: png + "\x1b[2J" },
    { ...view, short: "broken" },
    { ...view, png: png.slice(0, -4) },
  ];
  for (const bad of invalid) {
    assert.throws(() =>
      replaceViews(
        display,
        "total",
        new Map([
          ["new", view],
          ["total", bad],
        ]),
        1,
      ),
    );
  }
  assert.throws(() => replaceViews(display, "absent", new Map([["new", view]]), 1), /Missing/);
  assert.throws(() => replaceViews(display, "../file", new Map([["../file", view]]), 1), /Invalid/);
  const large = new Map<string, View>();
  for (let n = 0; n < 8; n++) {
    large.set(String(n), view);
  }
  assert.throws(() => replaceViews(display, "0", large, 1), /Nine buffers/);
  assert.deepEqual(display, before);
  const split = replaceViews(display, "unit", batch, 1, "split");
  const copy = structuredClone(split);
  assert.throws(() => replaceViews(split, "total", batch, 1), /selected unit/);
  assert.throws(() => replaceViews(split, "total", batch, 2, "split"), /Already split/);
  assert.deepEqual(split, copy);
});

await test("Updating a hidden buffer preserves tabs, selection and visibility", () => {
  const display = open();
  const tab = change(display.state, { op: "new_tab", metric: "unit" }, 1);
  const state = change(tab, { op: "toggle_visibility" }, 2);
  const replaced = replaceViews(
    { ...display, state },
    "total",
    new Map([["total", { ...view, title: "Updated" }]]),
    3,
  );
  assert.deepEqual(describe(replaced.state), { ...describe(state), revision: 4 });
  assert.equal(replaced.cache.get("total")?.title, "Updated");
});
