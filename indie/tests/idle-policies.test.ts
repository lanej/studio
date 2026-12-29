import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { persistIdlePolicy } from "../config/idle-policies.ts";
import { loadConfig } from "../config.ts";
import { IdleSession, type IdleSessionHost } from "../sessions/idle.ts";

await test("menu persistence preserves comments, explicit overrides, and a symlinked configuration", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-policy-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const target = join(dir, "shared.toml");
  const path = join(dir, "studio.toml");
  const original =
    "# Keep this comment\n[idleCompaction]\nidleMs = 2000\nenabled = true # timer\n[idleTrim]\ncacheTtlMsByRoute = { 'fixture/tiny' = 3000 }\n";
  writeFileSync(target, original);
  symlinkSync(target, path);
  assert.equal(persistIdlePolicy(path, "idleCompaction", false).idleCompaction.enabled, false);
  assert.equal(readFileSync(target, "utf8"), original.replace("enabled = true", "enabled = false"));
  const effective = persistIdlePolicy(path, "idleTrim", false);
  assert.equal(effective.idleTrim.enabled, false);
  assert.equal(effective.idleCompaction.idleMs, 2000);
  assert.equal(effective.idleTrim.cacheTtlMsByRoute["fixture/tiny"], 3000);
  assert.match(readFileSync(path, "utf8"), /# Keep this comment/u);
  assert.deepEqual(await loadConfig(path), effective);
  assert.equal(persistIdlePolicy(path, "idleTrim", true).idleTrim.enabled, true);
  assert.equal((await loadConfig(path)).idleCompaction.enabled, false);
});

await test("first write and JSON compatibility preserve other policies and refuse malformed configuration", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "studio-policy-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const toml = join(dir, "new.toml");
  assert.equal(persistIdlePolicy(toml, "idleTrim", false).idleTrim.enabled, false);
  assert.equal((await loadConfig(toml)).idleCompaction.enabled, true);
  const json = join(dir, "legacy.json");
  writeFileSync(json, '{"idleTrim":{"cacheTtlMsByRoute":{"fixture/tiny":1000}},"idleCompaction":{"enabled":false}}');
  assert.equal(persistIdlePolicy(json, "idleTrim", false).idleTrim.enabled, false);
  assert.equal((await loadConfig(json)).idleTrim.cacheTtlMsByRoute["fixture/tiny"], 1000);
  assert.equal((await loadConfig(json)).idleCompaction.enabled, false);
  writeFileSync(toml, "[invalid");
  assert.throws(() => persistIdlePolicy(toml, "idleTrim", true));
  assert.equal(readFileSync(toml, "utf8"), "[invalid");
});

await test("idle compaction toggle cancels pending work and preserves history and child guards", () => {
  let callback: (() => void) | undefined;
  const pending = () => callback;
  let requests = 0;
  const snapshot = {
    sessionId: "s",
    branchId: "b",
    historyId: "message",
    settled: true,
    pendingInput: false,
    editorText: "",
    percent: 90,
  };
  const host: IdleSessionHost = {
    snapshot: () => snapshot,
    schedule: (next) => {
      callback = next;
      return () => {
        callback = undefined;
      };
    },
    recordAttempt: () => {},
    notify: (error) => {
      throw error;
    },
    compact: (callbacks) => {
      requests++;
      callbacks.complete();
    },
  };
  const idle = new IdleSession();
  const deadline = () => idle.compactAt;
  idle.initialize(host, 1000, 60, null, false);
  assert.equal(deadline(), undefined);
  idle.setEnabled(true);
  assert.notEqual(deadline(), undefined);
  const stale = pending();
  assert.ok(stale);
  idle.setEnabled(false);
  assert.equal(pending(), undefined);
  stale();
  assert.equal(requests, 0);
  idle.setEnabled(true);
  pending()?.();
  assert.equal(requests, 1);
  idle.setEnabled(false);
  idle.setEnabled(true);
  assert.equal(deadline(), undefined);
  snapshot.historyId = "next";
  idle.toolStart("delegate");
  idle.setEnabled(false);
  idle.setEnabled(true);
  assert.equal(deadline(), undefined);
  idle.stop();
});
