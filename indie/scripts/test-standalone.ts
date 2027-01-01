import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { parseArgs } from "node:util";
import { TOML } from "bun";
import { z } from "zod";
import { exportSource } from "./export.ts";
import { sourceRoot } from "./source-files.ts";

const { values } = parseArgs({
  options: {
    "with-integrations": { type: "boolean" },
    "installation-only": { type: "boolean" },
    "skip-source-checks": { type: "boolean" },
  },
});
assert(
  !(values["installation-only"] === true && values["skip-source-checks"] === true),
  "Choose one source check mode",
);
const ci = process.env["GITHUB_ACTIONS"] === "true";
const commandTimeout = ci ? 240_000 : 90_000;
const bun = Bun.which("bun");
assert(
  bun !== null,
  "Install Bun satisfying package.json engines.bun before standalone acceptance",
);
const patchVersion = /^(\d+\.\d+\.)(\d+)/u.exec(Bun.version);
assert(patchVersion?.[1] !== undefined && patchVersion[2] !== undefined);
const futureMinimum = `>=${patchVersion[1]}${String(Number(patchVersion[2]) + 1)}`;
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const tail = (value: string | null, limit: number) => value?.slice(-limit) ?? "";
const json = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const piVersion = z
  .object({ devDependencies: z.object({ "@earendil-works/pi-coding-agent": z.string() }) })
  .parse(json(join(sourceRoot, "package.json"))).devDependencies["@earendil-works/pi-coding-agent"];
const assertPiVersion = (output: string) => {
  assert(output.includes(piVersion), `Expected pinned Pi ${piVersion}, got ${output.trim()}`);
};
const runtimeManifest = z.looseObject({ engines: z.looseObject({ bun: z.string() }) });
const resourcesResult = z.object({
  resources: z.object({ available: z.boolean(), error: z.string().optional() }),
});
const statusResult = z.object({
  installed_fingerprint: z.string().nullable(),
  running_revision: z.string().nullable(),
});

