import { spawnSync, type SpawnSyncOptionsWithBufferEncoding } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { NativePty } from "./native-pty.ts";

function run(argv: string[], options: SpawnSyncOptionsWithBufferEncoding) {
  const [executable, ...args] = argv;
  if (executable === undefined) {
    throw new Error("Missing executable");
  }

  return spawnSync(executable, args, options);
}

// Real interactive shells and their native TAB bindings, not mocked completion
// widgets. All files and shell state are isolated and removed on failure too.
const shells = ["bash", "zsh", "fish"];
for (const shell of shells) {
  if (run([shell, "--version"], { timeout: 5000 }).error) {
    throw new Error(`Required native completion verifier unavailable: ${shell}`);
  }
}
// Preserve provisioned packages, not user configuration, across HOME isolation.
// An empty Bun cache would turn this offline check into a network install.
const bunInstall = process.env["BUN_INSTALL"] ?? join(homedir(), ".bun");
const dependencyCache =
  process.env["BUN_INSTALL_CACHE_DIR"] ?? join(bunInstall, "install", "cache");
// Explicit evidence destination survives fixture cleanup for PR review.
const captureDirectory = process.env["STUDIO_COMPLETION_CAPTURE_DIR"];
if (captureDirectory !== undefined) {
  mkdirSync(captureDirectory, { recursive: true });
  writeFileSync(
    join(captureDirectory, "geometry.json"),
    JSON.stringify({ columns: 160, rows: 40 }),
  );
}

