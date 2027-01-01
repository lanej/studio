import { test, expect } from "bun:test";
import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Check } from "typebox/value";
import { record } from "../src/api/codec.js";
import { ReviewRevisionSchema } from "../src/publication/review-model.js";

const entry = resolve("src/cli.ts");
const config = { schemaVersion: 1, template: ".github/pull_request_template.md" };

function cli(root: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [process.execPath, entry, "--cwd", root, "--state", join(root, "state"), ...args],
    {
      env: { ...process.env, OCTO_MANAGER_AGENT: "1" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function git(root: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Publisher Pilot",
      "-c",
      "user.email=publisher@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }

  return result.stdout.toString().trim();
}

function response(root: string, ...args: string[]): Record<string, unknown> {
  const result = cli(root, ...args);
  expect(result.code, result.stderr).toBe(0);
  return record(JSON.parse(result.stdout));
}

test("the publication directory migrates explicitly without substituting a default contract", async () => {
  const root = await mkdtemp("/tmp/publisher-migration-");
  try {
    git(root, "init", "-q");
    await mkdir(join(root, ".github"));
    await writeFile(join(root, config.template), "<!-- octo:describe-change -->\n");
    await mkdir(join(root, ".octo"));
    await writeFile(
      join(root, ".octo", "pr-contract.json"),
      JSON.stringify({
        ...config,
        title: { prefixes: ["docs:"] },
      }),
    );
    for (const args of [
      ["pr", "init"],
      ["pr", "validate", "--title", "fix: sample", "--body", "Sample"],
    ]) {
      const result = cli(root, ...args);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("legacy_contract");
      expect(result.stderr).toContain(".publisher");
    }
    expect(await Bun.file(join(root, ".publisher/pr-contract.json")).exists()).toBe(false);
    await rename(join(root, ".octo"), join(root, ".publisher"));
    expect(
      cli(root, "pr", "validate", "--title", "fix: sample", "--body", "Sample").stderr,
    ).toContain("title_prefix");
    expect(response(root, "pr", "validate", "--title", "docs: sample", "--body", "Sample")).toEqual(
      { valid: true },
    );
    await mkdir(join(root, ".octo"));
    await writeFile(join(root, ".octo", "notes.md"), "Independent repository notes");
    await rm(join(root, ".publisher"), { recursive: true });
    expect(response(root, "pr", "init")).toMatchObject({
      ready: true,
      contract: ".publisher/pr-contract.json",
    });
    expect(await Bun.file(join(root, ".octo", "notes.md")).text()).toBe(
      "Independent repository notes",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("review plans bind evidence and policy to Git, independently of diff size", async () => {
  const root = await mkdtemp("/tmp/publisher-review-plan-");
  try {
    git(root, "init", "-q");
    await mkdir(join(root, ".publisher"));
    await mkdir(join(root, "storage"));
    await writeFile(
      join(root, ".publisher/pr-contract.json"),
      JSON.stringify({
        ...config,
        review: [
          {
            id: "reader-recovery",
            impact: "consumer_contract",
            pathPrefix: "storage",
            minimum: "consequential",
            evidence: ["compatibility", "recovery"],
          },
        ],
      }),
    );
    await writeFile(join(root, "storage/reader.ts"), "export const receiptVersion = 1;\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base policy");
    const base = git(root, "rev-parse", "HEAD");
    const args = ["pr", "plan", "--base", base];
    expect(response(root, ...args)["kind"]).toBe("no_change");

    const file = join(root, "assessment.json");

    async function assessment(findings: unknown[]) {
      const packet = response(root, ...args);
      const revision = packet["revision"];
      if (!Check(ReviewRevisionSchema, revision)) {
        throw new Error("Expected pinned review revision");
      }

      await writeFile(file, JSON.stringify({ revision, findings }));
    }

    const local = {
      id: "scaffold",
      impact: "behavior",
      status: "observed",
      reach: "local",
      consequence: "Adds a generated example with no caller.",
      sources: [{ side: "after", path: "generated.ts", line: 1 }],
    };
    for (const rows of [1, 500]) {
      await writeFile(
        join(root, "generated.ts"),
        Array.from({ length: rows }, (_, i) => "// generated " + String(i)).join("\n") + "\n",
      );
      git(root, "add", "generated.ts");
      git(root, "commit", "-qm", "scaffold");
      await assessment([local]);
      expect(response(root, ...args, "--assessment", file)).toMatchObject({
        kind: "review_plan",
        level: "brief",
        proseFirst: true,
        evidenceNeeded: [],
        unresolved: [],
      });
    }

    await assessment([
      { ...local, sources: [{ side: "before", path: "storage/reader.ts", line: 1 }] },
    ]);
    expect(cli(root, ...args, "--assessment", file).stderr).toContain("review_source");

    await writeFile(join(root, "storage/reader.ts"), "export const receiptVersion = 2;\n");
    git(root, "add", "storage/reader.ts");
    git(root, "commit", "-qm", "change the reader version");
    expect(cli(root, ...args, "--assessment", file).stderr).toContain("review_stale");
    const breaking = {
      id: "reader",
      impact: "consumer_contract",
      status: "observed",
      reach: "cross_boundary",
      consequence: "Changes which receipt version another process can read.",
      sources: [
        { side: "before", path: "storage/reader.ts", line: 1 },
        { side: "after", path: "storage/reader.ts", line: 1 },
      ],
    };
    await assessment([breaking]);
    expect(response(root, ...args, "--assessment", file)).toMatchObject({
      level: "consequential",
      reasons: [
        { finding: "reader", rule: "builtin.cross_boundary_impact", level: "substantial" },
        { finding: "reader", rule: "repository.reader-recovery", level: "consequential" },
      ],
      evidenceNeeded: [
        { kind: "compatibility", findings: ["reader"] },
        { kind: "recovery", findings: ["reader"] },
      ],
    });

    await writeFile(join(root, ".publisher/pr-contract.json"), JSON.stringify(config));
    git(root, "add", ".publisher/pr-contract.json");
    git(root, "commit", "-qm", "remove head-only rules");
    await assessment([breaking]);
    expect(response(root, ...args, "--assessment", file)["level"]).toBe("consequential");

    await assessment([
      { ...breaking, sources: [{ side: "before", path: "generated.ts", line: 1 }] },
    ]);
    expect(cli(root, ...args, "--assessment", file).stderr).toContain("review_source");
    await assessment([
      { ...breaking, sources: [{ side: "after", path: "storage/reader.ts", line: 2 }] },
    ]);
    expect(cli(root, ...args, "--assessment", file).stderr).toContain("review_source");

    const original = git(root, "rev-parse", "HEAD:storage/reader.ts");
    await writeFile(
      join(root, "replacement.ts"),
      "export const receiptVersion = 2;\n// substituted line\n",
    );
    const replacement = git(root, "hash-object", "-w", "replacement.ts");
    git(root, "replace", original, replacement);
    expect(cli(root, ...args, "--assessment", file).stderr).toContain("review_source");
    git(root, "replace", "-d", original);

    await assessment([
      {
        id: "possible-reader",
        impact: "consumer_contract",
        status: "inferred",
        consequence: "A previous reader might reject version 2.",
        question: "Can the previous reader decode this version?",
        sources: breaking.sources,
      },
    ]);
    expect(response(root, ...args, "--assessment", file)).toMatchObject({
      level: "consequential",
      status: "provisional",
      evidenceNeeded: [
        { kind: "compatibility", findings: ["possible-reader"] },
        { kind: "recovery", findings: ["possible-reader"] },
      ],
    });

    await assessment([
      { ...breaking, reach: "local", question: "Who still reads these receipts?" },
    ]);
    expect(response(root, ...args, "--assessment", file)).toMatchObject({
      status: "assessed",
      unresolved: [{ finding: "reader", question: "Who still reads these receipts?" }],
      verification: { citations: "checked_against_git", claimsAndCoverage: "caller_assessed" },
    });

    await assessment([
      {
        id: "unknown",
        impact: "durable_state",
        status: "unknown",
        question: "Can the prior decoder read new records?",
        sources: [],
      },
    ]);
    expect(response(root, ...args, "--assessment", file)).toMatchObject({
      level: "focused",
      status: "provisional",
      evidenceNeeded: [],
      unresolved: [{ finding: "unknown", question: "Can the prior decoder read new records?" }],
    });
    expect(await Bun.file(join(root, "state/jobs.sqlite")).exists()).toBe(false);
    expect(await Bun.file(join(root, "state/publications")).exists()).toBe(false);

    git(root, "update-index", "--add", "--cacheinfo", `160000,${base},vendor/child`);
    git(root, "commit", "-qm", "add a gitlink");
    const beforeGitlinkUpdate = git(root, "rev-parse", "HEAD");
    git(root, "update-index", "--cacheinfo", `160000,${beforeGitlinkUpdate},vendor/child`);
    git(root, "commit", "-qm", "advance the gitlink");
    git(root, "config", "diff.ignoreSubmodules", "all");
    expect(response(root, "pr", "plan", "--base", beforeGitlinkUpdate)).toMatchObject({
      kind: "review_briefing",
      changedPaths: ["vendor/child"],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
