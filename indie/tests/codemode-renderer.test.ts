import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initTheme,
  ToolExecutionComponent,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
  ProcessTerminal,
  stripTerminalSequences,
  TuiMainScreen,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { codemodeRenderers } from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/renderer.js";
import { prepareShellSyntax } from "../code-intelligence/shell-syntax.ts";
import { formatScript, registerCodemodeRendering } from "../model-tools/codemode-renderer.ts";

await test("codemode only previews static Markdown and leaves expressions visible", async () => {
  const code = `const a=String.raw\`# Raw\ntext\`;const b=\`# Title\n\${danger()}\`;const c=\`plain\ntext\`;`;
  const parts = await formatScript(code);
  assert.equal(parts.length, 1);
  assert.match(JSON.stringify(parts), /danger\(\)/u);
  await assert.rejects(formatScript("const broken = ["));
});

await test("only verbatim shell arguments get Bash offsets within a formatted Code Mode script", async () => {
  await prepareShellSyntax();
  const parts = await formatScript(
    [
      "const doc = `# Heading\nbody`;",
      "await tools.bash({command: `bun -p '1 + 2'`});",
      `await tools.bash({command: \`bun -p '\${variable}'\`});`,
      "await tools.bash({command: \"bun -p '1 + 2'\\n\"});",
      "await tools.read({command: \"bun -p '1 + 2'\"});",
    ].join("\n"),
  );
  const last = parts.at(-1);
  assert.ok(last && "code" in last);
  const raw = "bun -p '1 + 2'";
  assert.deepEqual(last.shells, [{ start: last.code.indexOf(raw), raw }]);
});

await test("Pi formats a streaming spec and surrounding calls without changing execution or results", async () => {
  initTheme("dark", false);
  let renderer: ToolRenderers | undefined;
  registerCodemodeRendering({
    registerToolRenderer(resolve) {
      assert.equal(
        resolve("bash", () => codemodeRenderers),
        codemodeRenderers,
      );
      renderer = resolve("codemode", () => codemodeRenderers);
    },
  });
  assert.ok(renderer);
  assert.equal(renderer.renderResult, codemodeRenderers.renderResult);
  const code =
    'const spec=`# Work dependencies\n\n- **Verify** handoff\n\n~~~js\nrun();\n~~~`;const tasks=[task("foundation","Establish contracts and isolated test harness",["R1","R2"],{delivery:"local",check:true})];';
  const ui = new TuiMainScreen(new ProcessTerminal());
  const updated = Promise.withResolvers<boolean>();
  ui.requestRender = () => {};
  const args = Object.freeze({ code });
  const row = new ToolExecutionComponent(
    "codemode",
    "preview",
    { code: code.slice(0, code.indexOf("~~~js")) },
    { showImages: false },
    renderer,
    ui,
    ".",
  );
  row.setExpanded(true);
  const read = () => stripTerminalSequences(row.render(96).join("\n"));
  assert.match(read(), /Verify handoff/u);
  assert.doesNotMatch(read(), /# Work dependencies/u);
  for (const suffix of ["const next=", 'const next=task("still; writing', "const next=[1,2,"]) {
    row.updateArgs({ code: code + suffix });
    assert.match(read(), /const next/u);
    assert.match(read(), /Verify handoff/u);
    assert.doesNotMatch(read(), /# Work dependencies/u);
    assert.match(read(), /const tasks = \[\s+task\(/u);
  }
  row.setExpanded(false);
  assert.match(read(), /earlier lines/u);
  assert.match(read(), /const next/u);
  const longSpec = `const spec=\`# **Streaming**\n\n${"Prose with semicolons; ".repeat(3000)}`;
  row.updateArgs({ code: `${longSpec}still arriving` });
  assert.match(read(), /earlier lines/u);
  assert.match(read(), /still arriving/u);
  row.setExpanded(true);
  assert.match(read(), /Streaming/u);
  assert.doesNotMatch(read(), /\*\*Streaming/u);
  assert.match(read(), /still arriving/u);
  row.updateArgs(args);
  row.setArgsComplete();
  ui.requestRender = () => {
    updated.resolve(true);
  };
  assert.match(read(), /Verify handoff/u);
  await updated.promise;
  for (const width of [96, 42, 96]) {
    const rows = row.render(width);
    const plain = stripTerminalSequences(rows.join("\n"));
    assert.match(plain, /Work dependencies/u);
    assert.match(plain, /Verify handoff/u);
    assert.match(plain, /run\(\);/u);
    assert.doesNotMatch(plain, /# Work|\*\*Verify|~~~js/u);
    assert.match(plain, /const tasks = \[\s+task\(\s*"foundation"/u);
    assert.ok(rows.every((line) => visibleWidth(line) <= width));
  }
  row.setExpanded(false);
  assert.match(read(), /more lines/u);
  assert.equal(args.code, code);
});
