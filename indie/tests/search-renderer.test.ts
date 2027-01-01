import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  initTheme,
  keyText,
  keyHint,
  SessionManager,
  SettingsManager,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  parseColor,
  ProcessTerminal,
  stripTerminalSequences,
  TuiMainScreen,
  visibleWidth,
} from "@earendil-works/pi-tui";
import sage from "../resources/sage-midnight.json" with { type: "json" };
import {
  highlightSearchOutput,
  registerSearchRendering,
  searchSourceRows,
  type SearchSyntax,
} from "../model-tools/search-renderer.ts";
import { registerCodemodeRendering } from "../model-tools/codemode-renderer.ts";
import { registerFetchRendering } from "../model-tools/fetch-renderer.ts";
import { codemodeRenderers } from "../node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/renderer.js";
import { analyzeShell, prepareShellSyntax } from "../code-intelligence/shell-syntax.ts";
import {
  loadThemeFromPath,
  setThemeInstance,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

await test("shell JSON detection leaves scalar, mixed, malformed and oversized output alone", () => {
  const args = { command: "bun -p 'value'" };
  for (const output of [
    "957",
    "true",
    "null",
    '"note"',
    "[INFO] ok",
    '{"x":1,}',
    '{"x":1}\nlog',
    '{"x":1}\n{"y":2}',
    `["${"界".repeat(17000)}"]`,
  ]) {
    assert.equal(
      highlightSearchOutput("bash", args, output, () =>
        assert.fail("Unexpected syntax highlighting"),
      ),
      output,
    );
  }
});

await test("Bun eval and print require a literal program in an option position", async () => {
  await prepareShellSyntax();
  const source = "const value: number = 42; value";
  for (const invocation of [
    "bun -e ",
    "bun -p ",
    "bun --eval ",
    "bun --print=",
    "/bin/bun --no-env-file --eval=",
    "bun -e",
  ]) {
    const command = `printf '🔥' | ${invocation}'${source}' -- tail`;
    const script = analyzeShell(command)?.styles.find((style) => style.role === "bunScript");
    assert.deepEqual(
      script,
      { raw: source, start: command.indexOf(source), role: "bunScript" },
      command,
    );
  }
  for (const command of [
    `echo "bun -e '${source}'"`,
    `bun run app -e '${source}'`,
    `bun file.ts --print '${source}'`,
    `bun -- -p '${source}'`,
    `bun --preload -e '${source}'`,
    'bun -e "log($USER)"',
    'bun -e "$(cat source)"',
    "bun -e 'log('arg')'",
    "bun -e 'unfinished",
    "bun -e '$ok'\\" + "\nmore",
    "bun -e 'x'\"$tail\"",
  ]) {
    assert.ok(
      analyzeShell(command)?.styles.some((style) => style.role === "bunScript") !== true,
      command,
    );
  }
});

await test("registered Bash renderer styles compound command positions without changing native layout or output detection", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "studio-shell-render-"));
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
      extensionFactories: [
        registerSearchRendering,
        registerCodemodeRendering,
        registerFetchRendering,
      ],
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
    assert.ok(native?.renderCall !== undefined);
    const renderer = runner.resolveToolRenderers("bash", () => native);
    assert.ok(renderer?.renderCall !== undefined);
    const theme = runner.getUIContext().theme;
    await t.test("a renderer that ignores Studio's output hook still shows the exit code", () => {
      const fallback = runner.resolveToolRenderers("bash", () => ({
        ...native,
        renderResult(result, options, activeTheme, context) {
          const nativeContext = { ...context };
          delete nativeContext.renderShellOutput;
          const render = native.renderResult;
          assert.ok(render);
          return render(result, options, activeTheme, nativeContext);
        },
      }));
      const terminal = new TuiMainScreen(new ProcessTerminal());
      const call = new ToolExecutionComponent(
        "bash",
        "fallback",
        { command: "exit 2" },
        {},
        fallback,
        terminal,
        directory,
      );
      call.updateResult({
        content: [{ type: "text", text: "failure detail\n\nCommand exited with code 2" }],
        isError: true,
      });
      const output = stripTerminalSequences(call.render(80).join("\n"));
      assert.match(output, /failure detail/u);
      assert.match(output, /Command exited with code 2/u);
    });
    await t.test(
      "shell output detects whole JSON documents independently of the command and preserves native styles",
      () => {
        const terminal = new TuiMainScreen(new ProcessTerminal());
        terminal.requestRender = () => {};
        const json = String.raw`{"rows":9007199254740993,"rows":1.00,"name":"a\\b","ok":true}`;
        const key = theme.fg("syntaxMember", '"rows"');
        for (const command of [
          "cat input | bun -e 'console.log(await Bun.stdin.text())'",
          "report --summary",
        ]) {
          const row = new ToolExecutionComponent(
            "bash",
            "json",
            { command },
            {},
            renderer,
            terminal,
            directory,
          );
          const render = () => row.render(160).join("\n");
          for (const text of [json, `[\n  ${json}\n]`]) {
            const result = { content: [{ type: "text", text }], isError: false };
            row.updateResult(result);
            for (const expanded of [false, true]) {
              row.setExpanded(expanded);
              const ansi = render();
              assert.ok(ansi.includes(key));
              assert.ok(ansi.includes(theme.fg("syntaxNumber", "9007199254740993")));
              assert.ok(stripTerminalSequences(ansi).includes(json));
            }
            assert.equal(result.content[0]?.text, text);
          }
          const result = { content: [{ type: "text", text: json }], isError: false };
          row.updateResult(result, true);
          assert.ok(!render().includes(key));
          for (const change of [
            { isError: true },
            { details: { truncation: { truncated: true } } },
            { details: { fullOutputPath: "output.log" } },
            { details: { shellStyles: [[0, json.length, 0, 2, -1]] } },
          ]) {
            row.updateResult({ ...result, ...change });
            assert.ok(!render().includes(key));
            assert.ok(stripTerminalSequences(render()).includes(json));
          }
        }
      },
    );
    await t.test(
      "Bun previews format only the script and retain the original on expand and replay",
      async () => {
        const source =
          "const r=await Bun.stdin.json();const x=r.result??r.data??r;console.log(JSON.stringify({keys:Object.keys(x),title:x.properties?.title??x.title,sheets:x.sheets?.map(s=>({title:s.title,id:s.sheetId}))}));";
        const command = `set -o pipefail\nprintf '界' | bun -e '${source}' | head -2`;
        const args = Object.freeze({ command, timeout: 25 });
        const terminal = new TuiMainScreen(new ProcessTerminal());
        const updated = Promise.withResolvers<boolean>();
        terminal.requestRender = () => {};
        const row = new ToolExecutionComponent(
          "bash",
          "bun",
          args,
          {},
          renderer,
          terminal,
          directory,
        );
        const plain = () =>
          row
            .render(500)
            .map((line) => stripTerminalSequences(line).trim())
            .join("\n");
        assert.ok(plain().includes(command));
        terminal.requestRender = () => {
          updated.resolve(true);
        };
        row.updateResult({
          content: [{ type: "text", text: "unchanged" }],
          isError: false,
          durationMs: 2300,
        });
        await updated.promise;
        const preview = plain();
        assert.match(
          preview,
          /bun -e '\s+const r = await Bun.stdin.json\(\);\s+const x = r.result \?\? r.data/u,
        );
        assert.match(preview, /' \| head -2 \(timeout 25s\).*tokens.*2.3s\s+unchanged/u);
        for (const width of [100, 42, 100]) {
          assert.ok(row.render(width).every((line) => visibleWidth(line) <= width));
        }
        row.setExpanded(true);
        assert.ok(plain().includes(command));
        const ansi = row.render(500).join("\n");
        assert.ok(ansi.includes(theme.fg("syntaxKeyword", "const")));
        assert.ok(ansi.includes(theme.fg("syntaxFunction", theme.bold("head"))));
        row.setExpanded(false);
        assert.equal(plain(), preview);
        assert.equal(args.command, command);
      },
    );
    await t.test(
      "Code Mode highlights retained shell arguments alongside fetches and keeps truncated previews",
      async () => {
        const terminal = new TuiMainScreen(new ProcessTerminal());
        terminal.requestRender = () => {};
        const mode = runner.resolveToolRenderers("codemode", () => codemodeRenderers);
        const command = "bun -p 'const n=3; n+1'";
        const code = `await tools.shell_command({command: "${command}", workdir:"src"});`;
        const row = new ToolExecutionComponent(
          "codemode",
          "nested",
          { code },
          {},
          mode,
          terminal,
          directory,
        );
        const updated = Promise.withResolvers<boolean>();
        terminal.requestRender = () => {
          updated.resolve(true);
        };
        const url = "https://example.org/file.json";
        const clipped = `{"command":"bun -e 'const ...`;
        const calls = [
          {
            name: "shell_command",
            args: JSON.stringify({ command, workdir: "src" }),
            status: "ok",
          },
          { name: "fetch_content", args: JSON.stringify({ url }), status: "ok" },
          { name: "bash", args: clipped, status: "ok" },
        ];
        row.updateResult({
          content: [{ type: "text", text: "4" }],
          details: { calls },
          isError: false,
        });
        await updated.promise;
        const ansi = row.render(120).join("\n");
        const plain = stripTerminalSequences(ansi);
        assert.ok(plain.includes(`shell_command ${command} {"workdir":"src"}`));
        assert.ok(plain.includes(`fetch_content ${url}`));
        assert.ok(plain.includes(clipped));
        assert.equal(plain.split(command).length - 1, 2);
        assert.equal(ansi.split(theme.fg("syntaxKeyword", "const")).length - 1, 2);
      },
    );
    const cases: {
      command: string;
      commands: string[];
      flags: string[];
      plainCommands?: string[];
    }[] = [
      {
        command: "gh pr checks 15 --repo lanej/studio --watch --fail-fast --interval 10",
        commands: ["gh"],
        flags: ["--repo", "--watch", "--fail-fast", "--interval"],
      },
      {
        command:
          'expected=729c3fa; gh pr checks 15 --repo lanej/studio --watch --fail-fast --interval 15 > /tmp/checks.log 2>&1 && test "$expected" = "$(gh pr view 15 --json headRefOid --jq .headRefOid)"; tail -15 /tmp/checks.log',
        commands: ["gh", "test", "tail"],
        flags: ["--repo", "--watch", "--fail-fast", "--interval", "--json", "--jq", "-15"],
      },
      {
        command:
          "gh run list --limit 15 --json databaseId --jq '.[].databaseId' | tail -15 || gh run view --log",
        commands: ["gh", "tail"],
        flags: ["--limit", "--json", "--jq", "-15", "--log"],
      },
      {
        command:
          "VALUE='--assignment' > --redirect gh --repo=lanej/studio; echo 'gh --quoted' \"tail --double\"; cat < gh",
        commands: ["gh", "echo", "cat"],
        flags: ["--repo"],
      },
      {
        command: "echo -- --literal; gh --help",
        commands: ["echo", "gh"],
        flags: ["--help"],
      },
      {
        command: "result=$(gh run list --limit 15); printf '%s' \"$result\"",
        commands: ["gh", "printf"],
        flags: ["--limit"],
      },
      {
        command: "echo 'gh --quoted' > --redirect",
        commands: ["echo"],
        flags: [],
        plainCommands: ["gh"],
      },
      {
        command: "> /tmp/not-command 2>&1 gh --help",
        commands: ["gh"],
        flags: ["--help"],
      },
      {
        command: "printf 'café 界';\n\tgh --help",
        commands: ["printf", "gh"],
        flags: ["--help"],
      },
      {
        command: 'echo "$(printf \'%s\' "$(gh pr view --json number)")"; tail -15',
        commands: ["echo", "printf", "gh", "tail"],
        flags: ["--json", "-15"],
      },
      {
        command: "if true; then gh --help; else echo done; fi # tail --comment",
        commands: ["gh", "echo"],
        flags: ["--help"],
        plainCommands: ["if", "fi", "tail"],
      },
      {
        command: "cat <<'EOF'\ngh --heredoc\nEOF",
        commands: ["cat"],
        flags: [],
        plainCommands: ["gh"],
      },
      {
        command: "echo `gh --help`",
        commands: ["echo", "gh"],
        flags: ["--help"],
      },
      {
        command: "echo $((subtotal + 2)); gh --help",
        commands: ["echo", "gh"],
        flags: ["--help"],
        plainCommands: ["subtotal"],
      },
      {
        command:
          "bun --eval '\nconst a = 1;\nconsole.log(a)\n' | bun -p \"const x = 3; x\"; echo done",
        commands: ["bun", "echo"],
        flags: ["--eval", "-p"],
      },
    ];
    for (const { command, commands, flags, plainCommands = [] } of cases) {
      const args = { command, timeout: 30 };
      const state: { startedAt?: number } = {};
      const context = {
        keyText,
        keyHint,
        args,
        toolCallId: "fixture",
        invalidate() {},
        lastComponent: undefined,
        state,
        cwd: directory,
        executionStarted: true,
        argsComplete: true,
        isPartial: false,
        expanded: true,
        showImages: false,
        isError: false,
        durationMs: undefined,
        outputPad: 0,
      };
      const original: Component = native.renderCall(args, theme, context);
      const originalRows = original.render(4000).map(stripTerminalSequences);
      const startedAt = state.startedAt;
      assert.equal(typeof startedAt, "number");
      const component: Component = renderer.renderCall(args, theme, {
        ...context,
        lastComponent: original,
      });
      assert.equal(state.startedAt, startedAt);
      const rendered = component.render(4000).join("\n");
      assert.deepEqual(component.render(4000).map(stripTerminalSequences), originalRows);
      for (const executable of plainCommands) {
        assert.ok(
          !rendered.includes(theme.fg("syntaxFunction", theme.bold(executable))),
          `${executable} must retain generic styling: ${command}`,
        );
      }
      for (const executable of commands) {
        assert.ok(
          rendered.includes(theme.fg("syntaxFunction", theme.bold(executable))),
          `${executable}: ${command}`,
        );
      }
      for (const flag of flags) {
        assert.ok(rendered.includes(theme.fg("syntaxKeyword", flag)), `${flag}: ${command}`);
      }
      for (const flag of [
        "--assignment",
        "--redirect",
        "--quoted",
        "--double",
        "--literal",
        "--comment",
        "--heredoc",
      ]) {
        assert.ok(!rendered.includes(theme.fg("syntaxKeyword", flag)), `${flag}: ${command}`);
      }
      for (const width of [60, 128]) {
        assert.ok(component.render(width).every((line) => visibleWidth(line) <= width));
      }
    }
    const source = "const value = 1;";
    for (const command of ["rg pattern file.ts | cat", "sed -n '1p' file.ts; echo done"]) {
      let calls = 0;
      assert.equal(
        highlightSearchOutput("bash", { command }, source, () => {
          calls++;
          return ["decorated"];
        }),
        source,
      );
      assert.equal(calls, 0, "Header classification must not broaden output language detection");
    }
  } finally {
    session.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

await test("rg discovery highlights the source on match and context rows", async () => {
  await prepareShellSyntax();
  const path = "'/studio releases/lead-plan.ts'";
  const output = [
    "14:export const TaskDelivery = {};",
    '15-  return "Opens a PR";',
    '16-// see parser.py:7: return "fallback";',
    "--",
    "45:const taskDeliverySchema = {};",
    "rg: unrelated diagnostic",
  ].join("\n");
  const marked = [
    "14:[typescript]export const TaskDelivery = {};",
    '15-[typescript]  return "Opens a PR";',
    '16-[typescript]// see parser.py:7: return "fallback";',
    "--",
    "45:[typescript]const taskDeliverySchema = {};",
    "rg: unrelated diagnostic",
  ].join("\n");
  const color = (code: string, language: string) => [`[${language}]${code}`];
  for (const command of [
    `rg -n -A35 'pullRequestMergeSchema|taskDeliverySchema' ${path} | head -70`,
    `rg -n -A8 'enum TaskDelivery|const TaskDelivery|TaskDelivery.*from' ${path}`,
    `rg -n -B 3 needle ${path} | tail -n 5`,
    `rg --line-number --context=3 needle ${path}`,
    "cd 'operator && reviewer' && rg -n -A8 'one|two' 'lead plan.ts' | head -70",
    "rg -n 'needle;alternative' first.ts && rg -n 'one && two' second.ts",
  ]) {
    assert.equal(highlightSearchOutput("bash", { command }, output, color), marked, command);
  }

  const search = `rg -n -A8 'needle|alternative' ${path}`;
  for (const command of [
    `${search} | head -c 70`,
    `${search} | head -70 other.ts`,
    `${search} | head -70 | wc -l`,
    `${search}; printf '1:synthetic'`,
    `rg -n --replace '1:synthetic' needle ${path}`,
    `rg -n -A8 needle a.ts other.py`,
  ]) {
    assert.equal(highlightSearchOutput("bash", { command }, output, color), output, command);
  }
});

await test("combined shell searches keep a language only when each output row can be attributed", async () => {
  await prepareShellSyntax();
  const numbered = "14:const value = 1;\n18-return value";
  const prefixed = "first.ts:14:const value = 1;\nsecond.py-18-return value";
  const color = (code: string, language: string) => [`[${language}]${code}`];
  const render = (command: string, text: string) =>
    highlightSearchOutput("bash", { command }, text, color);

  assert.equal(
    render(
      "rg --with-filename -n value first.ts; rg --with-filename -n -A2 value second.py",
      prefixed,
    ),
    "first.ts:14:[typescript]const value = 1;\nsecond.py-18-[python]return value",
  );
  assert.equal(render("rg -n value first.ts && rg -n value second.py", numbered), numbered);
  assert.equal(
    render("echo 'first.ts:14:const value = 1;'; rg -n --with-filename value second.py", prefixed),
    prefixed,
  );
});

await test("mixed shell output highlights complete search records within the rg targets", async () => {
  await prepareShellSyntax();
  const command =
    "bd version; dolt version; zellij --version; stagehand --version; git status --short; ls -ld .aot; rg -n 'STUDIO_NATIVE_BD|BD_VERSION|beads-service' .github/workflows acceptance/beads-http-fixture.ts acceptance/beads-fixture.ts | head -50";
  const source = [
    '            python3 "$RUNNER_TEMP/dotfiles/tools/beads/beads-service.py" install --no-start',
    '            manifest="$HOME/.local/share/beads-service/runtime.json"',
  ] as const;
  const rows = [
    "zellij 0.46.0",
    "stagehand 0.4.0",
    "drwxr-xr-x@ 2 joshlane staff 64 Nov 30 12:12 .aot",
    `.github/workflows/beads.yml:158:${source[0]}`,
    `.github/workflows/beads.yml:163:${source[1]}`,
  ];
  const output = rows.join("\n");
  const color = (code: string, language: string) => [`[${language}]${code}`];
  assert.equal(
    highlightSearchOutput("bash", { command }, output, color),
    [
      ...rows.slice(0, 3),
      `.github/workflows/beads.yml:158:[yaml]${source[0]}`,
      `.github/workflows/beads.yml:163:[yaml]${source[1]}`,
    ].join("\n"),
  );
  assert.deepEqual(searchSourceRows("bash", { command }, output), [
    { row: 3, path: ".github/workflows/beads.yml", line: 158, source: source[0] },
    { row: 4, path: ".github/workflows/beads.yml", line: 163, source: source[1] },
  ]);

  const mixed =
    "status ready\nsrc/app.ts:4:const value = 1;\nother.ts:8:const value = 2;\n4:const value = 3;";
  for (const command of [
    "git status --short; rg -n value src",
    "rg -n value src | head -10; git status --short",
  ]) {
    assert.equal(
      highlightSearchOutput("bash", { command }, mixed, color),
      mixed.replace("src/app.ts:4:const", "src/app.ts:4:[typescript]const"),
    );
  }
  const explicit = "echo ready; rg -n -H -A2 value app.ts";
  assert.equal(
    highlightSearchOutput(
      "bash",
      { command: explicit },
      "ready\napp.ts:4:const value = 1;\napp.ts-5-return value",
      color,
    ),
    "ready\napp.ts:4:[typescript]const value = 1;\napp.ts-5-[typescript]return value",
  );
  for (const command of [
    "git status --short; rg -n value app.ts",
    "git status --short; rg --json value src",
    "rg -n value src; rg -n --replace synthetic value src",
    "git status --short; rg -n value src | head -c 10",
    "git status --short; rg -n value src | wc -l",
  ]) {
    assert.equal(highlightSearchOutput("bash", { command }, mixed, color), mixed, command);
    assert.deepEqual(searchSourceRows("bash", { command }, mixed), [], command);
  }
});

await test("source row observations and language overrides preserve exact output and Sage syntax colors", async () => {
  await prepareShellSyntax();
  const command = "zellij --version; rg -n needle .github/workflows";
  const source = '            manifest="$HOME/.local/share/beads-service/runtime.json"';
  const output = `zellij 0.46.0\n.github/workflows/beads.yml:163:${source}`;
  const syntax = new Map<number, SearchSyntax>([[1, { source, language: "bash" }]]);
  const theme = loadThemeFromPath(
    fileURLToPath(new URL("../resources/sage-midnight.json", import.meta.url)),
    "truecolor",
  );
  setThemeInstance(theme);
  try {
    const highlighted = highlightSearchOutput(
      "bash",
      { command },
      output,
      undefined,
      syntax,
      theme,
    );
    assert.equal(stripTerminalSequences(highlighted), output);
    assert.ok(
      highlighted.includes(theme.fg("syntaxString", '/.local/share/beads-service/runtime.json"')),
    );
    assert.ok(
      highlighted.startsWith(
        "zellij 0.46.0\n" +
          theme.style(".github/workflows/beads.yml", { fg: parseColor(sage.vars.searchPath) }) +
          theme.fg("muted", ":163:"),
      ),
    );
    const fallback = highlightSearchOutput(
      "bash",
      { command },
      output,
      undefined,
      undefined,
      theme,
    );
    assert.ok(
      !fallback.includes(theme.fg("syntaxString", '/.local/share/beads-service/runtime.json"')),
    );
    for (const mismatched of [
      new Map([[1, { source: `${source} changed`, language: "bash" }]]),
      new Map([[0, { source, language: "bash" }]]),
    ]) {
      assert.equal(
        highlightSearchOutput("bash", { command }, output, undefined, mismatched, theme),
        fallback,
      );
    }
    const unknown = "events.log:8:plain output";
    const unknownStyled = highlightSearchOutput("grep", {}, unknown, undefined, undefined, theme);
    assert.equal(stripTerminalSequences(unknownStyled), unknown);
    assert.ok(
      unknownStyled.startsWith(theme.style("events.log", { fg: parseColor(sage.vars.searchPath) })),
    );
    const numbered = highlightSearchOutput(
      "bash",
      { command: "rg -n needle app.ts" },
      "14:const needle = 1;",
      undefined,
      undefined,
      theme,
    );
    assert.ok(numbered.startsWith(theme.fg("muted", "14:")));
  } finally {
    initTheme("dark", false);
  }

  const numbered = { command: "rg -n -A2 needle 'workflow file.yml'" };
  assert.deepEqual(searchSourceRows("bash", numbered, `163:${source}\n164-  echo done`), [
    { row: 0, path: "workflow file.yml", line: 163, source },
    { row: 1, path: "workflow file.yml", line: 164, source: "  echo done" },
  ]);
  assert.deepEqual(
    searchSourceRows("bash", { command: "rg -H needle app.ts" }, "app.ts:const value = 1;"),
    [],
  );
  const footer =
    "\n\n[Showing 1 line. Full output: /tmp/output.txt]\nsynthetic.ts:2:const value = 1;";
  assert.deepEqual(searchSourceRows("grep", {}, `app.ts:1:const value = 1;${footer}`), [
    { row: 0, path: "app.ts", line: 1, source: "const value = 1;" },
  ]);
  assert.deepEqual(searchSourceRows("grep", {}, "\x1b[31mapp.ts:1:const value = 1;"), []);
});

await test("ripgrep filenames identify numbered and bare source across search filters", async () => {
  await prepareShellSyntax();
  const render = (command: string, output: string) =>
    highlightSearchOutput("bash", { command }, output, (code, language) => [
      `[${language}]${code}`,
    ]);
  const files = "001-lead-plan.ts delivery-rules.py";
  for (const flags of ["-u", "-uu", "-uuu", "--color never", "--color=auto --no-ignore-vcs"]) {
    assert.equal(
      render(`rg -n ${flags} needle src`, "src/app.ts:4:const needle = 1;"),
      "src/app.ts:4:[typescript]const needle = 1;",
    );
  }
  assert.equal(
    render("rg -n -H needle 001-lead-plan.ts", "001-lead-plan.ts:4:const needle = 1;"),
    "001-lead-plan.ts:4:[typescript]const needle = 1;",
  );
  assert.equal(
    render("rg -H needle 001-lead-plan.ts", "001-lead-plan.ts:const needle = 1;"),
    "001-lead-plan.ts:[typescript]const needle = 1;",
  );
  const rows = "001-lead-plan.ts:const needle = 1;\ndelivery-rules.py-    return 2";
  for (const command of [
    `rg -A1 needle ${files}`,
    "rg -H needle 001-lead-plan.ts && rg -H -A1 needle delivery-rules.py",
  ]) {
    assert.equal(
      render(command, rows),
      "001-lead-plan.ts:[typescript]const needle = 1;\ndelivery-rules.py-[python]    return 2",
    );
  }
  // This could be a context line from a.ts or a matching line from a.ts-tools.py.
  const ambiguous = "a.ts-tools.py:needle";
  assert.equal(render("rg -A1 needle a.ts a.ts-tools.py", ambiguous), ambiguous);
  assert.equal(render("rg needle a.ts a.ts-tools.py", ambiguous), "a.ts-tools.py:[python]needle");
  assert.equal(render("rg -u --replace value needle app.ts", "app.ts:4:value"), "app.ts:4:value");
});

await test("home-relative rg targets retain JavaScript source roles and mixed-output scope", async () => {
  await prepareShellSyntax();
  const target = ".local/lib/studio/node_modules/@earendil-works/pi-coding-agent/dist/modes/rpc";
  const directory = `${homedir()}/${target}`;
  const search = `rg -n -m 10 'get_commands|source: "skill"' ~/${target} --glob '*.js'`;
  const source = '    return success(id, "get_commands", { commands });';
  const output = `${directory}/rpc-mode.js:577:${source}`;
  const styled = `${directory}/rpc-mode.js:577:[javascript]${source}`;
  const color = (code: string, language: string) => [`[${language}]${code}`];
  assert.equal(highlightSearchOutput("bash", { command: search }, output, color), styled);

  const other = `${directory}-other/file.js:1:${source}`;
  const mixed = (path: string) => `printf 'status'; rg -n needle ${path}`;
  assert.equal(
    highlightSearchOutput("bash", { command: mixed(`~/${target}`) }, `${other}\n${output}`, color),
    `${other}\n${styled}`,
  );
  for (const path of [`'~/${target}'`, `\\~/${target}`, `~other/${target}`, `~/${target}/*.js`]) {
    assert.equal(highlightSearchOutput("bash", { command: mixed(path) }, output, color), output);
  }
  assert.equal(
    highlightSearchOutput("bash", { command: `${search} --json` }, output, color),
    output,
  );
});

await test("grep decorates only complete numbered content records", () => {
  const row = "src/notes.ts:42:return";
  const color = (code: string, language: string) => [`[${language}]${code}`];
  assert.equal(
    highlightSearchOutput("grep", { outputMode: "content" }, row, color),
    "src/notes.ts:42:[typescript]return",
  );
  assert.equal(
    highlightSearchOutput(
      "grep",
      { outputMode: "content" },
      row,
      color,
      undefined,
      undefined,
      true,
    ),
    "notes.ts:42:[typescript]return",
  );
  for (const args of [
    { outputMode: "files_with_matches" },
    { outputMode: "count" },
    { lineNumbers: false },
    { onlyMatching: true },
  ]) {
    for (const compact of [false, true]) {
      assert.equal(
        highlightSearchOutput("grep", args, row, color, undefined, undefined, compact),
        row,
      );
    }
    assert.deepEqual(searchSourceRows("grep", args, row), []);
  }
});