const directory = mkdtempSync(join(tmpdir(), "studio-native-completion-"));
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
try {
  const cli = new URL("../cli.ts", import.meta.url).pathname;
  const config = join(directory, "invalid-config.json");
  writeFileSync(config, "must not be loaded");
  writeFileSync(
    join(directory, "indie"),
    `#!/bin/sh\nexec ${quote(process.execPath)} --no-install ${quote(cli)} "$@"\n`,
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    BUN_INSTALL: bunInstall,
    BUN_INSTALL_CACHE_DIR: dependencyCache,
    // Do not let Bun's own macOS transpiler cache create HOME/Library.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    HOME: directory,
    XDG_CONFIG_HOME: directory,
    XDG_CACHE_HOME: directory,
    XDG_STATE_HOME: directory,
    STUDIO_CONFIG: config,
    AWS_SHARED_CREDENTIALS_FILE: join(directory, "missing-credentials"),
    PATH: `${directory}:${process.env["PATH"] ?? ""}`,
    TERM: "xterm-256color",
  };
  for (const shell of shells) {
    const generated = run([process.execPath, "--no-install", cli, "completion", shell], {
      env,
      timeout: 15_000,
    });
    if (generated.status !== 0 || generated.stderr.length !== 0) {
      throw new Error(`Generation failed: ${generated.stderr.toString()}`);
    }

    writeFileSync(join(directory, `${shell}.completion`), generated.stdout);
    if (shell === "zsh") {
      const completions = join(directory, "zsh-completions");
      mkdirSync(completions);
      writeFileSync(join(completions, "_indie"), generated.stdout);
    }
  }
  const launch = [
    {
      shell: "zsh",
      session: "zsh-autoload",
      args: ["-f", "-i"],
      setup: `PROMPT='native> '; bindkey -e; fpath=("$PWD/zsh-completions" $fpath); autoload -Uz compinit; compinit -D`,
    },
    {
      shell: "bash",
      args: ["--noprofile", "--norc", "-i"],
      setup: "PS1='native> '; set -o emacs; source ./bash.completion",
    },
    {
      shell: "zsh",
      args: ["-f", "-i"],
      setup:
        "PROMPT='native> '; bindkey -e; autoload -Uz compinit; compinit -D; source ./zsh.completion",
    },
    {
      shell: "fish",
      args: ["--no-config", "-i"],
      setup: "function fish_prompt; printf 'native> '; end; source ./fish.completion",
    },
  ];
  const cases: [string, string][] = [
    ["indie runt", "runtime"],
    ["indie start offline-id --wor", "--worker"],
    ["indie skill --topic=comp", "--topic=compaction"],
    ["indie runt", "runtime"],
    ["indie runtime stat", "status"],
    ["indie runtime status --he", "--help"],
    ["indie tasks --js", "--json"],
    ["indie start offline-id --profile=p", "--profile=p"],
    ["indie skill --topic comp", "compaction"],
    ["indie runtime help stat", "status"],
    ["indie doctor --js", "--js"],
    ["indie tasks unavailable-id", "unavailable-id"],
  ];
  for (const { shell, session = shell, args, setup } of launch) {
    let tail = "";
    const terminal = new NativePty([shell, ...args], {
      cwd: directory,
      env,
      columns: 160,
      rows: 40,
      onData(data) {
        const received = tail + Buffer.from(data).toString("latin1");
        // Fish waits for terminal negotiation before opening its native editor.
        for (const [query, reply] of [
          ["\x1b[0c", "\x1b[?1;2c"],
          ["\x1b[?u", "\x1b[?0u"],
          ["\x1b]11;?", "\x1b]11;rgb:0000/0000/0000\x1b\\"],
        ] as const) {
          if (
            received.lastIndexOf(query) + query.length > tail.length &&
            received.includes(query)
          ) {
            terminal.send(reply);
          }
        }
        tail = received.slice(-6);
      },
    });
    try {
      await terminal.pump(1_000);
      terminal.send(`${setup}\n`);
      await terminal.pump(3_000);
      for (const [line, expected] of cases) {
        terminal.send(`\x15${line}\t`);
        await terminal.pump(2_000);
        const start = terminal.raw.length;
        // Turn the completed input into a printf only after the real Tab binding ran.
        terminal.send("\x01printf 'RESULT:%s\\n' \x05\n");
        const needle = `\nRESULT:${expected}\r\n`;
        const deadline = performance.now() + 2_000;
        while (!terminal.raw.subarray(start).includes(needle) && performance.now() < deadline) {
          await terminal.pump();
        }
        if (!terminal.raw.subarray(start).includes(needle)) {
          throw new Error(
            `${session} native Tab failed for ${JSON.stringify(line)}\n${terminal.raw.toString()}`,
          );
        }
      }
      terminal.send("\x15indie runtime sta\t\t");
      await terminal.pump(2_000);
      terminal.send("\x15");
      console.log(`${session}: real native TAB first/repeated/nested/flag/topic/help cases passed`);
    } finally {
      if (captureDirectory !== undefined) {
        writeFileSync(join(captureDirectory, `${session}.ansi`), terminal.raw);
      }

      await terminal.close();
    }
  }

  // Also exercise Fish's public native candidate-query API (no fake commandline).
  const fish = run(
    [
      "fish",
      "--no-config",
      "-c",
      "source ./fish.completion; complete -C 'indie start id --wor'; complete -C 'indie tasks unavailable-id'",
    ],
    { cwd: directory, env, timeout: 15_000 },
  );
  if (fish.status !== 0 || fish.stdout.toString().trim() !== "--worker") {
    throw new Error(
      `Fish native complete -C failed: ${fish.stdout.toString()} ${fish.stderr.toString()}`,
    );
  }

  const query = run(
    [
      process.execPath,
      "--no-install",
      cli,
      "completion",
      "--query",
      "--",
      "tasks",
      "unavailable-id",
    ],
    {
      env: { ...env, PATH: directory },
      cwd: directory,
      timeout: 15_000,
    },
  );
  if (query.status !== 0 || query.stdout.length !== 0 || query.stderr.length !== 0) {
    throw new Error("Missing optional integrations must produce empty offline ID candidates");
  }

  if (readdirSync(directory).some((name) => /sqlite|runtime|credential/.test(name))) {
    throw new Error("Completion created unexpected runtime or credential state");
  }

  console.log("Offline completion with unavailable integrations passed");
} finally {
  rmSync(directory, { recursive: true, force: true });
}
