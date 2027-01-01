import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  initTheme,
  ToolExecutionComponent,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  ProcessTerminal,
  stripTerminalSequences,
  Text,
  TuiMainScreen,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { registerFetchRendering } from "../model-tools/fetch-renderer.ts";
import { codemodeRenderers } from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/renderer.js";
import {
  loadThemeFromPath,
  setThemeInstance,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

const url = "https://developer.atlassian.com/cloud/assets/Swagger.v3.json";
const args = { url, mode: "raw" };
const call = { name: "fetch_content", args: JSON.stringify(args), status: "ok", durationMs: 432 };
const header = "Script completed\nWall time 0.5 seconds\nOutput:\n";
const block = (text: string) => ({ type: "text", text });
const native = {
  renderCall: () => new Text("original call", 0, 0),
  renderResult: () => new Text("original result", 0, 0),
};

function row(script: boolean) {
  const ui = new TuiMainScreen(new ProcessTerminal());
  ui.requestRender = () => {};
  const name = script ? "codemode" : "fetch_content";
  let renderer: ToolRenderers | undefined;
  registerFetchRendering({
    registerToolRenderer(resolve) {
      assert.equal(
        resolve("web_search", () => native),
        native,
      );
      renderer = resolve(name, () => (script ? codemodeRenderers : native));
    },
  });
  assert.ok(renderer);

  return new ToolExecutionComponent(
    name,
    "fetch",
    script ? { code: "" } : args,
    { showImages: false },
    renderer,
    ui,
    ".",
  );
}

function display(card: ToolExecutionComponent, width = 100) {
  const lines = card.render(width);
  assert.ok(lines.every((line) => visibleWidth(line) <= width));
  return stripTerminalSequences(lines.join("\n"));
}

await test("Code Mode formats numbered fetch results without changing native timing, expansion or script values", (t) => {
  const theme = loadThemeFromPath(
    fileURLToPath(new URL("../resources/sage-midnight.json", import.meta.url)),
    "truecolor",
  );
  setThemeInstance(theme);
  t.after(() => {
    initTheme("dark", false);
  });
  const card = row(true);
  const output = [
    "==> text 1/3 <==",
    '{"k":"ObjectSchemaList","required":["startAt","values"],"last":false}',
    "==> text 2/3 <==",
    String.raw`{"id":9007199254740993,"id":1.00,"doc":"a, b: [\"]","ok":true,"value":null}`,
    "==> text 3/3 <==",
    '[{"final":42},[],{}]',
  ].join("\n");
  const result = {
    content: [block(header), block(output)],
    details: { calls: [call] },
    isError: false,
    durationMs: 521,
  };
  const copy = structuredClone(result);
  card.updateResult(result);
  const collapsed = display(card);
  assert.ok(collapsed.includes(`✓ fetch_content ${url} · raw 432ms`));
  assert.match(collapsed, /1\/3 {2}JSON\s+\{\s+"k": "ObjectSchemaList"/u);
  assert.match(collapsed, /more lines.*to expand/u);
  assert.doesNotMatch(collapsed, /Script completed|final/u);
  card.setExpanded(true);
  const ansi = card.render(100).join("\n");
  for (const token of [
    theme.fg("syntaxMember", '"k"'),
    theme.fg("syntaxString", '"ObjectSchemaList"'),
    theme.fg("syntaxNumber", "42"),
    theme.fg("syntaxBooleanFalse", "false"),
    theme.fg("syntaxNull", "null"),
  ]) {
    assert.ok(ansi.includes(token), token);
  }
  for (const width of [100, 38, 100]) {
    const expanded = display(card, width);
    assert.match(expanded, /2\/3 {2}JSON/u);
    assert.match(expanded, /"id": 9007199254740993,\s+"id": 1\.00/u);
    assert.ok(expanded.includes(String.raw`"doc": "a, b: [\"]"`));
    assert.match(expanded, /3\/3 {2}JSON[\s\S]*"final": 42[\s\S]*Took 0\.5s/u);
  }
  card.setExpanded(false);
  assert.equal(display(card), collapsed);
  assert.deepEqual(result, copy);
});

await test("Code Mode colors complete JSON even without a fetch and retains the original layout", (t) => {
  const theme = loadThemeFromPath(
    fileURLToPath(new URL("../resources/sage-midnight.json", import.meta.url)),
    "truecolor",
  );
  setThemeInstance(theme);
  t.after(() => {
    initTheme("dark", false);
  });
  const card = row(true);
  const text = '[{"rows":957,"active":true,"note":null}]';
  const key = theme.fg("syntaxMember", '"rows"');
  for (const calls of [[], [{ ...call, name: "bash", args: '{"command":"report"}' }]]) {
    const result = { content: [block(header), block(text)], details: { calls }, isError: false };
    card.updateResult(result);
    const ansi = card.render(100).join("\n");
    assert.ok(ansi.includes(key));
    assert.ok(ansi.includes(theme.fg("syntaxNumber", "957")));
    assert.ok(stripTerminalSequences(ansi).includes(text));
    for (const change of [
      { isError: true },
      { details: { calls, fullOutputPath: "spill.txt" } },
      { content: [block(header), block(text + "\nnotice")] },
    ]) {
      card.updateResult({ ...result, ...change });
      assert.ok(!card.render(100).join("\n").includes(key));
    }
  }
});

await test("Code Mode retains mixed output, failures, clipped arguments and unrelated tools", () => {
  initTheme("dark", false);
  const card = row(true);
  card.setExpanded(true);
  const clipped = { ...call, args: '{"url":"https://example.org/...' };
  const output =
    '==> text 1/2 <==\n{"id":4}\n==> text 2/2 <==\nstill plain\n<console_output>\nlog\n</console_output>';
  card.updateResult({
    content: [block(header), block(output)],
    details: { calls: [clipped] },
    isError: false,
  });
  const view = display(card);
  assert.ok(view.includes(clipped.args));
  assert.match(view, /"id": 4/u);
  assert.match(view, /still plain\s+<console_output>\s+log/u);
  card.updateResult({
    content: [
      block(header),
      block('{"fetched":true}\n<console_output>\nsource log\n</console_output>'),
    ],
    details: { calls: [call] },
    isError: false,
  });
  assert.match(display(card), /"fetched": true\s+\}\s+<console_output>\s+source log/u);
  for (const value of ['{"missing":', `${"[".repeat(30)}0${"]".repeat(30)}`]) {
    card.updateResult({
      content: [block(header), block(value)],
      details: { calls: [call] },
      isError: false,
    });
    assert.ok(display(card).includes(value));
  }
  for (const [name, isError] of [
    ["read", false],
    ["fetch_content", true],
  ] as const) {
    card.updateResult({
      content: [block(header), block('{"id":4}')],
      details: { calls: [{ ...call, name }] },
      isError,
    });
    assert.ok(display(card).includes('{"id":4}'));
  }
});

await test("direct fetch shows full retained text, storage notes and native exceptional states", () => {
  initTheme("dark", false);
  const card = row(false);
  const source = JSON.stringify({ title: "Schema", summary: "abc ".repeat(165), last: true });
  const details = {
    urls: [url],
    urlCount: 1,
    successful: 1,
    title: "Schema",
    totalChars: source.length,
    mode: "raw",
  };
  const result = {
    content: [block(source), block("Stored as responseId 9")],
    details,
    isError: false,
  };
  card.updateResult(result, true);
  assert.match(display(card), /original result/u);
  card.updateResult(result);
  assert.match(display(card, 54), /to expand/u);
  card.setExpanded(true);
  assert.match(display(card, 54), /"last": true\s+\}\s+Stored as responseId 9/u);
  for (const fallback of [
    { isError: true },
    { details: { ...details, urlCount: 2 } },
    { content: [{ type: "image" }] },
    { details: { ...details, error: "offline" } },
  ]) {
    card.updateResult({ ...result, ...fallback });
    assert.match(display(card), /original result/u);
  }
  card.updateResult({
    ...result,
    details: { ...details, truncated: true },
    content: [block('{"incomplete":\n---\nShowing 14 of 40000 chars')],
  });
  assert.match(display(card), /\[truncated\][\s\S]*Showing 14 of 40000 chars/u);
  card.updateResult({
    ...result,
    details: { ...details, mode: "readable" },
    content: [block("# Guide\n\n**Safe** \x1b[2Jtext")],
  });
  assert.match(display(card), /Guide\s+Safe text/u);
  assert.ok(!card.render(100).join("\n").includes("\x1b[2J"));
});
