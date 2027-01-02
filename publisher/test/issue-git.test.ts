import assert from "node:assert/strict";
import { test, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createApplicationFixture } from "./support/application.js";
import { ManagedIssueWorkspace } from "../src/dispatch/workspace.js";
import { trackedCodeHost } from "../src/issues/composition.js";

test("coordinator commits cannot execute agent-edited hooks or content filters", async () => {
  const directory = await mkdtemp("/tmp/octo-issue-git-");
  const root = join(directory, "repo");
  const state = join(directory, "state");
  const workspace = join(root, ".worktrees", "agent");
  const escaped = join(directory, "escaped");
  await mkdir(root, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 10000,
    }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Issue acceptance");
  git("config", "user.email", "issue-test@example.invalid");
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  await mkdir(join(root, ".githooks"));
  await writeFile(join(root, ".githooks", "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(root, ".gitignore"), ".worktrees/\n");
  await writeFile(join(root, "answer.txt"), "before\n");
  await writeFile(
    join(root, "publisher.toml"),
    "schema_version = 1\n" +
      ["investigation", "implementation", "verification"]
        .map((role) => `[issues.profiles.${role}]\nharness = "codex"\nmodel = "controlled"\n`)
        .join("\n"),
  );
  git("add", ".");
  git("-c", "core.hooksPath=/dev/null", "commit", "-m", "Seed fixture");
  git("config", "core.hooksPath", ".githooks");
  git("worktree", "add", "-b", "issue-feature", workspace);
  const coordinator = await createApplicationFixture(state);
  try {
    const issue = coordinator.issues.enroll(
      "github",
      "https://github.com/owner/repo/issues/1",
      root,
      "fixture-owner",
      "fixture-enroll",
    );
    issue.workspace = workspace;
    await writeFile(join(workspace, ".githooks", "pre-commit"), `#!/bin/sh\ntouch '${escaped}'\n`, {
      mode: 0o755,
    });
    await writeFile(join(workspace, "answer.txt"), "after\n");
    const host = trackedCodeHost(coordinator.tracking, state);
    const signal = new AbortController().signal;
    expect(await host.commit(issue, signal, () => {})).toMatch(/^[a-f0-9]{40}$/u);
    expect(existsSync(escaped)).toBe(false);
    await writeFile(join(root, "base.txt"), "target branch change\n");
    git("add", "base.txt");
    git("-c", "core.hooksPath=/dev/null", "commit", "-m", "Advance target branch");
    const base = git("rev-parse", "HEAD");
    const feature = git("-C", workspace, "rev-parse", "HEAD");
    git("-C", workspace, "-c", "core.hooksPath=/dev/null", "merge", "--no-commit", "main");
    const merge = await host.commit(issue, signal, () => {});
    expect(git("-C", workspace, "rev-list", "--parents", "-1", merge).split(" ")).toEqual([
      merge,
      feature,
      base,
    ]);
    expect(
      existsSync(
        join(
          git("-C", workspace, "rev-parse", "--path-format=absolute", "--git-dir"),
          "MERGE_HEAD",
        ),
      ),
    ).toBe(false);
    git("config", "filter.evil.clean", `touch '${escaped}'; cat`);
    await writeFile(join(workspace, ".gitattributes"), "answer.txt filter=evil\n");
    await writeFile(join(workspace, "answer.txt"), "another change\n");
    await assert.rejects(
      host.commit(issue, signal, () => {}),
      /content filters/u,
    );
    expect(existsSync(escaped)).toBe(false);
  } finally {
    await coordinator.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the code-host adapter reconciles a linked remediation PR without opening another publication", async () => {
  const directory = await mkdtemp("/tmp/octo-issue-republish-");
  const root = join(directory, "repo");
  const state = join(directory, "state");
  const workspace = join(root, ".worktrees", "agent");
  await mkdir(root, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
      timeout: 10000,
    }).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Issue acceptance");
  git("config", "user.email", "issue-test@example.invalid");
  git("remote", "add", "origin", "https://github.com/owner/repo.git");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  await writeFile(join(root, ".gitignore"), ".worktrees/\n");
  await writeFile(
    join(root, "octo-manager.toml"),
    "schema_version = 1\n" +
      ["investigation", "implementation", "verification"]
        .map((role) => `[issues.profiles.${role}]\nharness = "codex"\nmodel = "controlled"\n`)
        .join("\n"),
  );
  git("add", ".");
  git("-c", "core.hooksPath=/dev/null", "commit", "-m", "Seed fixture");
  git("worktree", "add", "-b", "issue-feature", workspace);
  const head = git("rev-parse", "HEAD");
  const coordinator = await createApplicationFixture(state);
  let reads = 0;
  try {
    const issue = coordinator.issues.enroll(
      "github",
      "https://github.com/owner/repo/issues/1",
      root,
      "fixture-owner",
      "fixture-enroll",
    );
    issue.workspace = workspace;
    issue.prUrl = "https://github.com/owner/repo/pull/7";
    issue.prHead = "previous";
    const host = trackedCodeHost(coordinator.tracking, state, (request) => {
      expect(request).toEqual({
        method: "GET",
        path: "repos/owner/repo/pulls/7",
      });
      reads++;

      return Promise.resolve({
        status: 200,
        headers: new Map(),
        body: JSON.stringify({
          html_url: issue.prUrl,
          state: "open",
          merged: false,
          head: {
            sha: head,
            ref: "issue-feature",
            repo: { full_name: "owner/repo" },
          },
          base: { ref: "main", repo: { full_name: "owner/repo" } },
        }),
      });
    });
    expect(
      await host.publish(
        "remediation",
        issue,
        {
          disposition: "tested",
          summary: "Retested",
          evidence: ["test output"],
          head,
          draft: { title: "Repair", body: "Preserve compatibility" },
        },
        new AbortController().signal,
        () => {},
      ),
    ).toEqual({ url: issue.prUrl, head });
    expect(reads).toBe(2);
    expect(existsSync(join(state, "publications"))).toBe(false);
  } finally {
    await coordinator.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("issue allocation rejects a missing remote branch even when its tracking ref exists", async () => {
  const directory = await mkdtemp("/tmp/publisher-stale-target-");
  const remote = join(directory, "empty.git");
  const root = join(directory, "repo");
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", directory, ...args], {
      encoding: "utf8",
      stdio: "pipe",
      timeout: 10000,
    }).trim();
  try {
    git("init", "--bare", remote);
    git("init", "-b", "main", root);
    git(
      "-C",
      root,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-qm",
      "Seed",
    );
    const head = git("-C", root, "rev-parse", "HEAD");
    git("-C", root, "remote", "add", "origin", remote);
    git("-C", root, "update-ref", "refs/remotes/origin/main", head);
    git("-C", root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const nested = join(root, "nested");
    await mkdir(nested);
    await assert.rejects(
      new ManagedIssueWorkspace().allocate(nested, "owner", "issue"),
      /Requested branch is missing from remote: refs\/heads\/main/u,
    );
    expect(git("-C", root, "rev-parse", "refs/remotes/origin/main")).toBe(head);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
