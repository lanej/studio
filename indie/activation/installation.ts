import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { dlopen, FFIType } from "bun:ffi";
import { z } from "zod";

export function lockStudioPackageReplacement(lib: string): () => void {
  const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  try {
    const fd = openSync(
      join(lib, ".studio-package-use.lock"),
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    const exclusiveNonblocking = 2 | 4;
    if (libc.symbols.flock(fd, exclusiveNonblocking) !== 0) {
      closeSync(fd);
      throw new Error(
        "The Studio package is in use. Stop Producer and wait for its runtime to settle before upgrading.",
      );
    }

    return () => {
      closeSync(fd);
    };
  } finally {
    libc.close();
  }
}

const installation = z.object({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  platform: z.enum(["darwin", "linux", "win32"]),
  arch: z.enum(["arm64", "x64"]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  files: z.array(z.string()),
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

export function legacyInstallations(directory: string): string[] {
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (info === undefined) {
    return [];
  }

  if (!info.isDirectory()) {
    throw new Error(`Preserving unexpected legacy Studio directory: ${directory}`);
  }

  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) {
      return [];
    }

    const path = join(directory, entry.name);
    try {
      const manifest = join(path, "installation.json");
      const info = lstatSync(manifest);
      if (!info.isFile() || info.size > 4 * 1024 * 1024) {
        return [];
      }

      const parsed = installation.safeParse(JSON.parse(readFileSync(manifest, "utf8")));
      if (!parsed.success) {
        return [];
      }

      const record = parsed.data;
      if (entry.name !== `${record.fingerprint}-${record.platform}-${record.arch}`) {
        return [];
      }

      return [realpathSync(path)];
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
  if (uid === undefined) {
    throw new Error("Process ownership is unavailable.");
  }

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
      if (
        pid === undefined ||
        owner === undefined ||
        started === undefined ||
        command === undefined
      ) {
        throw new Error("Process inventory is incomplete.");
      }

      return Number(owner) === uid
        ? [{ pid: Number(pid), started: normalizeStart(started), command }]
        : [];
    });
}

function privateFile(path: string): z.infer<typeof runtimeRecord> {
  const info = lstatSync(path);
  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0 ||
    info.size > 4 * 1024 * 1024
  ) {
    throw new Error("Studio activation record is not private and owned.");
  }

  return runtimeRecord.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function requireIdleInstallation(paths: string[], directory: string): void {
  if (paths.length === 0) {
    return;
  }

  const processes = liveProcesses();
  const active = (pid: number): never => {
    throw new Error(`Close Studio process ${String(pid)} before replacing its installation.`);
  };
  const identified = new Set<number>();
  for (const instance of processes) {
    if (paths.some((path) => instance.command.includes(`${path}/`))) {
      active(instance.pid);
    }

    const producer =
      /(?:^|\s)--config=(\/.*?)\/bunfig\.toml\s+(?:--preload=\1\/scripts\/indie-package-use\.ts\s+)?\1\/cli\.ts\s+serve(?:\s|$)/u.exec(
        instance.command,
      )?.[1];
    if (producer === undefined) {
      continue;
    }

    let bound: string;
    try {
      bound = realpathSync(join(producer, "node_modules/@lanej/indie"));
    } catch (error) {
      if (absent(error)) {
        continue;
      }

      throw error;
    }
    if (paths.includes(bound)) {
      active(instance.pid);
    }
  }
  const info = lstatSync(directory, { throwIfNoEntry: false });
  if (
    info !== undefined &&
    (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)
  ) {
    throw new Error("Studio activation directory is not private and owned.");
  }

  const records =
    info === undefined ? [] : readdirSync(directory).filter((entry) => entry.endsWith(".json"));
  for (const name of records) {
    let record: z.infer<typeof runtimeRecord>;
    try {
      record = privateFile(join(directory, name));
    } catch (error) {
      if (absent(error)) {
        continue;
      }

      throw error;
    }
    const instance = processes.find((candidate) => candidate.pid === record.process.pid);
    const path = record.loaded_release;
    if (
      instance === undefined ||
      instance.started !== normalizeStart(record.process.start_identity)
    ) {
      continue;
    }

    if (path === undefined || !isAbsolute(path)) {
      continue;
    }

    if (paths.includes(path)) {
      active(instance.pid);
    }

    identified.add(instance.pid);
  }
  for (const { pid, command } of processes) {
    if (
      !identified.has(pid) &&
      /(?:pi-coding-agent|scripts\/pi(?:\s|$)|(?:^|\/)pi(?:\s|$))/u.test(command)
    ) {
      throw new Error(
        `Close Pi process ${String(pid)} before upgrading. Its loaded Studio package is unknown.`,
      );
    }
  }
}
