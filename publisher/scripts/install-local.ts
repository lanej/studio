import { buildNative, validNativeCompiler } from "./build-native.js";
import { serviceDefinition, startService, managerAvailable } from "../src/install/service.js";
import { execFileSync } from "node:child_process";
import {
  IncompleteActivation,
  readCheckpointBinding,
  guardClientPromotion,
  selectedServiceIdentity,
} from "../src/install/activation.js";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  lstat,
  readFile,
  writeFile,
  copyFile,
  cp,
  rename,
  symlink,
  rm,
  chmod,
} from "node:fs/promises";
import { parseArgs } from "node:util";
import { codexHooks, desktopConfig, shellQuote } from "../src/install/config.js";
import { publisherConfig, publisherPath, publisherState } from "../src/paths.js";
import { bunRequirement, requireBun } from "../src/runtime.js";

interface StagedRelease {
  schema_version: 1;
  staged: true;
  promoted: boolean | null;
  promotion_state: "not-attempted" | "attempted" | "partial" | "confirmed";
  release_path: string;
  revision: string;
  expected_identity: string;
  bun_requirement: string;
  platform: string;
  architecture: string;
}

let stagedRelease: StagedRelease | undefined;
const source = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function run(command: string, args: string[], cwd = source): string {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    maxBuffer: 8 * 1024 * 1024,
  });
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (object(error) && error["code"] === "ENOENT") {
      return false;
    }

    throw error;
  }
}

async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory() || (await lstat(path)).isSymbolicLink()) {
    throw new Error(`Installation directory is not a regular directory: ${path}`);
  }

  await chmod(path, 0o700);
}

async function atomic(path: string, content: string, mode: number): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { mode, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function json(path: string): Promise<unknown> {
  if (!(await exists(path))) {
    return {};
  }

  if ((await lstat(path)).isSymbolicLink()) {
    throw new Error(`Preserve symlinked configuration; update its source explicitly: ${path}`);
  }

  return JSON.parse(await readFile(path, "utf8"));
}

async function stageDependencies(stage: string): Promise<void> {
  const manifest: unknown = await Bun.file(join(source, "package.json")).json();
  if (!object(manifest)) {
    throw new Error("Invalid package.json");
  }

  // Bun resolves every declared patch during a production-only install.
  const patches = manifest["patchedDependencies"];
  if (patches !== undefined) {
    if (!object(patches)) {
      throw new Error("Invalid Bun patchedDependencies");
    }

    for (const path of Object.values(patches)) {
      if (
        typeof path !== "string" ||
        path === "" ||
        isAbsolute(path) ||
        path.split("/").includes("..")
      ) {
        throw new Error("Expected a repository-relative Bun patch path");
      }

      const destination = join(stage, path);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(source, path), destination);
    }
  }

  for (const file of ["package.json", "bun.lock"]) {
    await copyFile(join(source, file), join(stage, file));
  }
}

async function configure(path: string, value: unknown, backup: string): Promise<void> {
  const serialized = JSON.stringify(value, null, 2) + "\n";
  if (await exists(path)) {
    const previous = await readFile(path, "utf8");
    if (previous === serialized) {
      return;
    }

    await atomic(backup, previous, 0o600);
  }

  await atomic(path, serialized, 0o600);
}

const hookStartup = `# Start hook runtimes outside the project. Codex supplies the project cwd in the payload.
if [ "\${1-}" = codex-hook ]; then
  cd / || exit 1
fi
`;

function launcherScript(
  current: string,
  binary: string,
  name: string,
  native: boolean,
  minimum: string,
  preamble = hookStartup,
): string {
  if (native) {
    return `#!/bin/sh\n${preamble}exec ${shellQuote(join(current, "build", binary))} "$@"\n`;
  }

  return `#!/bin/sh\nif ! command -v bun >/dev/null 2>&1; then\n  printf '%s\\n' ${shellQuote(`${name} requires Bun ${minimum} on PATH. Install or upgrade Bun in the environment.`)} >&2\n  exit 1\nfi\n${preamble}exec bun ${shellQuote(join(current, "dist", "cli.js"))} "$@"\n`;
}

