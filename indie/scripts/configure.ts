import { dlopen, FFIType } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { defaultConfigPaths } from "../config/paths.ts";

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJson(path: string): unknown {
  return lstatSync(path, { throwIfNoEntry: false }) === undefined ? {} : JSON.parse(readFileSync(path, "utf8"));
}

function atomicJson(path: string, value: unknown): void {
  const temporary = join(dirname(path), `.studio-${randomUUID()}`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    const mode = statSync(path, { throwIfNoEntry: false })?.mode;
    if (mode !== undefined) fchmodSync(fd, mode & 0o777);
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(temporary, path);
  } finally {
    closeSync(fd);
    rmSync(temporary, { force: true });
  }
}

function withConfigureLock(agent: string, operation: () => void): void {
  const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  try {
    const fd = openSync(
      join(agent, ".studio-configure.lock"),
      constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      // Closing this descriptor releases the same flock used by older Studio releases.
      const lockExclusive = 2;
      if (libc.symbols.flock(fd, lockExclusive) !== 0)
        throw new Error("Could not lock the Pi settings for configuration");
      operation();
    } finally {
      closeSync(fd);
    }
  } finally {
    libc.close();
  }
}

function installDefaultConfig(root: string): void {
  if (process.env["STUDIO_CONFIG"] !== undefined) return;
  const { directory, toml, json } = defaultConfigPaths();
  if ([toml, json].some((path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined)) return;

  const contents = readFileSync(join(root, "config.example.toml"));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.studio-config-${randomUUID()}`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, contents);
    if (lstatSync(json, { throwIfNoEntry: false }) !== undefined) return;
    linkSync(temporary, toml);
  } catch (error) {
    if (!object(error) || error["code"] !== "EEXIST") throw error;
  } finally {
    closeSync(fd);
    rmSync(temporary, { force: true });
  }
}

function configure(packagePath: string, agent: string): void {
  const root = realpathSync(packagePath);
  if (
    statSync(join(root, "node_modules/@earendil-works/pi-coding-agent/package.json"), {
      throwIfNoEntry: false,
    })?.isFile() !== true
  )
    throw new Error("Install dependencies with bun install --frozen-lockfile --ignore-scripts first.");
  const bun = Bun.which("bun");
  if (bun === null)
    throw new Error("Studio requires Bun on PATH. Install a version satisfying package.json engines.bun.");
  const run = (script: string) => {
    const result = spawnSync(
      bun,
      ["--no-env-file", `--config=${join(root, "resources/bunfig.toml")}`, join(root, "scripts", script)],
      { stdio: "inherit" },
    );
    if (result.status !== 0) throw new Error(`Studio ${script} failed`, { cause: result.error ?? result.signal });
  };
  run("runtime.mjs");
  mkdirSync(agent, { recursive: true });

  withConfigureLock(agent, () => {
    const settings = join(agent, "settings.json");
    const registration = join(agent, "studio-package.json");
    if ([settings, registration].some((path) => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true))
      throw new Error("Preserving linked Pi settings or registration. Configure its source explicitly.");
    const value = readJson(settings);
    if (!object(value)) throw new Error("Pi settings must be an object. Existing file preserved.");
    const packages = "packages" in value ? value["packages"] : [];
    if (!Array.isArray(packages)) throw new Error("Pi packages must be an array. Existing file preserved.");
    const record = readJson(registration);
    if (!object(record)) throw new Error("Invalid Studio registration. Existing settings preserved.");
    const managed = "packages" in record ? record["packages"] : "package" in record ? [record["package"]] : [];
    if (!Array.isArray(managed) || !managed.every((path): path is string => typeof path === "string"))
      throw new Error("Invalid Studio registration. Existing settings preserved.");

    const theme = join(root, "resources/theme.json");
    if (statSync(theme, { throwIfNoEntry: false })?.isFile() !== true)
      throw new Error("The installed Studio theme is missing.");
    const link = join(agent, "themes/dotfiles.json");
    const prior = lstatSync(link, { throwIfNoEntry: false });
    const priorTarget = prior?.isSymbolicLink() === true ? readlinkSync(link) : undefined;
    const owned = new Set([...managed, root]);
    if (priorTarget !== undefined) {
      const destination = resolve(dirname(link), priorTarget);
      const target =
        statSync(destination, { throwIfNoEntry: false }) === undefined ? destination : realpathSync(destination);
      const ownerThemes = [...owned].map((item) => join(item, "resources/theme.json"));
      if (!ownerThemes.includes(target))
        throw new Error("Preserving the existing dotfiles.json theme link. Configure its source explicitly.");
    } else if (prior !== undefined) {
      throw new Error("Preserving the local dotfiles.json theme. Configure its source explicitly.");
    }

    run("prepare-delegation.mjs");
    installDefaultConfig(root);
    // Retain both sides until settings commit so a retry can remove only Studio registrations.
    atomicJson(registration, { packages: [...owned] });
    mkdirSync(dirname(link), { recursive: true });
    const linkTheme = (target: string) => {
      const temporary = join(dirname(link), `.studio-theme-${randomUUID()}`);
      symlinkSync(target, temporary);
      try {
        renameSync(temporary, link);
      } finally {
        rmSync(temporary, { force: true });
      }
    };
    const retainedPackages: unknown[] = packages;
    value["packages"] = [...retainedPackages.filter((item) => typeof item !== "string" || !owned.has(item)), root];
    // Sage Midnight is the default for new installs; preserve any existing Pi theme selection.
    if (!("theme" in value)) value["theme"] = "sage-midnight";
    if (!("quietStartup" in value)) value["quietStartup"] = true;
    linkTheme(theme);
    try {
      atomicJson(settings, value);
    } catch (error) {
      if (priorTarget === undefined) rmSync(link);
      else linkTheme(priorTarget);
      throw error;
    }
  });
  console.log("Registered Studio.");
}

try {
  const packagePath = process.argv[2];
  if (packagePath === undefined) throw new Error("Usage: bun scripts/configure.ts PACKAGE [PI_AGENT_DIRECTORY]");
  configure(packagePath, process.env["PI_CODING_AGENT_DIR"] ?? process.argv[3] ?? join(homedir(), ".pi/agent"));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
