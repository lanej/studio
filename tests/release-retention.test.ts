import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { pruneReleases, releaseKeep, releasesToRemove, type InstalledRelease } from "../activation/releases.ts";

const release = (path: string, installedAt: number): InstalledRelease => ({ path, installedAt });
const paths = (releases: readonly InstalledRelease[]): string[] => releases.map((item) => item.path).sort();

await test("release retention defaults to three and accepts positive integer overrides", () => {
  assert.equal(releaseKeep(undefined), 3);
  assert.equal(releaseKeep("1"), 1);
  assert.equal(releaseKeep("12"), 12);
  for (const value of ["", "0", "-1", "1.5", "three", "3days", "1e2", "Infinity", "9007199254740992"])
    assert.throws(() => releaseKeep(value), /STUDIO_RELEASES_KEEP/u, value);
});

await test("retention uses installation chronology and preserves the current build within the quota", () => {
  const releases = [release("old-current", 1), release("newest", 5), release("older", 2), release("recent", 4)];
  const before = [...releases];
  assert.deepEqual(paths(releasesToRemove(releases, "old-current", 3, new Set())), ["older"]);
  assert.deepEqual(paths(releasesToRemove(releases, "old-current", 1, new Set())), ["newest", "older", "recent"]);
  assert.deepEqual(releases, before, "planning does not mutate the supplied inventory");
});

await test("in-use older builds are retained in addition to the normal release quota", () => {
  const releases = [release("active-old", 1), release("unused-old", 2), release("previous", 3), release("current", 4)];
  assert.deepEqual(paths(releasesToRemove(releases, "current", 2, new Set(["active-old"]))), ["unused-old"]);
  assert.deepEqual(paths(releasesToRemove(releases, "current", 2, new Set())), ["active-old", "unused-old"]);
  assert.deepEqual(paths(releasesToRemove(releases, "current", 20, new Set())), []);
});

await test("equal installation times have deterministic path ordering", () => {
  const releases = [release("c", 1), release("b", 1), release("a", 1), release("current", 2)];
  assert.deepEqual(paths(releasesToRemove(releases, "current", 2, new Set())), ["b", "c"]);
  assert.deepEqual(paths(releasesToRemove([...releases].reverse(), "current", 2, new Set())), ["b", "c"]);
});

interface Store {
  root: string;
  directory: string;
  activation: string;
  build: (index: number, legacy?: boolean, target?: { platform: string; arch: string }) => string;
}

