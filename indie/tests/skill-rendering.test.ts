import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  createReadTool,
  createReadToolDefinition,
  defineTool,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ReadToolInput,
  type ToolRenderers,
  SessionManager,
  SettingsManager,
  initTheme,
  ToolExecutionComponent,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  Text,
  stripTerminalSequences,
  visibleWidth,
  ProcessTerminal,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import { claudeTools } from "../model-tools/dialects/claude.ts";
import { modelToolRenderers } from "../model-tools/rendering.ts";
import { readRenderers, registerReadRendering } from "../model-tools/read-renderer.ts";
import { loadAllHighlightLanguages } from "../node_modules/@earendil-works/pi-coding-agent/dist/utils/syntax-highlight.js";
import { theme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

const document =
  "# Skill heading\n\n- first item\n- **second item**\n\n[Documentation](https://example.com/skill)\n\n```ts\nconst answer = 42;\n```\n";

type Resolver = Parameters<ExtensionAPI["registerToolRenderer"]>[0];

await test("File read middleware composes without changing other tools or call renderers", () => {
  let resolver: Resolver | undefined;
  registerReadRendering({
    registerToolRenderer(value: Resolver) {
      resolver = value;
    },
  });
  assert.ok(resolver !== undefined);
  const base = {
    renderCall: () => new Text("native call", 0, 0),
    renderResult: () => new Text("downstream result", 0, 0),
  };
  let nextCalls = 0;
  const result = resolver("read", () => {
    nextCalls++;
    return base;
  });
  assert.equal(nextCalls, 1);
  assert.equal(result?.renderCall, base.renderCall);
  for (const name of ["skill", "bash", "grep", "write"]) {
    assert.equal(
      resolver(name, () => base),
      base,
    );
  }
  assert.equal(
    resolver("read", () => undefined),
    undefined,
  );
  const callOnly = { renderCall: () => new Text("original header", 0, 0) };
  assert.equal(
    resolver("read", () => callOnly),
    callOnly,
  );
});

await test("expanded Markdown reads render documents and ranges while retaining native fallbacks", async (t) => {
  initTheme("dark", false);
  const cwd = await mkdtemp(join(tmpdir(), "studio-skill-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "example"));
  await writeFile(join(cwd, "example/SKILL.md"), document);
  const referencePath = "example/verification.MD";
  const section = [
    "## Verification",
    "",
    "| Layer | Status |",
    "| --- | --- |",
    "| Tile | Ready |",
  ].join("\n");
  await writeFile(join(cwd, referencePath), ["Preface", section, "", "Closing notes"].join("\n"));
  const created = await createAgentSessionFromServices({
    services: await createAgentSessionServices({
      cwd,
      agentDir: cwd,
      settingsManager: SettingsManager.inMemory({}),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        extensionFactories: [registerReadRendering],
      },
    }),
    sessionManager: SessionManager.inMemory(cwd),
    tools: ["read"],
  });
  try {
    const session = created.session;
    await session.bindExtensions({ mode: "rpc" });
    const native = session.getToolDefinition("read");
    assert.ok(native !== undefined);
    const rendered = session.extensionRunner.resolveToolRenderers("read", () => native);
    assert.ok(rendered !== undefined);
    const rawResult = await createReadTool(cwd).execute("fixture", {
      path: "example/SKILL.md",
    });
    assert.deepEqual(rawResult.content, [{ type: "text", text: document }]);
    const outcome = { result: rawResult, isError: false };
    const result = { ...rawResult, isError: false };
    const before = JSON.stringify(outcome.result);
    const ui = new TuiMainScreen(new ProcessTerminal());
    const component = (args: object, renderers = rendered) =>
      new ToolExecutionComponent(
        "read",
        "fixture",
        args,
        { showImages: false },
        renderers,
        ui,
        cwd,
      );
    for (const args of [{ path: "example/SKILL.md" }, { file_path: "example/SKILL.md" }]) {
      const actual = component(args);
      const original = component(args, native);
      actual.updateResult(result);
      original.updateResult(result);
      assert.deepEqual(actual.render(100), original.render(100));
      assert.match(stripTerminalSequences(actual.render(100).join("\n")), /\[skill\] example/u);
      actual.setExpanded(true);
      original.setExpanded(true);
      assert.match(stripTerminalSequences(original.render(100).join("\n")), /# Skill heading/u);
      for (const width of [100, 60, 40, 100]) {
        const rows = actual.render(width);
        const plain = stripTerminalSequences(rows.join("\n"));
        assert.match(plain, /Skill heading/u);
        assert.match(plain, /first item/u);
        assert.match(plain, /Documentation/u);
        assert.match(plain, /const answer = 42/u);
        assert.doesNotMatch(plain, /# Skill heading|\*\*second item\*\*/u);
        assert.ok(rows.every((row) => visibleWidth(row) <= width));
      }
      actual.setExpanded(false);
      original.setExpanded(false);
      assert.deepEqual(actual.render(60), original.render(60));
    }
    const reference = createReadTool(cwd);
    for (const args of [
      { path: referencePath },
      { path: referencePath, offset: 1, limit: 105 },
      { path: referencePath, offset: 2, limit: 5 },
    ]) {
      const response = { ...(await reference.execute("reference", args)), isError: false };
      const beforeRender = structuredClone(response);
      const actual = component(args);
      const original = component(args, native);
      actual.updateResult(response);
      original.updateResult(response);
      assert.deepEqual(actual.render(100), original.render(100));
      actual.setExpanded(true);
      const plain = stripTerminalSequences(actual.render(100).join("\n"));
      assert.match(plain, /Verification/u);
      assert.match(plain, /│ Layer\s*│ Status\s*│/u);
      assert.match(plain, /│ Tile\s*│ Ready\s*│/u);
      assert.doesNotMatch(plain, /## Verification|\| ---/u);
      if (args.offset === 2) {
        assert.match(plain, /verification\.MD:2-6/u);
        assert.match(plain, /\[2 more lines in file\. Use offset=7 to continue\.\]/u);
        assert.doesNotMatch(plain, /Preface|Closing notes/u);
      } else {
        if (args.limit === 105) {
          assert.match(plain, /verification\.MD:1-105/u);
        }

        assert.match(plain, /Preface/u);
        assert.match(plain, /Closing notes/u);
      }

      assert.deepEqual(response, beforeRender);
    }
    // The same text is Pi's continuation at limit 2, and literal code at EOF.
    const notice = "[2 more lines in file. Use offset=3 to continue.]";
    const fencePath = "example/fence.md";
    await writeFile(join(cwd, fencePath), ["```", "example", "", notice].join("\n"));
    for (const limit of [2, 105]) {
      const args = { path: fencePath, limit };
      const actual = component(args);
      actual.updateResult({ ...(await reference.execute("fence", args)), isError: false });
      actual.setExpanded(true);
      const rows = actual.render(100);
      const style = limit === 2 ? "muted" : "mdCodeBlock";
      assert.ok(rows.some((row) => row.includes(theme.fg(style, notice))));
    }
    for (const args of [{ path: "ordinary.txt" }, { path: "SKILL.md.bak" }]) {
      const actual = component(args);
      const original = component(args, native);
      actual.updateResult(result);
      original.updateResult(result);
      actual.setExpanded(true);
      original.setExpanded(true);
      assert.deepEqual(actual.render(60), original.render(60));
    }
    const actual = component({ path: "example/SKILL.md" });
    const original = component({ path: "example/SKILL.md" }, native);
    actual.setExpanded(true);
    original.setExpanded(true);
    const fallbackResults = [
      { ...result, isError: true },
      {
        ...result,
        details: {
          truncation: {
            truncated: true,
            truncatedBy: "lines",
            outputLines: 4,
            totalLines: 12,
          },
        },
      },
      { ...result, details: { imageUnsupportedByModel: "fixture" } },
      { ...result, details: { unknownMetadata: true } },
      {
        ...result,
        content: [{ type: "text" as const, text: "\x1b[31mraw" }],
      },
      { ...result, content: [{ type: "text" as const, text: "" }] },
      { ...result, content: [] },
      {
        ...result,
        content: [...outcome.result.content, ...outcome.result.content],
      },
      {
        ...result,
        content: [{ type: "image" as const, mimeType: "image/png", data: "" }],
      },
    ];
    for (const fallback of fallbackResults) {
      actual.updateResult(result);
      actual.render(60); // Transition from our Markdown to native Text.
      actual.updateResult(fallback);
      original.updateResult(fallback);
      assert.deepEqual(actual.render(60), original.render(60));
    }
    actual.updateResult(result, true);
    original.updateResult(result, true);
    assert.deepEqual(actual.render(60), original.render(60));
    assert.equal(JSON.stringify(outcome.result), before);
  } finally {
    created.session.dispose();
  }
});

await test("Pi continuation notices are distinct from source across file types and automatic caps", async (t) => {
  initTheme("dark", false);
  await loadAllHighlightLanguages();
  const cwd = await mkdtemp(join(tmpdir(), "studio-read-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const read = createReadTool(cwd);
  const native = defineTool(createReadToolDefinition(cwd));
  const registered = readRenderers(native);
  const ui = new TuiMainScreen(new ProcessTerminal());
  const render = (
    args: ReadToolInput,
    result: Parameters<ToolExecutionComponent["updateResult"]>[0],
    renderers: ToolRenderers,
  ) => {
    const card = new ToolExecutionComponent(
      "read",
      "fixture",
      args,
      { showImages: false },
      renderers,
      ui,
      cwd,
    );
    card.updateResult(result);
    card.setExpanded(true);
    return card.render(100);
  };

  const notice = "[2 more lines in file. Use offset=3 to continue.]";
  const description = "Cast as STRING. NULL when no rating operations recorded.";
  const yaml = `description: ${description}\nvalue: NULL`;
  for (const [path, source, remainder] of [
    ["checks.yml", yaml, "# more\n# end"],
    ["checks.yaml", yaml, "# more\n# end"],
    ["module.ts", "const n = 1;\nexport { n };", "// more\n// end"],
    ["module.py", 'message = """first line\nstill in the string', 'last line"""\nprint(message)'],
    ["notes.unknown", "source one\nsource two", `\n${notice}`],
    ["NOTICE", "source one\nsource two", `\n${notice}`],
  ] as const) {
    await writeFile(join(cwd, path), `${source}\n${remainder}`);
    const args = { path, limit: 2 };
    const result = { ...(await read.execute("read", args)), isError: false };
    const before = structuredClone(result);
    const rows = render(args, result, registered);
    const display = rows.join("\n");
    assert.ok(display.includes(theme.fg("muted", notice)), path);
    const nativeRows = render(
      args,
      { ...result, content: [{ type: "text", text: source }] },
      native,
    );
    for (const line of source.split("\n")) {
      const original = nativeRows.find((row) => stripTerminalSequences(row).trim() === line);
      assert.ok(original !== undefined && rows.includes(original), `${path}: ${line}`);
    }
    if (source === yaml) {
      assert.ok(display.includes(theme.fg("syntaxString", description)), path);
      assert.ok(display.includes(theme.fg("syntaxNull", "NULL")), path);
    }

    assert.deepEqual(result, before);
    const full = { ...(await read.execute("read", { path })), isError: false };
    for (const args of [{ path }, { path, limit: 4 }]) {
      assert.deepEqual(render(args, full, registered), render(args, full, native), path);
    }
  }

  for (const [cap, content] of [
    ["lines", `# Retained heading\n${"row\n".repeat(DEFAULT_MAX_LINES)}`],
    ["bytes", `# Retained heading\n${"x".repeat(DEFAULT_MAX_BYTES)}`],
  ] as const) {
    for (const extension of ["log", "md"]) {
      const args = { path: `${cap}.${extension}` };
      await writeFile(join(cwd, args.path), content);
      const result = { ...(await read.execute("read", args)), isError: false };
      const before = structuredClone(result);
      const block = result.content[0];
      assert.ok(block?.type === "text");
      const continuation = block.text.split("\n").at(-1);
      assert.ok(continuation !== undefined);
      assert.match(continuation, /^\[Showing lines .*to continue\.\]$/u);
      const rows = render(args, result, registered);
      const display = rows.join("\n");
      assert.ok(display.includes(theme.fg("muted", continuation)), cap);
      const warning = render(args, result, native).find((row) =>
        stripTerminalSequences(row).includes("[Truncated:"),
      );
      assert.ok(warning !== undefined && rows.includes(warning), cap);
      if (extension === "md") {
        assert.ok(
          display.includes(theme.fg("mdHeading", theme.bold(theme.underline("Retained heading")))),
          cap,
        );
        assert.doesNotMatch(stripTerminalSequences(display), /# Retained heading/u);
        const beforeWarning = rows
          .slice(0, rows.indexOf(warning))
          .map((row) => stripTerminalSequences(row).trim());
        assert.equal(beforeWarning.at(-1), "");
        assert.notEqual(beforeWarning.at(-2), "");
        const inconsistent = {
          ...result,
          content: [{ type: "text" as const, text: block.text.replace("Retained", "Changed") }],
        };
        assert.deepEqual(
          render(args, inconsistent, registered),
          render(args, inconsistent, native),
          cap,
        );
      }

      assert.deepEqual(result, before);
    }
  }
});

await test("Claude's numbered Read preserves Markdown, range headers, and source continuations", () => {
  initTheme("dark", false);
  let canonical: Resolver | undefined;
  const host = {
    registerToolRenderer(renderer: Resolver) {
      canonical = renderer;
    },
  };
  registerReadRendering(host);
  assert.ok(canonical !== undefined);
  const ui = new TuiMainScreen(new ProcessTerminal());
  const binding = claudeTools.find(({ operation }) => operation === "read");
  assert.ok(binding !== undefined);
  const read = new ToolExecutionComponent(
    "Read",
    "skill",
    { file_path: "example/reference.md", offset: 7, limit: 105 },
    { showImages: false },
    modelToolRenderers(host, binding),
    ui,
    process.cwd(),
  );
  const numbered = document
    .split("\n")
    .map((line, i, lines) => (i === lines.length - 1 ? line : `${String(i + 7)}\t${line}`))
    .join("\n");
  read.updateResult({
    content: [{ type: "text", text: numbered }],
    details: undefined,
    isError: false,
  });
  read.setExpanded(true);
  const plain = stripTerminalSequences(read.render(80).join("\n"));
  assert.match(plain, /reference\.md:7-111/u);
  assert.match(plain, /Skill heading/u);
  assert.match(plain, /second item/u);
  assert.doesNotMatch(plain, /# Skill heading|\*\*second item\*\*|7\s+Skill heading/u);

  const notice = "[9 more lines in file. Use offset=8 to continue.]";
  const yaml = new ToolExecutionComponent(
    "Read",
    "range",
    { file_path: "config.yml", offset: 7, limit: 1 },
    { showImages: false },
    modelToolRenderers(host, binding),
    ui,
    process.cwd(),
  );
  yaml.updateResult({
    content: [{ type: "text", text: `7\tvalue: NULL\n\n${notice}` }],
    details: undefined,
    isError: false,
  });
  yaml.setExpanded(true);
  const rows = yaml.render(100);
  assert.ok(rows.some((row) => stripTerminalSequences(row).trim() === "value: NULL"));
  assert.ok(rows.some((row) => row.includes(theme.fg("muted", notice))));
});
