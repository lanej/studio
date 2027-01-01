import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { researchWorkspace } from "../discovery/research-workspace.ts";

await test("each Morris discovery gets a stable private scratch directory outside tracked source", async () => {
  const root = await mkdtemp(join(tmpdir(), "indie-socrates-"));
  try {
    const a = randomUUID();
    const b = randomUUID();
    const first = researchWorkspace(a, root);
    const second = researchWorkspace(b, root);
    assert.notEqual(first, second);
    assert.equal(researchWorkspace(a, root), first);
    assert.equal((await lstat(first)).mode & 0o077, 0);
    assert.equal((await lstat(join(root, "research"))).mode & 0o077, 0);
    await writeFile(join(first, "probe.ts"), "console.log(7);\n");
    assert.equal(await readFile(join(first, "probe.ts"), "utf8"), "console.log(7);\n");
    const result = await promisify(execFile)(process.execPath, ["probe.ts"], {
      cwd: first,
      timeout: 3_000,
    });
    assert.equal(result.stdout.trim(), "7", "a real Bun probe runs from private scratch");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test("a project-local Studio state directory cannot become a research write surface", async () => {
  const project = await mkdtemp(join(tmpdir(), "indie-project-"));
  try {
    assert.throws(() => researchWorkspace(randomUUID(), project, project), /outside the project/u);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

await test("invalid IDs cannot escape or create a scratch directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "indie-socrates-"));
  try {
    assert.throws(() => researchWorkspace("../outside", root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

await test("symlinked or publicly readable scratch areas are refused", async () => {
  const root = await mkdtemp(join(tmpdir(), "indie-socrates-"));
  const external = await mkdtemp(join(tmpdir(), "indie-socrates-other-"));
  try {
    const id = randomUUID();
    await symlink(external, join(root, "research"));
    assert.throws(() => researchWorkspace(id, root), /research directory is not private/u);
    await assert.rejects(lstat(join(external, id)), { code: "ENOENT" });
    await rm(join(root, "research"));
    const scratch = researchWorkspace(id, root);
    await chmod(scratch, 0o755);
    assert.throws(() => researchWorkspace(id, root), /research directory is not private/u);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(external, { recursive: true, force: true });
  }
});
