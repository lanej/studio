import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { z } from "zod";

export interface InstalledRelease {
  path: string;
  installedAt: number;
}

export function releaseKeep(value: string | undefined): number {
  if (value === undefined) return 3;
  const keep = Number(value);
  if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(keep))
    throw new Error("STUDIO_RELEASES_KEEP must be a positive integer (default: 3).");
  return keep;
}

/** The selected release occupies one slot; live older releases are extra. */
export function releasesToRemove(
  releases: readonly InstalledRelease[],
  current: string,
  keep: number,
  inUse: ReadonlySet<string>,
): InstalledRelease[] {
  if (!Number.isSafeInteger(keep) || keep < 1) throw new Error("Release retention must be a positive integer.");
  const newest = [...releases].sort((a, b) => {
    const age = b.installedAt - a.installedAt;
    return age !== 0 ? age : a.path.localeCompare(b.path);
  });
  const retained = new Set([current]);
  for (const release of newest) {
    if (retained.size >= keep) break;
    retained.add(release.path);
  }
  return newest.filter((release) => !retained.has(release.path) && !inUse.has(release.path));
}

const installation = z.object({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  platform: z.enum(["darwin", "linux", "win32"]),
  arch: z.enum(["arm64", "x64"]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  files: z.array(z.string()),
  installed_at: z.iso.datetime().optional(),
});
const runtimeRecord = z.object({
  schema_version: z.literal(1),
  process: z.object({ pid: z.number().int().positive(), start_identity: z.string().min(1) }),
  loaded_release: z.string().min(1).optional(),
});
const fileError = z.object({ code: z.string() });
function absent(error: unknown): boolean {
  const parsed = fileError.safeParse(error);
  return parsed.success && parsed.data.code === "ENOENT";
}

function installedReleases(directory: string): InstalledRelease[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) return [];
    const path = join(directory, entry.name);
    try {
      const manifest = join(path, "installation.json");
      const info = lstatSync(manifest);
      if (!info.isFile() || info.size > 4 * 1024 * 1024) return [];
      const parsed = installation.safeParse(JSON.parse(readFileSync(manifest, "utf8")));
      if (!parsed.success) return [];
      const record = parsed.data;
      if (entry.name !== `${record.fingerprint}-${record.platform}-${record.arch}`) return [];
      return [
        { path, installedAt: record.installed_at === undefined ? info.mtimeMs : Date.parse(record.installed_at) },
      ];
    } catch {
      return []; // Staging, foreign or damaged entries are not owned release candidates.
    }
  });
}

interface LiveProcess {
  pid: number;
  started: string;
  command: string;
}
const normalizeStart = (value: string): string => value.trim().replace(/\s+/gu, " ");
function liveProcesses(): LiveProcess[] {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("Process ownership is unavailable.");
  const listing = execFileSync("ps", ["-axww", "-o", "pid=,uid=,lstart=,args="], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    timeout: 2000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return listing
    .trim()
    .split("\n")
    .flatMap((line) => {
      // macOS can print the nobody UID as -2. Keep the row parseable before filtering to our UID.
      const match = /^\s*(\d+)\s+(-?\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/u.exec(line);
      const [, pid, owner, started, command] = match ?? [];
      if (pid === undefined || owner === undefined || started === undefined || command === undefined)
        throw new Error("Process inventory is incomplete.");
      return Number(owner) === uid ? [{ pid: Number(pid), started: normalizeStart(started), command }] : [];
    });
}

function privateFile(path: string): z.infer<typeof runtimeRecord> {
  const info = lstatSync(path);
  if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 4 * 1024 * 1024)
    throw new Error("Studio activation record is not private and owned.");
  return runtimeRecord.parse(JSON.parse(readFileSync(path, "utf8")));
}

function releasesInUse(releases: readonly InstalledRelease[], directory: string): Set<string> {
  const processes = liveProcesses();
  const inUse = new Set<string>();
  const identified = new Set<number>();
  for (const instance of processes) {
    for (const release of releases) {
      if (instance.command.includes(`${release.path}/`)) {
        inUse.add(release.path);
      }
    }
  }
  let records: string[] = [];
  try {
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
      throw new Error("Studio activation directory is not private and owned.");
    records = readdirSync(directory).filter((name) => name.endsWith(".json"));
  } catch (error) {
    if (!absent(error)) throw error;
  }
  for (const name of records) {
    let record: z.infer<typeof runtimeRecord>;
    try {
      record = privateFile(join(directory, name));
    } catch (error) {
      if (absent(error)) continue; // A session may remove its record while exiting.
      throw error;
    }
    const instance = processes.find((candidate) => candidate.pid === record.process.pid);
    if (instance === undefined || instance.started !== normalizeStart(record.process.start_identity)) continue;
    // A Pi host path in argv does not establish the Studio package loaded from settings.
    if (record.loaded_release === undefined)
      throw new Error(`Running Studio process ${String(instance.pid)} has no release path.`);
    if (!isAbsolute(record.loaded_release)) throw new Error("Running Studio release path is not absolute.");
    inUse.add(realpathSync(record.loaded_release));
    identified.add(instance.pid);
  }
  for (const instance of processes) {
    if (
      !identified.has(instance.pid) &&
      /(?:pi-coding-agent|scripts\/pi(?:\s|$)|(?:^|\/)pi(?:\s|$))/u.test(instance.command)
    )
      throw new Error(`Running Pi process ${String(instance.pid)} has no known Studio release.`);
  }
  return inUse;
}

/** Called only after a successful launcher switch, while holding install.lock. */
export function pruneReleases(
  directory: string,
  current: string,
  keep: number,
  activationDirectory: string,
): { removed: string[]; retained: number } {
  const releases = installedReleases(realpathSync(directory));
  const selected = realpathSync(current);
  if (!releases.some((release) => release.path === selected))
    throw new Error("Selected release is not a recognized installation.");
  if (releases.length <= keep) return { removed: [], retained: releases.length };
  const inUse = releasesInUse(releases, activationDirectory);
  const obsolete = releasesToRemove(releases, selected, keep, inUse);
  const removed: string[] = [];
  for (const release of obsolete) {
    // A new native host may have started since the previous deletion.
    if (releasesInUse(releases, activationDirectory).has(release.path)) continue;
    rmSync(release.path, { recursive: true });
    removed.push(basename(release.path));
  }
  return { removed, retained: releases.length - removed.length };
}
