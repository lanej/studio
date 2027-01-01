import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  initTheme,
  keyHint,
  keyText,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { prepareShellSyntax } from "../code-intelligence/shell-syntax.ts";
import { captureSearchSyntax, searchSyntax } from "../model-tools/search-syntax.ts";
import {
  highlightSearchOutput,
  registerSearchRendering,
  searchSourceRows,
} from "../model-tools/search-renderer.ts";

const workflow = ".github/workflows/beads.yml";
const command =
  "bd version; dolt version; zellij --version; stagehand --version; git status --short; ls -ld .aot; rg -n 'STUDIO_NATIVE_BD|BD_VERSION|beads-service' .github/workflows acceptance/beads-http-fixture.ts acceptance/beads-fixture.ts | head -50";
const script = [
  '          python3 "$RUNNER_TEMP/dotfiles/tools/beads/beads-service.py" install --no-start',
  '          manifest="$HOME/.local/share/beads-service/runtime.json"',
];
const source = [
  "jobs:",
  "  check:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: |",
  ...script,
].join("\n");
const output = [
  "zellij 0.46.0",
  "stagehand 0.4.0",
  "drwxr-xr-x@ 2 joshlane staff 64 Nov 30 12:12 .aot",
  ...script.map((line, index) => `${workflow}:${String(index + 6)}:${line}`),
].join("\n");

async function writeWorkflow(directory: string, content = source) {
  const path = join(directory, workflow);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

await test("workflow search syntax requires the displayed line to match its source context", async () => {
  await prepareShellSyntax();
  const directory = await mkdtemp(join(tmpdir(), "studio-search-syntax-"));
  const rows = searchSourceRows("bash", { command }, output);
  assert.deepEqual(
    searchSourceRows(
      "bash",
      { command: "rg -n script first.yml; rg -n script second.yml" },
      "6:script",
    ),
    [],
    "Same-language searches must not attribute an ambiguous numbered row to the first file",
  );
  try {
    await writeWorkflow(directory);
    const syntax = await captureSearchSyntax(directory, command, rows);
    assert.deepEqual(
      syntax,
      script.map((line, index) => ({ row: index + 3, source: line, language: "bash" })),
    );
    // Similar text elsewhere in the file cannot supply context for a stale row.
    await writeWorkflow(directory, source.replace("install --no-start", "install --start"));
    assert.deepEqual(await captureSearchSyntax(directory, command, rows), [syntax[1]]);
    await writeWorkflow(directory);
    assert.deepEqual(await captureSearchSyntax(directory, `cd elsewhere; ${command}`, rows), []);
    const absoluteRows = rows.map((row) => ({ ...row, path: join(directory, row.path) }));
    assert.deepEqual(
      await captureSearchSyntax(directory, `cd elsewhere; ${command}`, absoluteRows),
      syntax,
    );
    await rm(join(directory, workflow));
    assert.deepEqual(await captureSearchSyntax(directory, command, rows), []);
    const colored = highlightSearchOutput(
      "bash",
      { command },
      output,
      (text, language) => [`[${language}]${text}`],
      new Map(syntax.map((entry) => [entry.row, entry])),
    );
    assert.ok(colored.includes(`${workflow}:6:[bash]${script[0] ?? ""}`));
    assert.ok(colored.includes(`${workflow}:7:[bash]${script[1] ?? ""}`));
    assert.ok(colored.startsWith("zellij 0.46.0\nstagehand 0.4.0\n"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

await test("tool result hooks retain verified search languages for Bash and Codex workdirs", async () => {
  const directory = await mkdtemp(join(tmpdir(), "studio-search-hook-"));
  const project = join(directory, "project");
  await writeWorkflow(project, `${source}  `);
  const services = await createAgentSessionServices({
    cwd: directory,
    agentDir: directory,
    settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [registerSearchRendering],
    },
  });
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.inMemory(directory),
  });
  try {
    await session.bindExtensions({ mode: "rpc" });
    initTheme("dark", false);
    const runner = session.extensionRunner;
    const native = session.getToolDefinition("bash");
    const renderer = runner.resolveToolRenderers("bash", () => native);
    assert.ok(renderer?.renderResult);
    const theme = runner.getUIContext().theme;
    for (const toolName of ["bash", "Bash", "shell_command"]) {
      const absolute = toolName !== "shell_command";
      const text = `${absolute ? output.replaceAll(`${workflow}:`, `${join(project, workflow)}:`) : output}  `;
      const input = absolute
        ? { command: command.replace(".github/workflows", join(project, ".github/workflows")) }
        : { command, workdir: project };
      const result = await runner.emitToolResult({
        type: "tool_result",
        toolName,
        toolCallId: `search-${toolName}`,
        input,
        content: [{ type: "text", text }],
        isError: false,
        details: { existingDetail: true },
      });
      assert.deepEqual(
        result?.content,
        [{ type: "text", text }],
        "Syntax decoration must not alter model-visible output",
      );
      const details = result.details;
      assert.ok(details !== null && typeof details === "object" && "studioSearchSyntax" in details);
      assert.equal("existingDetail" in details && details.existingDetail, true);
      assert.deepEqual(
        searchSyntax.parse(details.studioSearchSyntax),
        script.map((line, index) => ({
          row: index + 3,
          source: index === 1 ? `${line}  ` : line,
          language: "bash",
        })),
      );
      const rendered = renderer.renderResult(
        { content: [{ type: "text", text }], details },
        { expanded: true, isPartial: false },
        theme,
        {
          keyText,
          keyHint,
          args: input,
          toolCallId: `search-${toolName}`,
          cwd: directory,
          state: {},
          invalidate() {},
          lastComponent: undefined,
          showImages: false,
          isError: false,
          executionStarted: true,
          argsComplete: true,
          isPartial: false,
          expanded: true,
          durationMs: undefined,
          outputPad: 0,
        },
      );
      assert.ok(
        rendered
          .render(4000)
          .join("\n")
          .includes(theme.fg("syntaxString", '/.local/share/beads-service/runtime.json"')),
        "Final-row syntax must survive the native renderer's trailing whitespace normalization",
      );
    }
  } finally {
    session.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