const work = realpathSync(mkdtempSync(join(tmpdir(), "studio-standalone-")));
try {
  const source = join(work, "source");
  exportSource(source);
  const home = join(work, "home");
  const guard = join(work, "guard");
  mkdirSync(home);
  mkdirSync(guard);
  const calls = join(work, "unexpected-executable");
  const deniedRuntimes = ["node", "npm", "npx", "python", "python3", "pip", "pip3", "uv", "uvx"];
  const optionalTools = ["zellij", "nvim", "worktree", "publisher", "octo-manager", "bd"];
  const deny = (name: string) => {
    writeFileSync(
      join(guard, name),
      `#!/bin/sh\nprintf '%s\\n' "$0" >> ${quote(calls)}\nexit 97\n`,
      { mode: 0o755 },
    );
  };
  for (const name of [...deniedRuntimes, ...optionalTools]) {
    deny(name);
  }
  const agent = join(home, "agent");
  const normalPath = [guard, process.env["PATH"] ?? ""].join(delimiter);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_STATE_HOME: join(home, ".local/state"),
    PI_CODING_AGENT_DIR: agent,
    STUDIO_PREFIX: join(home, ".local"),
    PI_SKIP_VERSION_CHECK: "1",
    PATH: normalPath,
  };
  delete env["STUDIO_CONFIG"];
  delete env["STUDIO_STATE_DIR"];

  const run = (
    argv: [string, ...string[]],
    {
      expected = 0,
      cwd = source,
      stderrContains,
      timeout = commandTimeout,
    }: {
      expected?: number;
      cwd?: string;
      stderrContains?: string;
      timeout?: number;
    } = {},
  ): string => {
    const [command, ...args] = argv;
    console.log(argv.map(quote).join(" "));
    const result = spawnSync(command, args, {
      env,
      cwd,
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      encoding: "utf8",
    });
    if (result.error !== undefined || result.status !== expected) {
      throw new Error(
        `${argv.map(quote).join(" ")} in ${cwd} expected exit ${String(expected)}, got ${String(result.status ?? result.signal)}\nstdout:\n${tail(result.stdout, 4000)}\nstderr:\n${tail(result.stderr, 8000)}`,
        { cause: result.error },
      );
    }

    if (stderrContains !== undefined) {
      assert(
        result.stderr.includes(stderrContains),
        `Missing ${stderrContains} in stderr:\n${result.stderr}`,
      );
    }

    return result.stdout;
  };
  const exportCommand = (from: string, to: string): [string, ...string[]] => [
    bun,
    "--no-env-file",
    `--config=${join(from, "resources/bunfig.toml")}`,
    join(from, "scripts/export.ts"),
    to,
  ];
  const configureCommand = (from: string): [string, ...string[]] => [
    bun,
    "--no-env-file",
    `--config=${join(from, "resources/bunfig.toml")}`,
    join(from, "scripts/configure.ts"),
    from,
  ];
  const lifecycle = (action: string, options?: Parameters<typeof run>[1]) =>
    run([bun, "scripts/lifecycle.mjs", action], options);

  run(["git", "init", "-q"]);
  appendFileSync(join(source, ".gitignore"), "\nlocal.env\n");
  writeFileSync(join(source, "local.env"), "fixture-only-private-value\n");
  const exported = join(work, "second-export");
  run(exportCommand(source, exported));
  assert(!existsSync(join(exported, "local.env")));

  const manifestExport = join(work, "manifest-export");
  writeFileSync(join(exported, "another-private-file"), "fixture-only-private-value\n");
  run(exportCommand(exported, manifestExport));
  assert(!existsSync(join(manifestExport, "another-private-file")));
  const guidancePath = "resources/socrates/references/data-change-planning.md";
  const guidance = readFileSync(join(source, guidancePath), "utf8");
  const readGuidance: [string, ...string[]] = [
    bun,
    "-e",
    'import { socratesGuidance } from "./socrates/guidance.ts"; process.stdout.write(await socratesGuidance());',
  ];
  assert(run(readGuidance, { cwd: manifestExport }).includes(guidance));

  run([bun, "install", "--frozen-lockfile", "--ignore-scripts"]);
  if (values["installation-only"] !== true && values["skip-source-checks"] !== true) {
    run([bun, "install", "--cwd", ".typescript-quality", "--frozen-lockfile", "--ignore-scripts"]);
    const timeout = ci ? 600_000 : commandTimeout;
    run([bun, "run", "typecheck"], { timeout });
    run([bun, "run", "lint"], { timeout });
    run([bun, "run", "test"]);
  }

  if (values["installation-only"] !== true) {
    run([bun, "run", "test:pi-native"]);
  }

  const sourceLauncher = join(source, "scripts/indie");
  const report = z
    .object({ integrations: z.record(z.string(), z.object({ available: z.boolean() })) })
    .parse(JSON.parse(run([sourceLauncher, "doctor"])));
  assert(Object.values(report.integrations).every((item) => !item.available));
  if (values["with-integrations"] === true) {
    for (const name of optionalTools) {
      rmSync(join(guard, name));
    }
    for (const args of [
      [],
      ["--lost-allocation"],
      ["--absent-allocation"],
      ["--status-error"],
      ["--unconfirmed-exit"],
      ["--cancel"],
    ]) {
      run([bun, "run", "test:delegation-native", ...args]);
    }
    run([bun, "acceptance/delegation-ui.ts"]);
    for (const name of optionalTools) {
      deny(name);
    }
  }

  run([bun, "run", "check:build"]);
  assert(resourcesResult.parse(JSON.parse(run([sourceLauncher, "doctor"]))).resources.available);
  const defaultConfig = join(home, ".config/studio/config.toml");
  assert(!existsSync(defaultConfig));
  const builtInConfig = TOML.parse(run([sourceLauncher, "config"]));
  const sourceConfig = TOML.parse(run([sourceLauncher, "config", "--example"]));
  lifecycle("build");
  const launcher = join(home, ".local/bin/indie");
  const oldLauncher = join(home, ".local/bin/studio");
  const installed = join(home, ".local/lib/indie");
  const lock = join(home, ".local/lib/.indie-install.lock");
  const legacyStore = join(home, ".local/share/studio/releases");
  assert(lstatSync(launcher).isFile(), "Indie installs its regular executable on PATH");
  const producer = join(home, ".local/bin/producer");
  assert(!existsSync(producer), "Indie installation leaves Producer optional");
  assert(!existsSync(legacyStore), "A clean install must not create a release store");
  assert.equal(
    readFileSync(defaultConfig, "utf8"),
    readFileSync(join(source, "config.example.toml"), "utf8"),
  );
  env["PATH"] = [join(home, ".local/bin"), normalPath].join(delimiter);
  assert(!existsSync(oldLauncher));
  assert.deepEqual(TOML.parse(run(["indie", "config"])), builtInConfig);
  assert.deepEqual(TOML.parse(run(["indie", "config", "--example"])), sourceConfig);
  env["PATH"] = normalPath;
  const pi = join(installed, "scripts/pi");
  assert(run(readGuidance, { cwd: installed }).includes(guidance));
  run(
    [
      bun,
      "--no-env-file",
      "-e",
      `
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
for (const path of ["./extension.ts", "./worker-extension.ts"]) {
  const url = import.meta.resolve(path);
  assert.equal(fileURLToPath(url), resolve(path));
  const entrypoint = await import(url);
  assert.equal(typeof entrypoint.default, "function");
}
const path = "./lead/extensions/socrates.ts";
const url = import.meta.resolve(path);
assert.equal(fileURLToPath(url), resolve(path));
const adapter = await import(url);
assert.equal(typeof adapter.registerSocratesControls, "function");
assert.equal(typeof adapter.registerSocrates, "function");
`,
    ],
    { cwd: installed },
  );

  const installedGuidance = join(installed, guidancePath);
  const movedGuidance = join(work, "data-change-planning.md");
  renameSync(installedGuidance, movedGuidance);
  try {
    const unavailable = resourcesResult.parse(
      JSON.parse(run([launcher, "doctor"], { expected: 1 })),
    ).resources;
    assert(
      !unavailable.available && unavailable.error?.includes(guidancePath) === true,
      JSON.stringify(unavailable),
    );
  } finally {
    renameSync(movedGuidance, installedGuidance);
  }
  for (const excluded of ["local.env", "runtime", ".aot"]) {
    assert(!existsSync(join(installed, excluded)), excluded);
  }

  const hostile = join(work, "hostile-checkout");
  mkdirSync(hostile);
  const preload = join(hostile, "preload.ts");
  const bootstrapMarker = join(work, "unexpected-preload");
  writeFileSync(
    preload,
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(bootstrapMarker)}, "executed");`,
  );
  writeFileSync(join(hostile, "bunfig.toml"), `preload = [${JSON.stringify(preload)}]\n`);
  writeFileSync(join(hostile, ".env"), "STUDIO_BOOTSTRAP_UNTRUSTED=dotenv\n");
  assertPiVersion(run([pi, "--version"], { cwd: hostile }));
  assert.deepEqual(
    TOML.parse(run([launcher, "config", "--example"], { cwd: hostile })),
    sourceConfig,
  );
  assertPiVersion(run([launcher, "lead", "--", "--version"], { cwd: hostile }));
  assert.equal(
    run([launcher, "bug", "template"], { cwd: hostile }),
    readFileSync(join(source, "resources/bug-report.md"), "utf8"),
  );
  assert(!existsSync(bootstrapMarker));

  const bunCalls = join(work, "bun-calls");
  writeFileSync(
    join(guard, "bun"),
    `#!/bin/sh\nprintf '%s\\n' called >> ${quote(bunCalls)}\nexec ${quote(bun)} "$@"\n`,
    { mode: 0o755 },
  );
  run([launcher, "config", "--example"]);
  assertPiVersion(run([pi, "--version"]));
  assert(readFileSync(bunCalls, "utf8").trim().split("\n").length >= 4);
  rmSync(join(guard, "bun"));

  const missingPath = join(work, "missing-runtime");
  mkdirSync(missingPath);
  const readlink = Bun.which("readlink");
  assert(readlink !== null, "The launcher requires readlink");
  symlinkSync(readlink, join(missingPath, "readlink"));
  const launchers: [string, ...string[]][] = [
    [launcher, "config", "--example"],
    [pi, "--version"],
  ];
  env["PATH"] = missingPath;
  for (const command of launchers) {
    run(command, { expected: 1, stderrContains: "requires Bun on PATH" });
  }
  env["PATH"] = normalPath;

  const installedManifest = join(installed, "package.json");
  const originalInstalledManifest = readFileSync(installedManifest, "utf8");
  const installedPackage = runtimeManifest.parse(JSON.parse(originalInstalledManifest));
  installedPackage.engines.bun = futureMinimum;
  writeFileSync(installedManifest, JSON.stringify(installedPackage));
  const expectedVersionFailure = {
    expected: 1,
    stderrContains: `Studio requires Bun ${futureMinimum}`,
  };
  for (const command of launchers) {
    run(command, expectedVersionFailure);
  }
  const rejectedAgent = join(home, "rejected-agent");
  env["PI_CODING_AGENT_DIR"] = rejectedAgent;
  run(configureCommand(installed), expectedVersionFailure);
  assert(!existsSync(rejectedAgent));
  env["PI_CODING_AGENT_DIR"] = agent;
  writeFileSync(installedManifest, originalInstalledManifest);

  const settingsPath = join(agent, "settings.json");
  const settings = z.looseObject({ packages: z.array(z.string()) }).parse(json(settingsPath));
  assert.deepEqual(settings.packages, [installed]);
  const other = "npm:fixture-unrelated";
  writeFileSync(settingsPath, JSON.stringify({ ...settings, packages: [other, installed] }));
  const simultaneous = Array.from({ length: 2 }, () =>
    Bun.spawn(configureCommand(installed), {
      env,
      cwd: source,
      stdout: "ignore",
      stderr: "inherit",
    }),
  );
  assert.deepEqual(await Promise.all(simultaneous.map((child) => child.exited)), [0, 0]);
  assert.deepEqual(z.object({ packages: z.array(z.string()) }).parse(json(settingsPath)).packages, [
    other,
    installed,
  ]);
  writeFileSync(settingsPath, JSON.stringify(settings));

  lifecycle("build");
  assert(!existsSync(lock));
  const status = statusResult.parse(JSON.parse(lifecycle("status")));
  assert(status.installed_fingerprint !== null && status.running_revision === null);
  lifecycle("restart", { expected: 3 });

  const dependency = join(installed, "node_modules/pi-git-diff/package.json");
  const originalDependency = readFileSync(dependency);
  appendFileSync(dependency, "\n");
  assert.equal(statusResult.parse(JSON.parse(lifecycle("status"))).installed_fingerprint, null);
  writeFileSync(dependency, originalDependency);

  const sourceManifest = join(source, "package.json");
  const originalSourceManifest = readFileSync(sourceManifest, "utf8");
  const sourcePackage = runtimeManifest.parse(JSON.parse(originalSourceManifest));
  sourcePackage.engines.bun = futureMinimum;
  writeFileSync(sourceManifest, JSON.stringify(sourcePackage));
  lifecycle("build", expectedVersionFailure);
  writeFileSync(sourceManifest, originalSourceManifest);
  assert.equal(
    statusResult.parse(JSON.parse(lifecycle("status"))).installed_fingerprint,
    status.installed_fingerprint,
  );
  run([launcher, "config", "--example"]);
  assert(!existsSync(lock));

  const identity = z
    .object({ fingerprint: z.string(), platform: z.string(), arch: z.string() })
    .parse(json(join(installed, "installation.json")));
  const legacy = join(legacyStore, `${identity.fingerprint}-${identity.platform}-${identity.arch}`);
  const foreign = join(legacyStore, "unrelated");
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, "keep"), "unowned");
  renameSync(installed, legacy);
  rmSync(launcher);
  renameSync(join(legacy, "scripts/indie"), join(legacy, "scripts/studio"));
  symlinkSync(join(legacy, "scripts/studio"), oldLauncher);
  writeFileSync(
    settingsPath,
    JSON.stringify({ ...settings, theme: "dotfiles", packages: [other, legacy] }),
  );
  writeFileSync(join(agent, "studio-package.json"), JSON.stringify({ package: legacy }));
  const theme = join(agent, "themes/dotfiles.json");
  mkdirSync(join(agent, "themes"), { recursive: true });
  writeFileSync(join(legacy, "resources/theme.json"), "{}");
  symlinkSync(join(legacy, "resources/theme.json"), theme);
  const alternateAgent = join(home, "alternate-agent");
  mkdirSync(join(alternateAgent, "themes"), { recursive: true });
  const alternateSettings = join(alternateAgent, "settings.json");
  const alternateTheme = join(alternateAgent, "themes/dotfiles.json");
  writeFileSync(alternateSettings, JSON.stringify({ packages: [legacy], theme: "dotfiles" }));
  symlinkSync(join(legacy, "resources/theme.json"), alternateTheme);
  const legacyConfig = join(home, "studio.toml");
  writeFileSync(legacyConfig, "[installation.releases]\nkeep = 2\n");
  env["STUDIO_CONFIG"] = legacyConfig;
  const legacyRuntime = join(legacy, "runtime");
  mkdirSync(legacyRuntime);
  copyFileSync(realpathSync(bun), join(legacyRuntime, "bun"));
  env["PATH"] = [legacyRuntime, normalPath].join(delimiter);
  lifecycle("build", {
    expected: 1,
    stderrContains: "shared Bun on PATH outside the application package",
  });
  assert.equal(realpathSync(oldLauncher), join(legacy, "scripts/studio"));
  assert(!existsSync(launcher));
  env["PATH"] = normalPath;
  rmSync(legacyRuntime, { recursive: true });
  lifecycle("build");
  assert(lstatSync(launcher).isFile());
  assert(!existsSync(oldLauncher));
  assert(
    lstatSync(legacy).isDirectory(),
    "The historical package remains available for retained sessions",
  );
  assert.deepEqual(json(alternateSettings), { packages: [legacy], theme: "dotfiles" });
  assert.equal(realpathSync(alternateTheme), join(legacy, "resources/theme.json"));
  assert.equal(readFileSync(join(foreign, "keep"), "utf8"), "unowned");
  assert.deepEqual(z.object({ packages: z.array(z.string()) }).parse(json(settingsPath)).packages, [
    other,
    installed,
  ]);
  assert.equal(lstatSync(theme, { throwIfNoEntry: false }), undefined);
  assert.equal(z.object({ theme: z.string() }).parse(json(settingsPath)).theme, "sage-midnight");
  assert(
    !(
      "installation" in
      z.record(z.string(), z.unknown()).parse(TOML.parse(run([launcher, "config"])))
    ),
    "An old retention setting should be accepted but ignored",
  );

  const readme = join(source, "README.md");
  appendFileSync(readme, "\n<!-- fixed package path update fixture -->\n");
  const extra = join(installed, "user-added.txt");
  writeFileSync(extra, "keep");
  lifecycle("build", {
    expected: 1,
    stderrContains: "Preserving unrecognized or modified Indie package",
  });
  assert.equal(readFileSync(extra, "utf8"), "keep");
  rmSync(extra);
  const savedSettings = join(agent, "saved-settings.json");
  renameSync(settingsPath, savedSettings);
  symlinkSync(savedSettings, settingsPath);
  lifecycle("build", { expected: 1, stderrContains: "Preserving linked Pi settings" });
  assert.equal(
    statusResult.parse(JSON.parse(lifecycle("status"))).installed_fingerprint,
    status.installed_fingerprint,
  );
  assert.equal(realpathSync(settingsPath), savedSettings);
  rmSync(settingsPath);
  renameSync(savedSettings, settingsPath);

  const holdConfigureLock = Bun.spawn(
    [
      bun,
      "-e",
      `
import { dlopen, FFIType } from "bun:ffi";
import { openSync } from "node:fs";
const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
});
const fd = openSync(process.argv[1], "r+");
if (libc.symbols.flock(fd, 2) !== 0) process.exit(1);
console.log("locked");
await Bun.stdin.text();
`,
      join(agent, ".studio-configure.lock"),
    ],
    { env, cwd: source, stdin: "pipe", stdout: "pipe", stderr: "inherit" },
  );
  const lockOutput = holdConfigureLock.stdout.getReader();
  const lockMessage = await lockOutput.read();
  assert.equal(new TextDecoder().decode(lockMessage.value).trim(), "locked");
  const build = Bun.spawn([bun, "scripts/lifecycle.mjs", "build"], {
    env,
    cwd: source,
    stdout: "ignore",
    stderr: "pipe",
  });
  const buildMessage = new Response(build.stderr).text();
  try {
    const deadline = Date.now() + commandTimeout;
    let replaced = false;
    while (!replaced && build.exitCode === null && Date.now() < deadline) {
      const manifest = join(installed, "installation.json");
      if (existsSync(manifest)) {
        replaced =
          z.object({ fingerprint: z.string() }).parse(json(manifest)).fingerprint !==
          identity.fingerprint;
      }

      if (!replaced) {
        await Bun.sleep(20);
      }
    }
    assert(
      replaced && build.exitCode === null,
      "Expected a switched package awaiting Pi registration",
    );
    build.kill("SIGTERM");
    await Bun.sleep(75);
    assert.equal(
      build.exitCode,
      null,
      "The installer must settle registration before exiting on SIGTERM",
    );
  } finally {
    await holdConfigureLock.stdin.end();
    lockOutput.releaseLock();
    await holdConfigureLock.exited;
  }
  assert.equal(await build.exited, 0, await buildMessage);
  assert.match(
    await buildMessage,
    /finished committing the installation after receiving an interrupt/u,
  );
  assert(!existsSync(lock));
  rmSync(launcher);
  lifecycle("build");

  const updated = statusResult.parse(JSON.parse(lifecycle("status")));
  assert(
    updated.installed_fingerprint !== null &&
      updated.installed_fingerprint !== status.installed_fingerprint,
  );
  assert(lstatSync(launcher).isFile());
  assert.equal(lstatSync(theme, { throwIfNoEntry: false }), undefined);
  assert.equal(z.object({ theme: z.string() }).parse(json(settingsPath)).theme, "sage-midnight");
  assertPiVersion(run([pi, "--version"]));

  const cli = join(source, "cli.ts");
  const settingsBeforeFailure = readFileSync(settingsPath);
  writeFileSync(cli, "invalid syntax {{{");
  lifecycle("build", { expected: 1 });
  assert.deepEqual(statusResult.parse(JSON.parse(lifecycle("status"))), updated);
  assert.deepEqual(readFileSync(settingsPath), settingsBeforeFailure);
  assert(!existsSync(lock));
  run([launcher, "config", "--example"]);
  assert(!existsSync(calls), existsSync(calls) ? readFileSync(calls, "utf8") : undefined);
} finally {
  rmSync(work, { force: true, recursive: true });
}
console.log("Standalone source and installed bundle verified with Bun and runtime-denial guards.");
