import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import {
  describeRefinement,
  listChanges,
  observeRefinement,
  readOpenSpec,
  reviewOpenSpec,
  toggleOpenSpecTask,
} from "../openspec/cli.ts";

function fixture() {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "studio-openspec-")));
  const change = "native-example";
  const changeDir = join(project, "openspec", "changes", change);
  mkdirSync(changeDir, { recursive: true });
  const sourcePath = join(changeDir, "tasks.md");
  const proposal = join(changeDir, "proposal.md");
  writeFileSync(proposal, "# Why\nNative interoperability.\n");
  writeFileSync(sourcePath, "# Tasks\n- [ ] 1.1 Implement native read\n- [ ] 1.2 Verify result\n");
  const binding = { project, change };
  const root = { path: project, source: "nearest" };
  const reply = (cwd: string, args: string[]): string => {
    assert.equal(cwd, project);
    assert(args.includes("--json"));
    if (args[0] === "list") {
      return JSON.stringify({ root, changes: [{ name: change }] });
    }

    if (args[0] === "status") {
      return JSON.stringify({ root, changeName: change, isPlanningComplete: true });
    }

    if (args[0] === "validate") {
      return JSON.stringify({ root, items: [{ id: change, valid: true }] });
    }

    assert.deepEqual(args.slice(0, 4), ["instructions", "apply", "--change", change]);
    // Fixture response models the upstream 2.4.1 apply response. Production
    // never reads task text or generates native task IDs.
    const lines = readFileSync(sourcePath, "utf8").split("\n");
    const tasks = [2, 3].map((line, index) => ({
      id: String(index + 1),
      sourcePath,
      line,
      description: lines[line - 1]?.slice(6) ?? "",
      done: lines[line - 1]?.startsWith("- [x]") ?? false,
    }));
    const complete = tasks.filter((task) => task.done).length;

    return JSON.stringify({
      root,
      changeName: change,
      changeDir,
      contextFiles: { tasks: [sourcePath], proposal: [proposal] },
      progress: { total: tasks.length, complete, remaining: tasks.length - complete },
      tasks,
      state: complete === tasks.length ? "all_done" : "ready",
      instruction: "Implement the remaining native tasks",
    });
  };

  return {
    project,
    binding,
    sourcePath,
    proposal,
    run: (cwd: string, args: string[]) => Promise.resolve(reply(cwd, args)),
    root,
    dispose: () => {
      rmSync(project, { recursive: true, force: true });
    },
  };
}

await test("native observations, toggles and approval use the same repository artifacts", async () => {
  const f = fixture();
  try {
    assert.deepEqual(await listChanges(f.binding, f.run), [f.binding.change]);
    const initial = await readOpenSpec(f.binding, f.run);
    assert.deepEqual(initial.apply.progress, { total: 2, complete: 0, remaining: 2 });
    const approved = await reviewOpenSpec(f.binding, f.run);
    const token = initial.tokens["1"];
    assert(token !== undefined);
    await toggleOpenSpecTask(f.binding, "1", token, f.run);
    assert.deepEqual((await readOpenSpec(f.binding, f.run)).apply.progress, {
      total: 2,
      complete: 1,
      remaining: 1,
    });
    assert.equal((await reviewOpenSpec(f.binding, f.run)).digest, approved.digest);
    await assert.rejects(toggleOpenSpecTask(f.binding, "1", token, f.run), /Task changed/u);
    const current = await readOpenSpec(f.binding, f.run);
    const reopen = current.tokens["1"];
    assert(reopen !== undefined);
    await toggleOpenSpecTask(f.binding, "1", reopen, f.run);
    assert.equal((await readOpenSpec(f.binding, f.run)).apply.progress.complete, 0);
    writeFileSync(f.proposal, "# Why\nChanged scope.\n");
    assert.notEqual((await reviewOpenSpec(f.binding, f.run)).digest, approved.digest);
  } finally {
    f.dispose();
  }
});

await test("native root mismatch, missing task evidence and validation failure fail closed", async () => {
  const f = fixture();
  try {
    const wrongRoot = () =>
      Promise.resolve(
        JSON.stringify({ root: { ...f.root, source: "global_default" }, changes: [] }),
      );
    await assert.rejects(listChanges(f.binding, wrongRoot), /different root/u);
    const partial = async (cwd: string, args: string[]) => {
      const result = z.looseObject({}).parse(JSON.parse(await f.run(cwd, args)));
      return JSON.stringify({ ...result, progress: { total: 3, complete: 0, remaining: 3 } });
    };
    await assert.rejects(readOpenSpec(f.binding, partial), /counts disagree/u);
    const invalid = async (cwd: string, args: string[]) => {
      if (args[0] === "validate") {
        return JSON.stringify({ root: f.root, items: [{ id: f.binding.change, valid: false }] });
      }

      return f.run(cwd, args);
    };
    await assert.rejects(reviewOpenSpec(f.binding, invalid), /validation did not accept/u);
  } finally {
    f.dispose();
  }
});