function managedLauncher(body: string, current: string, binary: string, name: string): boolean {
  const minimum = body.match(/requires Bun (>=[0-9]+\.[0-9]+\.[0-9]+) on PATH/u)?.[1];

  return [hookStartup, ""].some(
    (preamble) =>
      body === launcherScript(current, binary, name, true, bunRequirement, preamble) ||
      (minimum !== undefined &&
        body === launcherScript(current, binary, name, false, minimum, preamble)),
  );
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      home: { type: "string" },
      "aot-bun": { type: "string" },
      native: { type: "boolean" },
      codex: { type: "boolean" },
      "no-start": { type: "boolean" },
      "stage-only": { type: "boolean" },
    },
  });
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("Local installation supports macOS and Linux");
  }

  requireBun(process.versions["bun"]);
  const bun = Bun.which("bun");
  if (bun === null) {
    throw new Error(
      `Publisher requires Bun ${bunRequirement} on PATH. Install Bun in the environment.`,
    );
  }

  requireBun(run(bun, ["--version"]).trim());
  if (run("git", ["status", "--porcelain"]).trim() !== "") {
    throw new Error("Commit reviewed source changes before installing a versioned release");
  }

  const compiler =
    values["aot-bun"] ?? process.env["PUBLISHER_AOT_BUN"] ?? process.env["OCTO_AOT_BUN"];
  const native = values.native === true || compiler !== undefined;
  const revision = run("git", ["rev-parse", "HEAD"]).trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) {
    throw new Error("Invalid source revision");
  }

  const home = resolve(values.home ?? homedir()),
    base = publisherPath(
      join(home, ".local/share/publisher"),
      join(home, ".local/share/octo-manager"),
    ),
    state = publisherState(undefined, process.env, home);
  const launcher = join(home, ".local", "bin", "publisher"),
    legacyLauncher = join(home, ".local", "bin", "octo-manager"),
    release = join(
      base,
      "releases",
      process.platform + "-" + process.arch,
      native ? `${revision}-native-aot` : revision,
    );
  const configHome = process.env["XDG_CONFIG_HOME"] ?? join(home, ".config"),
    codexHome = process.env["CODEX_HOME"] ?? join(home, ".codex"),
    hooksPath = join(codexHome, "hooks.json"),
    configPath = publisherConfig(configHome);
  const stageOnly = values["stage-only"] === true;
  const hooks =
    values.codex === true && !stageOnly
      ? codexHooks(await json(hooksPath), launcher, state)
      : undefined;
  const config =
    values.codex === true && !stageOnly ? desktopConfig(await json(configPath)) : undefined;
  const gh = Bun.which("gh");
  if (gh === null && !stageOnly) {
    throw new Error("Install gh before configuring Publisher");
  }

  const path = [
    ...new Set([
      dirname(bun),
      ...(gh === null ? [] : [dirname(gh)]),
      join(home, ".local/bin"),
      ...(process.env["PATH"] ?? "").split(":").filter((value) => value !== ""),
    ]),
  ].join(":");
  const uid = process.getuid?.();
  if (uid === undefined) {
    throw new Error("A Unix user identity is required");
  }

  const input = {
    home,
    release,
    state,
    path,
    configHome,
    codexHome,
    ...(native ? { executable: join(release, "build/publisher") } : {}),
  };
  const currentDefinition = serviceDefinition(process.platform, input, uid);
  const legacyDefinition = serviceDefinition(
    process.platform,
    { ...input, legacyIdentity: true },
    uid,
  );
  const hasLegacyService = !stageOnly && (await exists(legacyDefinition.file));
  if (hasLegacyService && (await exists(currentDefinition.file))) {
    throw new Error(
      "Publisher and legacy service definitions both exist. Resolve their ownership before installing.",
    );
  }

  const definition = hasLegacyService ? legacyDefinition : currentDefinition,
    plist = definition.file,
    current = join(base, "current");
  const available = stageOnly
    ? false
    : managerAvailable(definition, (command, args) => run(command, args));
  if (
    !stageOnly &&
    (await exists(plist)) &&
    !(await readFile(plist, "utf8")).includes(join(base, "releases"))
  ) {
    throw new Error("An unrecognized service definition exists; preserve it before installing");
  }

  if (
    !stageOnly &&
    (await exists(launcher)) &&
    (!(await lstat(launcher)).isFile() ||
      !managedLauncher(await readFile(launcher, "utf8"), current, "publisher", "Publisher"))
  ) {
    throw new Error("An unrecognized launcher exists; preserve it before installing");
  }

  const legacyInstalled = !stageOnly && (await exists(legacyLauncher));
  const previousLauncher =
    legacyInstalled && (await lstat(legacyLauncher)).isFile()
      ? await readFile(legacyLauncher, "utf8")
      : undefined;
  const shim = `#!/bin/sh\nexec ${shellQuote(launcher)} "$@"\n`;
  const managedLegacy =
    previousLauncher !== undefined &&
    (managedLauncher(previousLauncher, current, "octo-manager", "Octo Manager") ||
      previousLauncher === shim);
  if (values.codex === true && legacyInstalled && !managedLegacy) {
    throw new Error(
      "An unrecognized legacy launcher exists; reconcile existing Codex hooks before installing",
    );
  }

  await privateDirectory(base);
  const binding = stageOnly ? undefined : await readCheckpointBinding(process.env);
  const lock = join(base, ".install-lock");
  await mkdir(lock, { mode: 0o700 });
  const stage = join(
    base,
    "releases",
    process.platform + "-" + process.arch,
    `.install-${randomUUID()}`,
  );
  try {
    await privateDirectory(dirname(release));
    if (!(await exists(release))) {
      if (native && (compiler === undefined || compiler === "")) {
        throw new Error(
          "Select the native AOT compiler with --aot-bun PATH or PUBLISHER_AOT_BUN; no interpreted fallback is installed.",
        );
      }

      run(bun, ["run", "build"]);
      const nativeCompiler =
        native && compiler !== undefined
          ? buildNative(compiler, join(source, "build/publisher"))
          : undefined;
      await privateDirectory(stage);
      await privateDirectory(join(stage, "build"));
      run(bun, ["node_modules/typescript/bin/tsc", "--outDir", join(stage, "dist")]);
      await mkdir(join(stage, "dist/git"), { recursive: true });
      await copyFile(join(source, "dist/git/native.node"), join(stage, "dist/git/native.node"));
      await cp(join(source, "skills"), join(stage, "skills"), { recursive: true });
      if (native) {
        await copyFile(join(source, "build/publisher"), join(stage, "build/publisher"));
        await chmod(join(stage, "build/publisher"), 0o755);
      }

      await stageDependencies(stage);
      run(bun, ["install", "--production", "--frozen-lockfile", "--ignore-scripts"], stage);
      await writeFile(
        join(stage, "release.json"),
        JSON.stringify({
          revision,
          format: native ? "native-aot" : "interpreted",
          ...(nativeCompiler === undefined ? {} : { nativeCompiler }),
          bunRequirement,
          platform: process.platform,
          architecture: process.arch,
        }) + "\n",
        { mode: 0o600 },
      );
      await rename(stage, release);
    } else {
      const installed: unknown = JSON.parse(await readFile(join(release, "release.json"), "utf8"));
      if (
        !object(installed) ||
        (native
          ? installed["format"] !== "native-aot" ||
            !validNativeCompiler(installed["nativeCompiler"])
          : installed["format"] === "native-aot") ||
        installed["revision"] !== revision ||
        installed["bunRequirement"] !== bunRequirement ||
        installed["platform"] !== process.platform ||
        installed["architecture"] !== process.arch
      ) {
        throw new Error("Existing release metadata does not match");
      }
    }

    stagedRelease = {
      schema_version: 1,
      staged: true,
      promoted: false,
      promotion_state: "not-attempted",
      release_path: release,
      revision,
      expected_identity: selectedServiceIdentity(input, (command, args) => run(command, args)),
      bun_requirement: bunRequirement,
      platform: process.platform,
      architecture: process.arch,
    };
    if (stageOnly) {
      console.log(JSON.stringify(stagedRelease));
      return;
    }

    await guardClientPromotion(
      definition,
      input,
      (command, args) => run(command, args),
      available,
      binding,
    );
    stagedRelease.promotion_state = "attempted";
    stagedRelease.promoted = null;
    await privateDirectory(state);
    if ((await exists(current)) && !(await lstat(current)).isSymbolicLink()) {
      throw new Error("Preserve the non-symlink current installation");
    }

    const temporary = join(base, `.current-${randomUUID()}`);
    await symlink(release, temporary);
    await rename(temporary, current);
    stagedRelease.promotion_state = "partial";
    stagedRelease.promoted = true;
    const backups = join(state, "install-backups", revision);
    await privateDirectory(backups);
    if (await exists(launcher)) {
      await atomic(join(backups, "launcher"), await readFile(launcher, "utf8"), 0o600);
    }

    await atomic(
      launcher,
      launcherScript(current, "publisher", "Publisher", native, bunRequirement),
      0o755,
    );
    if (managedLegacy) {
      if (previousLauncher !== shim) {
        await atomic(join(backups, "legacy-launcher"), previousLauncher, 0o600);
      }

      if (previousLauncher !== shim) {
        await atomic(legacyLauncher, shim, 0o755);
      }
    }

    if (hooks !== undefined) {
      await configure(hooksPath, hooks, join(backups, "hooks.json"));
    }

    if (config !== undefined) {
      await configure(configPath, config, join(backups, "config.json"));
    }

    await atomic(definition.file, definition.text, 0o600);
    if (definition.kind === "launchd") {
      run("/usr/bin/plutil", ["-lint", definition.file]);
    }

    stagedRelease.promotion_state = "confirmed";
    const service = await startService(
      definition,
      input,
      values["no-start"] === true,
      (command, args) => run(command, args),
      available,
      stagedRelease.expected_identity,
      binding,
    );
    console.log(
      JSON.stringify({
        ...stagedRelease,
        installed: true,
        revision,
        release,
        launcher,
        state,
        ...service,
        ...(definition.kind === "launchd" ? { plist } : {}),
        codexHooks: hooksPath,
        hookTrust: "Review new Publisher definitions through Codex /hooks before native activation",
      }),
    );
  } finally {
    await rm(stage, { recursive: true, force: true });
    await rm(lock, { recursive: true });
  }
}

main().catch((error: unknown) => {
  if (error instanceof IncompleteActivation) {
    console.log(
      JSON.stringify({
        ...stagedRelease,
        started: false,
        incomplete_activation: true,
        reason: error.message,
        blocker: error.blocker,
      }),
    );
    process.exitCode = 3;
    return;
  }

  if (stagedRelease !== undefined) {
    console.log(
      JSON.stringify({
        ...stagedRelease,
        installed: false,
        started: false,
        reason: error instanceof Error ? error.message : "Local installation failed",
      }),
    );
  }

  console.error(error instanceof Error ? error.message : "Local installation failed");
  process.exitCode = 1;
});