function withStore(run: (store: Store) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio release retention-")));
  const directory = join(root, "releases");
  const activation = join(root, "activation");
  mkdirSync(directory);
  mkdirSync(activation, { mode: 0o700 });
  try {
    run({
      root,
      directory,
      activation,
      build(index, legacy = false, target = { platform: process.platform, arch: process.arch }) {
        const fingerprint = index.toString(16).padStart(64, "0");
        const path = join(directory, `${fingerprint}-${target.platform}-${target.arch}`);
        mkdirSync(path);
        writeFileSync(join(path, "cli.ts"), "export {};\n");
        const installedAt = new Date(Date.UTC(2026, 0, index));
        const manifest = join(path, "installation.json");
        writeFileSync(
          manifest,
          JSON.stringify({
            minimum: ">=1.4.5",
            revision: null,
            fingerprint,
            platform: target.platform,
            arch: target.arch,
            files: ["cli.ts"],
            sha256: "a".repeat(64),
            ...(legacy ? {} : { installed_at: installedAt.toISOString() }),
          }),
        );
        utimesSync(manifest, installedAt, installedAt);
        return path;
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function currentProcessStart(): string {
  return execFileSync("ps", ["-p", String(process.pid), "-o", "lstart="], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  }).trim();
}

function writeRuntimeRecord(activation: string, started: string, loadedRelease?: string): void {
  writeFileSync(
    join(activation, "runtime.json"),
    JSON.stringify({
      schema_version: 1,
      process: { pid: process.pid, start_identity: started, native_id: "test", owner_verified: true },
      ...(loadedRelease === undefined ? {} : { loaded_release: loadedRelease }),
    }),
    { mode: 0o600 },
  );
}

await test("pruning removes only recognized releases and uses legacy installation time", () => {
  withStore(({ root, directory, activation, build }) => {
    const oldest = build(1, true);
    const previous = build(2, true);
    const current = build(3);
    const fourth = build(4);
    const foreign = join(directory, "user-backup");
    const stage = join(directory, ".stage-unfinished");
    const malformed = join(directory, `${"b".repeat(64)}-${process.platform}-${process.arch}`);
    const outside = join(root, "outside");
    const linked = join(directory, `${"c".repeat(64)}-${process.platform}-${process.arch}`);
    for (const path of [foreign, stage, malformed, outside]) mkdirSync(path);
    writeFileSync(join(malformed, "installation.json"), "{broken");
    writeFileSync(join(outside, "preserved.txt"), "user-owned\n");
    symlinkSync(outside, linked, "dir");

    const result = pruneReleases(directory, current, 3, activation);
    assert.deepEqual(result.removed, [basename(oldest)]);
    assert.equal(result.retained, 3);
    assert.equal(existsSync(oldest), false);
    for (const path of [previous, current, fourth, foreign, stage, malformed, linked]) assert.ok(existsSync(path));
    assert.equal(readFileSync(join(outside, "preserved.txt"), "utf8"), "user-owned\n");
  });
});

await test("live runtime evidence protects an old build while stale process identity releases it", () => {
  withStore(({ directory, activation, build }) => {
    const active = build(1);
    const previous = build(2);
    const current = build(3);
    writeRuntimeRecord(activation, currentProcessStart(), active);

    assert.deepEqual(pruneReleases(directory, current, 2, activation), { removed: [], retained: 3 });
    assert.ok(existsSync(active));

    writeRuntimeRecord(activation, "not-this-process-incarnation", active);
    const pruned = pruneReleases(directory, current, 2, activation);
    assert.deepEqual(pruned.removed, [basename(active)]);
    assert.equal(pruned.retained, 2);
    assert.equal(existsSync(active), false);
    assert.ok(existsSync(previous));
    assert.ok(existsSync(current));
  });
});

await test("releases for other supported platforms and architectures share the retention quota", () => {
  withStore(({ directory, activation, build }) => {
    const mac = build(1, false, { platform: "darwin", arch: "arm64" });
    const linux = build(2, false, { platform: "linux", arch: "x64" });
    const windows = build(3, false, { platform: "win32", arch: "arm64" });
    const current = build(4);
    const result = pruneReleases(directory, current, 2, activation);
    assert.deepEqual(result.removed.sort(), [basename(mac), basename(linux)].sort());
    assert.equal(result.retained, 2);
    assert.equal(existsSync(mac), false);
    assert.equal(existsSync(linux), false);
    assert.ok(existsSync(windows));
    assert.ok(existsSync(current));
  });
});

await test("a live legacy runtime with an unknown release defers cleanup before deletion", () => {
  withStore(({ directory, activation, build }) => {
    const old = build(1);
    const current = build(2);
    writeRuntimeRecord(activation, currentProcessStart());
    assert.throws(() => pruneReleases(directory, current, 1, activation));
    assert.ok(existsSync(old));
    assert.ok(existsSync(current));
  });
});

await test("a known Pi host in argv does not establish its loaded Studio package", () => {
  withStore(({ root, directory, activation, build }) => {
    const loaded = build(1);
    const host = build(2);
    const current = build(3);
    const probe = join(root, "probe.ts");
    const module = fileURLToPath(new URL("../activation/releases.ts", import.meta.url));
    writeFileSync(
      probe,
      `import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pruneReleases } from ${JSON.stringify(module)};
const directory = process.env.STUDIO_RETENTION_TEST_RELEASES;
const activation = process.env.STUDIO_RETENTION_TEST_ACTIVATION;
const current = process.env.STUDIO_RETENTION_TEST_CURRENT;
if (process.env.STUDIO_RETENTION_TEST_RECORD === "1") {
  const started = execFileSync("ps", ["-p", String(process.pid), "-o", "lstart="], {
    encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  }).trim();
  writeFileSync(join(activation, "legacy.json"), JSON.stringify({
    schema_version: 1, process: { pid: process.pid, start_identity: started },
  }), { mode: 0o600 });
}
assert.throws(() => pruneReleases(directory, current, 1, activation), /has no (?:release path|known Studio release)/u);
`,
    );
    for (const record of ["1", "0"]) {
      rmSync(join(activation, "legacy.json"), { force: true });
      execFileSync(
        process.execPath,
        ["--no-env-file", probe, join(host, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js")],
        {
          timeout: 10_000,
          env: {
            ...process.env,
            STUDIO_RETENTION_TEST_RELEASES: directory,
            STUDIO_RETENTION_TEST_ACTIVATION: activation,
            STUDIO_RETENTION_TEST_CURRENT: current,
            STUDIO_RETENTION_TEST_RECORD: record,
          },
        },
      );
      for (const path of [loaded, host, current]) assert.ok(existsSync(path));
    }
  });
});
