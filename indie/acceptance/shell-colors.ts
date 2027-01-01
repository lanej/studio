import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { run } from "../process.ts";
import sage from "../resources/sage-midnight.json" with { type: "json" };
import palette from "../resources/sage-terminal-ui.json" with { type: "json" };
import { captureSage, sageFixture } from "./markdown-theme.ts";
import { startProvider, textDelta, toolDelta } from "./local_provider.ts";
import {
  messageText,
  outputArgument,
  PiTerminal,
  root,
  seedSession,
  temporary,
  writeJson,
} from "./pi-terminal-fixture.ts";

const status = " M docs/guide.md\nA  execution/worker-terminal.ts\n?? notes.md";
const passed = "Passed   4 checks";
const failed = "Failed   1 check";
const piped = "piped: docs/guide.md";
const structured = '{"terminal":false}';

const calls = [
  { input: { command: "git status --short" }, output: `${status}\n` },
  {
    input: { command: "./check-build" },
    output: `${passed}\n${failed}\n\n\nCommand exited with code 7`,
  },
  { input: { command: "git status --short | sed -n 's/^ M /piped: /p'" }, output: `${piped}\n` },
  { input: { command: "./check-build --json", output_mode: "pipe" }, output: `${structured}\n` },
];

function checkStyles(terminal: PiTerminal): void {
  const { screen } = terminal;
  const reportRow = screen.display.findIndex((line) => line.trim() === passed);
  const statusRow = screen.display.findIndex((line) => line.trim() === "M docs/guide.md");
  assert.match(
    screen.display[statusRow - 1]?.trim() ?? "",
    /^\$ git status --short {2,}≈\d+ tokens(?: · [\d.]+s)?$/u,
  );
  assert.match(
    screen.display[reportRow - 1]?.trim() ?? "",
    /^\$ \.\/check-build {2,}exit 7 · (?:[\d.]+s · )?≈\d+ tokens$/u,
  );
  assert.equal(screen.display[reportRow + 1]?.trim(), failed);
  assert(!terminal.text().includes("Command exited with code"), terminal.text());
  for (const [anchor, marker, slot] of [
    ["M docs/guide.md", "M", 1],
    ["A  execution/worker-terminal.ts", "A", 2],
    ["?? notes.md", "??", 1],
    [passed, "Passed", 2],
    [failed, "Failed", 1],
  ] as const) {
    const y = screen.display.findIndex((line) => line.includes(anchor));
    assert(y >= 0, terminal.text());
    const first = screen.findText(y, anchor)[0]?.[0];
    assert(first !== undefined, terminal.text());
    for (let i = 0; i < marker.length; i++) {
      const cell = screen.cell(y, first + i);
      const ink = cell.fgAnsi === undefined ? `#${cell.fg}` : palette.ansi[cell.fgAnsi];
      assert.equal(ink?.toLowerCase(), palette.ansi[slot]?.toLowerCase(), anchor);
    }
    const rest = anchor.slice(marker.length).trimStart();
    const start = first + anchor.indexOf(rest);
    for (let n = 0; n < rest.length; n++) {
      const cell = screen.cell(y, start + n);
      assert(
        cell.fg === "default" || `#${cell.fg}` === sage.colors.toolOutput.toLowerCase(),
        `${rest} uses ${cell.fg}`,
      );
    }
  }
}

const output = resolve(outputArgument() ?? join(root, ".aot/shell-colors"));
const home = await temporary("st-shell-");
const provider = startProvider((request) => {
  const results = request.messages.filter((message) => message.role === "tool");
  for (const [index, result] of results.entries()) {
    const expected = calls[index];
    assert(expected !== undefined, "Unexpected extra shell result");
    assert.equal(
      messageText(result),
      expected.output,
      "Provider must receive the canonical shell result",
    );
  }
  const next = calls[results.length];

  return next === undefined
    ? textDelta("Shell checks complete.")
    : toolDelta(`shell-${String(results.length)}`, "bash", next.input);
});
try {
  await mkdir(output, { recursive: true });
  const { project, agent, env: fixtureEnv } = await sageFixture(home);
  const env = {
    ...Object.fromEntries(
      Object.entries(fixtureEnv).filter(
        ([name]) => !name.startsWith("GIT_") && name !== "STUDIO_SHELL_OUTPUT",
      ),
    ),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  await writeJson(join(agent, "models.json"), {
    providers: {
      fixture: {
        baseUrl: `http://127.0.0.1:${String(provider.port)}/v1`,
        api: "openai-completions",
        apiKey: "fixture",
        models: [{ id: "tiny" }],
      },
    },
  });
  await mkdir(join(project, "docs"));
  await mkdir(join(project, "execution"));
  await writeFile(join(project, "docs/guide.md"), "Initial guide\n");
  await writeFile(
    join(project, "check-build"),
    `#!/bin/sh
if [ "\${1:-}" = --json ]; then
  if test -t 1; then printf '{"terminal":true}\\n'; else printf '{"terminal":false}\\n'; fi
else
  if test -t 1; then printf '\\033[32mPassed\\033[m   4 checks\\n'; else printf 'Passed   4 checks\\n'; fi
  if test -t 2; then printf '\\033[31mFailed\\033[m   1 check\\n' >&2; else printf 'Failed   1 check\\n' >&2; fi
  exit 7
fi
`,
    { mode: 0o755 },
  );
  const git = (...args: string[]) => run("git", args, { cwd: project, env });
  await git("add", "docs/guide.md", "check-build");
  await git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "Initial files",
  );
  await writeFile(join(project, "docs/guide.md"), "Updated guide\n");
  await writeFile(join(project, "execution/worker-terminal.ts"), "// worker terminal\n");
  await git("add", "execution/worker-terminal.ts");
  await writeFile(join(project, "notes.md"), "Notes\n");
  const session = (
    await seedSession(
      `
import {SessionManager} from '@earendil-works/pi-coding-agent';
const session = SessionManager.create(process.argv[1]);
session.appendMessage({role:'user',content:'Inspect this checkout.',timestamp:Date.now()});
console.log(session.getSessionFile());
`,
      env,
      [project],
    )
  ).trim();
  const launch = () =>
    new PiTerminal({ project, env, session, output, mode: "regular", columns: 88, rows: 38 });
  const live = launch();
  try {
    await live.contains("Inspect this checkout.");
    await live.send("Run the shell checks.\r");
    await live.contains("Shell checks complete.");
    await captureSage(live, output, "shell-colors");
    checkStyles(live);
  } finally {
    await live.close();
  }
  const saved = await readFile(session, "utf8");
  assert(
    !saved.includes("\\u001b"),
    "Retained shell results and style metadata must be free of raw controls",
  );
  const replay = launch();
  try {
    await replay.contains("Shell checks complete.");
    checkStyles(replay);
    assert.equal(
      provider.requests.length,
      calls.length + 1,
      "Replaying shell output must not invoke the provider",
    );
  } finally {
    await replay.close();
  }
} finally {
  try {
    await provider.stop();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
console.log("Native shell colors survive session replay. Pipelines and provider output are plain.");
