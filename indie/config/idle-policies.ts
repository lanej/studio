import { dlopen, FFIType } from "bun:ffi";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "smol-toml";
import { z } from "zod";
import { configSchema, type StudioConfig } from "../config.ts";

export type IdlePolicy = "idleCompaction" | "idleTrim";
const object = z.record(z.string(), z.unknown());

/** Change only the requested TOML value, retaining comments, formatting and every other key.
 * Validate each candidate against the parsed document, including when a multiline string looks like a key.
 */
function editToml(source: string, policy: IdlePolicy, enabled: boolean, expected: unknown): string {
  const value = String(enabled);
  const normalized: unknown = JSON.parse(JSON.stringify(expected));
  const candidates = function* () {
    for (const match of source.matchAll(/\b(?:true|false)\b/gu)) {
      yield source.slice(0, match.index) + value + source.slice(match.index + match[0].length);
    }
    const newline = source.includes("\r\n") ? "\r\n" : "\n";
    for (const match of source.matchAll(/^\s*\[[^\r\n]+\][^\r\n]*(?:\r?\n|$)/gmu)) {
      const end = match.index + match[0].length;
      yield source.slice(0, end) +
        (match[0].endsWith("\n") ? "" : newline) +
        "enabled = " +
        value +
        newline +
        source.slice(end);
    }
    for (const match of source.matchAll(/=\s*\{/gu)) {
      const end = match.index + match[0].length;
      const comma = /^\s*\}/u.test(source.slice(end)) ? "" : ",";
      yield source.slice(0, end) + " enabled = " + value + comma + source.slice(end);
    }
    yield policy + ".enabled = " + value + newline + source;
    yield source +
      (source.endsWith("\n") || source === "" ? "" : newline) +
      newline +
      "[" +
      policy +
      "]" +
      newline +
      "enabled = " +
      value +
      newline;
  };
  for (const candidate of candidates()) {
    try {
      if (isDeepStrictEqual(JSON.parse(JSON.stringify(parse(candidate))), normalized)) return candidate;
    } catch {
      // Other syntactic forms may work; never rewrite an unsupported document destructively.
    }
  }
  throw new Error(
    "Could not edit " + policy + ".enabled without altering other TOML settings. Edit the configuration manually.",
  );
}

/** Serialize cooperating menu writers and atomically replace the selected file, preserving symlinks. */
export function persistIdlePolicy(path: string, policy: IdlePolicy, enabled: boolean): StudioConfig {
  const toml = extname(path) === ".toml";
  const target = lstatSync(path, { throwIfNoEntry: false }) === undefined ? resolve(path) : realpathSync(path);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  });
  try {
    const lock = openSync(target + ".lock", constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      if (libc.symbols.flock(lock, 2 | 4) !== 0) throw new Error("Studio configuration is being edited; try again.");
      const info = statSync(target, { throwIfNoEntry: false });
      if (info !== undefined && !info.isFile()) throw new Error("Studio configuration is not a regular file.");
      const source = info === undefined ? (toml ? "" : "{}") : readFileSync(target, "utf8");
      const raw = object.parse(toml ? parse(source) : JSON.parse(source));
      configSchema.parse(raw);
      const section = object.parse(raw[policy] ?? {});
      if (section["enabled"] === enabled) return configSchema.parse(raw);
      const next = { ...raw, [policy]: { ...section, enabled } };
      const effective = configSchema.parse(next);
      const contents = toml ? editToml(source, policy, enabled, next) : JSON.stringify(next, null, 2) + "\n";
      const temporary = join(dirname(target), ".studio-config-" + randomUUID());
      const fd = openSync(temporary, "wx", 0o600);
      try {
        if (info !== undefined) fchmodSync(fd, info.mode & 0o777);
        writeFileSync(fd, contents);
        fsyncSync(fd);
        renameSync(temporary, target);
      } finally {
        closeSync(fd);
        rmSync(temporary, { force: true });
      }
      return effective;
    } finally {
      closeSync(lock);
    }
  } finally {
    libc.close();
  }
}
