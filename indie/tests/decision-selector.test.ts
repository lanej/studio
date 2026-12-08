import assert from "node:assert/strict";
import { test } from "node:test";
import { getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import { createSelector } from "@lanej/pi-components";

function shortSelector() {
  initTheme("dark", false);
  const selections: (number | undefined)[] = [];
  const identity = (text: string) => text;
  const selector = createSelector({
    title: "Which option?",
    items: [
      { label: "Option Alpha", description: "First explanation" },
      { label: "Option Beta", description: "Second explanation" },
    ],
    theme: {
      accent: identity,
      muted: identity,
      bold: identity,
      selected: identity,
      markdown: getMarkdownTheme(),
    },
    height: () => 2,
    requestRender() {},
    onSelect: (index) => selections.push(index),
  });
  return { selector, selections };
}

await test("entering hint mode keeps both choices on a fitting option row", () => {
  const { selector, selections } = shortSelector();
  assert.match(selector.render(32)[1] ?? "", /→ Option Alpha.*Option Beta/u);
  selector.handleInput(";");
  assert.match(selector.render(32)[1] ?? "", /a Option Alpha.*s Option Beta/u);
  selector.handleInput("s");
  assert.match(selector.render(32)[1] ?? "", /→ Option Beta/u);
  assert.deepEqual(selections, []);
  selector.handleInput("\r");
  assert.deepEqual(selections, [1]);
});

await test("resizing in hint mode withdraws hidden hints and restores them when visible", () => {
  const { selector, selections } = shortSelector();
  selector.render(32);
  selector.handleInput(";");
  assert.match(selector.render(32)[1] ?? "", /s Option Beta/u);
  assert.doesNotMatch(selector.render(20).join("\n"), /Option Beta/u);
  selector.handleInput("s");
  assert.match(selector.render(20)[1] ?? "", /a Option Alpha/u);
  assert.match(selector.render(32)[1] ?? "", /s Option Beta/u);
  selector.handleInput("s");
  assert.match(selector.render(32)[1] ?? "", /→ Option Beta/u);
  assert.deepEqual(selections, []);
});

await test("the preview identifies the selected option when another option is still visible", () => {
  initTheme("dark", false);
  const identity = (text: string) => text;
  const selector = createSelector({
    title: "Which option?",
    items: [
      {
        label: "Option Alpha",
        description: "First paragraph\n\nSecond paragraph\n\nThird paragraph\n\nFinal paragraph",
      },
      { label: "Option Beta", description: "Second explanation" },
    ],
    theme: {
      accent: identity,
      muted: identity,
      bold: identity,
      selected: identity,
      markdown: getMarkdownTheme(),
    },
    height: () => 9,
    requestRender() {},
    onSelect() {},
  });
  selector.render(31);
  selector.handleInput("\x04");
  const page = selector.render(31).join("\n");
  assert.match(page, /Selected · Option Alpha/u);
});
