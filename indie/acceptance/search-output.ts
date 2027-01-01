import assert from "node:assert/strict";
import { mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { artifactDigests, captureSage, digest, sageFixture, theme } from "./markdown-theme.ts";
import {
  PiTerminal,
  readJson,
  root,
  seedSession,
  temporary,
  writeJson,
} from "./pi-terminal-fixture.ts";
import type { TerminalCell } from "./terminal-screen.ts";

const themeSchema = z.object({
  colors: z.record(z.string(), z.string()),
  vars: z.object({ searchPath: z.string() }),
});
const sage = themeSchema.parse(await readJson(theme));
const colors = new Map(Object.entries({ ...sage.colors, searchPath: sage.vars.searchPath }));
const command =
  "bd version; dolt version; zellij --version; stagehand --version; git status --short; ls -ld .aot; " +
  "rg -n 'STUDIO_NATIVE_BD|BD_VERSION|install-beads-fixture' .github/workflows acceptance/beads-http-fixture.ts acceptance/beads-fixture.ts | head -50";
const install =
  '          bun --no-env-file "$STUDIO_SOURCE/acceptance/install-beads-fixture.ts" "$RUNNER_TEMP"';
const manifestLine = '          manifest="$RUNNER_TEMP/fixtures/runtime.json"';
const outputLines = [
  "bd version 1.3.4",
  "dolt version 1.81.10",
  "zellij 0.46.0",
  "stagehand 0.4.0",
  "drwxr-xr-x@ 2 joshlane  staff  64 Nov 30 12:12 .aot",
  `.github/workflows/beads.yml:158:${install}`,
  `.github/workflows/beads.yml:163:${manifestLine}`,
];
const outputText = outputLines.join("\n");

function workflowFixture(): string {
  const lines = [
    "name: Beads acceptance",
    "on: workflow_dispatch",
    "jobs:",
    "  check:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Install fixture",
    "        run: |",
  ];
  lines.push(...Array.from({ length: 163 - lines.length }, () => ""));
  lines[157] = install;
  lines[162] = manifestLine;
  return `${lines.join("\n")}\n`;
}

async function seed(project: string, agent: string, env: NodeJS.ProcessEnv) {
  const source = `
import assert from 'node:assert/strict';
import {createAgentSessionFromServices,createAgentSessionServices,SessionManager,SettingsManager}
  from '@earendil-works/pi-coding-agent';
import {registerSearchRendering} from './model-tools/search-renderer.ts';
const [project,agentDir,command,output,install,manifest] = process.argv.slice(1);
const services=await createAgentSessionServices({
  cwd:project,agentDir,settingsManager:SettingsManager.inMemory(),
  resourceLoaderOptions:{noExtensions:true,noSkills:true,noPromptTemplates:true,noThemes:true,
    noContextFiles:true,extensionFactories:[registerSearchRendering]},
});
const manager=SessionManager.create(project);
const {session}=await createAgentSessionFromServices({services,sessionManager:manager});
try {
  await session.bindExtensions({mode:'rpc'});
  const args={command,timeout:3};
  const content=[{type:'text',text:output}];
  const amended=await session.extensionRunner.emitToolResult({type:'tool_result',toolCallId:'mixed-search',
    toolName:'bash',input:args,content,details:{},isError:false});
  assert.deepEqual(amended?.content??content,content,'Syntax decoration must preserve tool stdout');
  const annotations=amended?.details?.studioSearchSyntax;
  assert.equal(annotations?.length,2,'Both reported workflow lines must receive source-backed context');
  assert.deepEqual(annotations.map(({row,source,language})=>({row,source,language})),
    [{row:5,source:install,language:'bash'},{row:6,source:manifest,language:'bash'}]);
  manager.appendMessage({role:'user',content:'Review the retained discovery output.',timestamp:Date.now()});
  manager.appendMessage({role:'assistant',content:[{type:'toolCall',id:'mixed-search',name:'bash',arguments:args}],
    api:'openai-completions',provider:'fixture',model:'tiny',stopReason:'toolUse',timestamp:Date.now(),
    usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
  manager.appendMessage({role:'toolResult',toolCallId:'mixed-search',toolName:'bash',content,
    details:amended.details,isError:false,durationMs:249,timestamp:Date.now()});
  console.log(JSON.stringify({session:manager.getSessionFile(),annotations}));
} finally { session.dispose(); }
`;

  return z
    .object({ session: z.string(), annotations: z.array(z.unknown()) })
    .parse(
      JSON.parse(
        await seedSession(source, env, [
          project,
          agent,
          command,
          outputText,
          install,
          manifestLine,
        ]),
      ),
    );
}

function audit(terminal: PiTerminal) {
  const observed: { character: string; y: number; x: number; cell: TerminalCell }[] = [];
  for (const y of terminal.screen.display.keys()) {
    for (let x = 0; x < terminal.screen.columns; x++) {
      const cell = terminal.screen.cell(y, x);
      for (const character of cell.data) {
        if (character.trim() !== "") {
          observed.push({ character, y, x, cell });
        }
      }
    }
  }
  const observedText = observed.map(({ character }) => character).join("");
  const expected = outputText.replace(/\s/gu, "");
  const start = observedText.indexOf(expected);
  assert(start >= 0, `Output text was lost or changed\n${terminal.text()}`);
  assert.equal(observedText.indexOf(expected, start + 1), -1, "Output must appear exactly once");
  // String matches use UTF-16 offsets; observed entries correspond to code points.
  const outputStart = Array.from(observedText.slice(0, start)).length;
  const stdout = observed.slice(outputStart, outputStart + Array.from(expected).length);
  const checks: object[] = [];

  function check(
    token: string,
    role: string,
    { bold, occurrences = 1 }: { bold?: boolean; occurrences?: number } = {},
  ) {
    const needle = token.replace(/\s/gu, "");
    const offsets: number[] = [];
    for (
      let offset = expected.indexOf(needle);
      offset !== -1;
      offset = expected.indexOf(needle, offset + needle.length)
    ) {
      offsets.push(offset);
    }
    assert.equal(offsets.length, occurrences, `Occurrence count for ${token}`);
    const target = colors.get(role)?.replace(/^#/u, "").toLowerCase();
    const body = colors.get("text")?.replace(/^#/u, "").toLowerCase();
    assert(target !== undefined && body !== undefined, `Missing color for ${role}`);
    for (const [occurrence, offset] of offsets.entries()) {
      const tokenStart = Array.from(expected.slice(0, offset)).length;
      const cells = stdout.slice(tokenStart, tokenStart + Array.from(needle).length);
      const actual: string[] = cells.map(({ cell }) =>
        cell.fg === "default" ? body : cell.fg.toLowerCase(),
      );
      assert(
        actual.length > 0 && actual.every((color) => color === target),
        `${token}: expected ${role} #${target}, got ${actual.join(", ")}`,
      );
      if (bold !== undefined) {
        assert(
          cells.every(({ cell }) => cell.bold === bold),
          `${token}: expected bold=${String(bold)}`,
        );
      }

      checks.push({
        token,
        occurrence,
        role,
        expected: target,
        actual,
        cells: cells.map(({ y, x }) => [y, x]),
        bold,
        passed: true,
      });
    }
  }

  check("bun", "syntaxFunction", { bold: true });
  check("--no-env-file", "syntaxKeyword");
  check("/acceptance/install-beads-fixture.ts", "syntaxString");
  check("/fixtures/runtime.json", "syntaxString");
  for (const line of outputLines.slice(0, 5)) {
    check(line, "toolOutput");
  }
  check(".github/workflows/beads.yml", "searchPath", { occurrences: 2 });
  for (const row of [158, 163]) {
    check(`:${String(row)}:`, "muted");
  }
  return checks;
}

const { values } = parseArgs({
  options: { output: { type: "string" }, "renderer-only": { type: "boolean" } },
});
const output = resolve(values.output ?? join(root, ".aot/search-output"));
const rendererOnly = values["renderer-only"] === true;
const launcherName = rendererOnly
  ? "scripts/pi --no-extensions --extension <search-renderer adapter>"
  : "scripts/indie lead";
const home = await temporary("studio-search-output-");
try {
  await mkdir(output, { recursive: true });
  const { project, agent, env } = await sageFixture(home);
  const workflow = join(project, ".github/workflows/beads.yml");
  await mkdir(dirname(workflow), { recursive: true });
  await writeFile(workflow, workflowFixture());
  const sourceSha256 = await digest(workflow);
  const retained = await seed(project, agent, env);
  await writeJson(join(output, "syntax-metadata.json"), retained.annotations);
  await unlink(workflow);
  let launcher: string | undefined;
  if (rendererOnly) {
    const adapter = join(home, "search-renderer.ts");
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    await writeFile(
      adapter,
      `export { registerSearchRendering as default } from ${JSON.stringify(join(root, "model-tools/search-renderer.ts"))};\n`,
    );
    launcher = join(home, "pi-renderer");
    await writeFile(
      launcher,
      `#!/bin/sh\nset -eu\nshift 2\nexec ${quote(join(root, "scripts/pi"))} --no-extensions --extension ${quote(adapter)} "$@"\n`,
      { mode: 0o700 },
    );
  }

  const captures: object[] = [];
  for (const columns of [128, 60]) {
    const rows = columns === 128 ? 28 : 44;
    const terminal = new PiTerminal({
      project,
      env,
      output,
      rows,
      columns,
      session: retained.session,
      mode: "regular",
      launcher,
    });
    try {
      await terminal.contains("manifest=");
      await terminal.contains("more lines");
      await terminal.send("\x0f");
      await terminal.contains("bd version 1.3.4");
      await terminal.contains("zellij 0.46.0");
      await terminal.pump(300);
      const name = `sage-search-output-${String(columns)}`;
      await captureSage(terminal, output, name);
      const checks = audit(terminal);
      await writeJson(join(output, `${name}.audit.json`), checks);
      captures.push({ name, columns, rows, checks: checks.length, passed: true });
    } finally {
      await terminal.close();
    }
  }
  await writeJson(join(output, "manifest.json"), {
    nativePi: true,
    launcher: launcherName,
    rendererOnly,
    externalInference: false,
    displayedCommandsExecuted: false,
    resultHook: "ExtensionRunner.emitToolResult",
    sourceRemovedBeforeReplay: true,
    sourceSha256,
    themeSha256: await digest(theme),
    acceptanceSha256: await digest(import.meta.path),
    captures,
    artifacts: await artifactDigests(output),
  });
} finally {
  await rm(home, { recursive: true, force: true });
}
console.log(
  `Native Studio search output via ${launcherName} preserved source-backed shell colors at 128 and 60 columns.`,
);