await test("refinement observations identify edited and removed artifacts and surface a missing baseline", async () => {
  const f = fixture();
  try {
    const first = await observeRefinement(f.binding, f.run);
    const prior = { discovery: "fixture", artifacts: first.artifacts };
    assert.match(describeRefinement(first), /No prior artifact baseline/u);
    assert.doesNotMatch(describeRefinement(first, prior), /changes since last observation/u);
    writeFileSync(f.sourcePath, "- [ ] 1.1 Use current operator wording\n");
    rmSync(f.proposal);
    const withoutProposal = async (cwd: string, args: string[]) => {
      const result = z.looseObject({}).parse(JSON.parse(await f.run(cwd, args)));
      return JSON.stringify({ ...result, contextFiles: { tasks: [f.sourcePath] } });
    };
    await assert.rejects(observeRefinement(f.binding, f.run), /ENOENT/u);
    const current = await observeRefinement(f.binding, withoutProposal);
    const status = describeRefinement(current, prior);
    assert.notEqual(current.revision, first.revision);
    assert.match(status, /"changed":\["openspec\/changes\/native-example\/tasks\.md"\]/u);
    assert.match(status, /"removed":\["openspec\/changes\/native-example\/proposal\.md"\]/u);
    assert.doesNotMatch(status, /current operator wording/u);
  } finally {
    f.dispose();
  }
});

await test("a modified or moved task cannot be toggled from a stale observation", async () => {
  const f = fixture();
  try {
    const token = (await readOpenSpec(f.binding, f.run)).tokens["1"];
    assert(token !== undefined);
    const replacement = "# Tasks\n- [ ] 1.1 Different task\n- [ ] 1.2 Verify result\n";
    writeFileSync(f.sourcePath, replacement);
    await assert.rejects(toggleOpenSpecTask(f.binding, "1", token, f.run), /Task changed/u);
    assert.equal(readFileSync(f.sourcePath, "utf8"), replacement);
  } finally {
    f.dispose();
  }
});

await test(
  "OpenSpec 2.4.1 native CLI round trip",
  { skip: process.env["STUDIO_OPENSPEC_NATIVE"] !== "1" },
  async () => {
    assert.equal(execFileSync("openspec", ["--version"], { encoding: "utf8" }).trim(), "2.4.1");
    const project = realpathSync(mkdtempSync(join(tmpdir(), "studio-openspec-native-")));
    try {
      const change = "native-refactor";
      const root = join(project, "openspec", "changes", change);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(project, "openspec", "config.yaml"), "schema: spec-driven\n");
      writeFileSync(
        join(root, ".openspec.yaml"),
        "schema: spec-driven\ncreated: 2026-12-17\nskip_specs: true\n",
      );
      writeFileSync(
        join(root, "proposal.md"),
        "# Proposal\n\n## Why\n\nReduce duplication.\n\n## What Changes\n\nConsolidate a helper.\n\n## Capabilities\n\n### New Capabilities\n\n### Modified Capabilities\n\n## Impact\n\nInternal only.\n",
      );
      writeFileSync(
        join(root, "design.md"),
        "# Design\n\nConsolidate the existing helper without changing behavior.\n",
      );
      writeFileSync(
        join(root, "tasks.md"),
        "# Tasks\n\n## 1. Refactor\n\n- [ ] 1.1 Consolidate the helper and run existing tests.\n",
      );
      const binding = { project, change };
      assert.deepEqual(await listChanges(binding), [change]);
      const native = await readOpenSpec(binding);
      assert.deepEqual(native.apply.progress, { total: 1, complete: 0, remaining: 1 });
      const reviewed = await reviewOpenSpec(binding);
      const first = native.apply.tasks[0];
      assert(first);
      const token = native.tokens[first.id];
      assert(token !== undefined);
      await toggleOpenSpecTask(binding, first.id, token);
      assert.deepEqual((await readOpenSpec(binding)).apply.progress, {
        total: 1,
        complete: 1,
        remaining: 0,
      });
      assert.equal((await reviewOpenSpec(binding)).digest, reviewed.digest);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  },
);
