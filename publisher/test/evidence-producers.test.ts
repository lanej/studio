import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { initialize } from "../src/publication/contract.js";
import { initializeReviewDefaults } from "../src/publication/evidence-defaults.js";
import {
  EvidenceManifestSchema,
  parseEvidenceManifest,
  renderEvidenceManifest,
  type EvidenceManifest,
  type EvidenceContext,
} from "../src/publication/evidence-producers/manifest.js";
import { evidenceTables } from "../src/publication/evidence-producers/operation.js";
import { reviewPlan } from "../src/publication/review-planning.js";
import { checkReviewDescription } from "../src/publication/review-description.js";
import { parseReviewIntakeContract, reviewIntakePath } from "../src/publication/review-policy.js";
import comparisonFixture from "./fixtures/viewrule-comparison/comparison.json" with { type: "json" };
import reportFixture from "./fixtures/viewrule-comparison/after/report.json" with { type: "json" };

const fixture = fileURLToPath(new URL("./fixtures/viewrule-comparison", import.meta.url));
const commit = (root: string, ...args: string[]) => {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }

  return result.stdout.toString().trim();
};

async function json(file: string, value: unknown) {
  await writeFile(file, JSON.stringify(value) + "\n");
}

async function setup(root: string) {
  commit(root, "init", "-q");
  await mkdir(join(root, "src"));
  await mkdir(join(root, "bench"));
  await json(join(root, "package.json"), { dependencies: { "react-dom": "*" } });
  await writeFile(join(root, "src/ui.tsx"), "export const x = 1;\n");
  await writeFile(join(root, "bench/run.ts"), "export const x = 1;\n");
  commit(root, "add", ".");
  commit(root, "commit", "-qm", "initial");
  initialize(root);
  expect(initializeReviewDefaults(root, true).status).toBe("created");
  commit(root, "add", reviewIntakePath);
  commit(root, "commit", "-qm", "policy");
  const base = commit(root, "rev-parse", "HEAD");
  await writeFile(join(root, "src/ui.tsx"), "export const x = 2;\n");
  await writeFile(join(root, "bench/run.ts"), "export const x = 2;\n");
  commit(root, "add", "src", "bench");
  commit(root, "commit", "-qm", "change");
  const briefing = await reviewPlan(root, base, "HEAD");
  if (briefing.kind !== "review_briefing") {
    throw new Error("Expected briefing");
  }

  expect(briefing.evidenceContracts.map(({ id }) => id)).toEqual(["web-ui", "performance"]);
  return { base, briefing };
}

function run(root: string, base: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
      "pr",
      "evidence",
      "--cwd",
      root,
      "--base",
      base,
      ...args,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, OCTO_MANAGER_AGENT: "0", PUBLISHER_AGENT: "0" },
    },
  );

  return {
    exit: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

const references = {
  "before/capture-1.png": "https://example.com/before-desktop.png",
  "after/capture-1.png": "https://example.com/after-desktop.png",
  "before/capture-2.png": "https://example.com/before-mobile.png",
  "after/capture-2.png": "https://example.com/after-mobile.png",
};
const producerSource = (input: string) => ({ producer: "viewrule", input });

test("versioned evidence manifest schema matches the shipped producer contract", async () => {
  const raw: unknown = JSON.parse(
    await readFile(new URL("../schemas/evidence-manifest.v1.schema.json", import.meta.url), "utf8"),
  );
  expect(raw).toEqual(EvidenceManifestSchema);
});

test("generic evidence preserves typed booleans and links and escapes literal Markdown", () => {
  const revision = {
    base: "a".repeat(40),
    diffBase: "a".repeat(40),
    head: "b".repeat(40),
    policyDigest: "c".repeat(64),
  };
  const context: EvidenceContext = {
    revision,
    evidenceContracts: [
      {
        id: "checks",
        matchedPaths: ["src/check.ts"],
        omittedPaths: 0,
        tables: [
          {
            id: "result",
            fields: [
              { name: "Test", type: "text" },
              { name: "Passed", type: "boolean", equals: true },
              { name: "Log", type: "link" },
            ],
          },
        ],
        require: "result",
      },
    ],
  };
  const manifest = parseEvidenceManifest({
    schemaVersion: 1,
    revision,
    producer: "test-runner",
    tables: [
      {
        contractId: "checks",
        tableId: "result",
        rows: [
          {
            Test: "literal | [test] <tag> & value",
            Passed: true,
            Log: { label: "test result [full]", url: "https://example.com/test(log)?a=1&b=2" },
          },
        ],
      },
    ],
  });
  const result = renderEvidenceManifest(context, manifest);
  expect(result.complete).toBe(true);
  expect(result.markdown).toContain(
    "literal &#124; &#91;test&#93; &#60;tag&#62; &#38; value | true",
  );
  expect(result.markdown).toContain(
    "[test result &#91;full&#93;](<https://example.com/test(log)?a=1&b=2>)",
  );
  const table = manifest.tables[0];
  const row = table?.rows[0];
  if (table === undefined || row === undefined) {
    throw new Error("Missing manifest");
  }

  const withPass = (Passed: string | boolean) => ({
    ...manifest,
    tables: [{ ...table, rows: [{ ...row, Passed }] }],
  });
  expect(() => renderEvidenceManifest(context, withPass("true"))).toThrow("typed boolean");
  expect(() => renderEvidenceManifest(context, withPass(false))).toThrow("Passed: true");
});

test("Viewrule comparison and generic performance producer compose into the actual assessed PR description", async () => {
  const root = await mkdtemp("/tmp/publisher-producer-");
  try {
    const { base, briefing } = await setup(root);
    const input = join(root, "viewrule.json");
    await json(input, {
      revision: briefing.revision,
      comparison: join(fixture, "comparison.json"),
      contractId: "web-ui",
      tableId: "comparison",
      page: "Orders",
      references,
    });
    const view = evidenceTables(briefing, producerSource(input));
    expect(view).toMatchObject({
      kind: "evidence_tables",
      provenance: "caller_asserted",
      complete: false,
      satisfiedContracts: ["web-ui"],
      remainingContracts: [{ id: "performance", require: "benchmark" }],
      manifest: {
        producer: "viewrule",
        sources: [
          { name: "Viewrule saved comparison" },
          { name: "Viewrule before report", reportedStatus: "pass" },
          { name: "Viewrule after report", reportedStatus: "pass" },
        ],
      },
    });
    expect(view.manifest.tables[0]?.rows.map(({ Viewport }) => Viewport)).toEqual([
      "desktop",
      "mobile",
    ]);
    expect(view.markdown).toContain(
      "![Screenshot: Orders desktop before](<https://example.com/before-desktop.png>)",
    );
    const cli = run(root, base, "--producer", "viewrule", "--producer-input", input);
    expect(cli.exit, cli.stdout + cli.stderr).toBe(0);
    const fromCLI: unknown = JSON.parse(cli.stdout);
    expect(fromCLI).toEqual(view);

    const performance: EvidenceManifest = {
      schemaVersion: 1,
      revision: briefing.revision,
      producer: "benchmark-runner",
      tables: [
        {
          contractId: "performance",
          tableId: "benchmark",
          rows: [
            {
              Workload: "100 requests",
              Metric: "p95",
              Unit: "ms",
              Before: 20,
              After: 15,
              Environment: "Linux x64",
              Reproduce: "bun bench/run.ts | grep `p95`",
            },
          ],
        },
      ],
    };
    const manifestFile = join(root, "performance.json");
    await json(manifestFile, performance);
    const perf = evidenceTables(briefing, { manifest: manifestFile });
    expect(perf.satisfiedContracts).toEqual(["performance"]);
    expect(perf.remainingContracts).toEqual([{ id: "web-ui", require: "comparison" }]);
    expect(perf.markdown).toContain("100 requests");
    const cliPerf = run(root, base, "--manifest", manifestFile);
    expect(cliPerf.exit, cliPerf.stdout + cliPerf.stderr).toBe(0);
    const parsed: unknown = JSON.parse(cliPerf.stdout);
    expect(parsed).toEqual(perf);
    const assessment = join(root, "assessment.json");
    await json(assessment, {
      revision: briefing.revision,
      findings: [
        {
          id: "ui",
          status: "observed",
          impact: "visual",
          reach: "local",
          consequence: "Updates the orders interface.",
          sources: [{ side: "after", path: "src/ui.tsx", line: 1 }],
        },
      ],
    });
    const plan = await reviewPlan(root, base, "HEAD", assessment);
    if (plan.kind !== "review_plan") {
      throw new Error("Expected review plan");
    }

    const body = [
      "The orders interface is updated with lower processing latency.",
      view.markdown,
      perf.markdown,
    ].join("\n\n");
    expect(checkReviewDescription(plan, body).errors).toEqual([]);
    expect(checkReviewDescription(plan, view.markdown).valid).toBe(false);
    expect(
      checkReviewDescription(
        plan,
        ["The orders interface is updated with lower processing latency.", view.markdown].join(
          "\n\n",
        ),
      ).valid,
    ).toBe(false);

    const combined = {
      ...view.manifest,
      tables: [...view.manifest.tables, ...perf.manifest.tables],
    };
    expect(renderEvidenceManifest(briefing, combined)).toMatchObject({
      complete: true,
      remainingContracts: [],
    });
    const stale = {
      ...performance,
      revision: { ...briefing.revision, policyDigest: "0".repeat(64) },
    };
    expect(() => renderEvidenceManifest(briefing, stale)).toThrow("policyDigest");
    expect(() =>
      renderEvidenceManifest(briefing, {
        ...combined,
        tables: [...combined.tables, ...view.manifest.tables],
      }),
    ).toThrow("each evidence table once");
    const table = view.manifest.tables[0];
    if (table === undefined) {
      throw new Error("Expected web table");
    }

    const desktop = table.rows[0];
    if (desktop === undefined) {
      throw new Error("Expected desktop row");
    }

    expect(() =>
      renderEvidenceManifest(briefing, {
        ...view.manifest,
        tables: [{ ...table, rows: [desktop, desktop] }],
      }),
    ).toThrow('Viewport="mobile"');
    expect(() =>
      renderEvidenceManifest(briefing, {
        ...view.manifest,
        tables: [{ ...table, contractId: "untriggered" }],
      }),
    ).toThrow("No triggered evidence table");
    expect(() =>
      renderEvidenceManifest(briefing, {
        ...view.manifest,
        tables: [{ ...table, rows: [{ ...desktop, Extra: true }] }],
      }),
    ).toThrow("exactly the declared fields");
    expect(() =>
      renderEvidenceManifest(briefing, {
        ...view.manifest,
        tables: [{ ...table, rows: [{ ...desktop, State: "line\n<!-- injected -->" }] }],
      }),
    ).toThrow("single-line");
    expect(() =>
      renderEvidenceManifest(briefing, {
        ...view.manifest,
        tables: [
          {
            ...table,
            rows: [
              {
                ...desktop,
                Before: { url: "https://secret@example.com/one.png", label: "unsafe image" },
              },
            ],
          },
        ],
      }),
    ).toThrow("HTTPS URL");
    expect(() => parseEvidenceManifest({ ...performance, schemaVersion: 2 })).toThrow("version 1");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Viewrule adapter rejects stale, missing, tampered and failing evidence without reading outside the bundle", async () => {
  const root = await mkdtemp("/tmp/publisher-viewrule-producer-");
  try {
    const { base, briefing } = await setup(root);
    const bundle = join(root, "comparison");
    await cp(fixture, bundle, { recursive: true });
    const comparison = join(bundle, "comparison.json");
    const input = join(root, "input.json");
    const request = {
      revision: briefing.revision,
      comparison,
      contractId: "web-ui",
      tableId: "comparison",
      page: "Orders",
      references,
    };
    await json(input, request);
    const produce = () => evidenceTables(briefing, producerSource(input));
    expect(produce().satisfiedContracts).toEqual(["web-ui"]);
    await json(input, { ...request, revision: { ...briefing.revision, head: "a".repeat(40) } });
    expect(produce).toThrow("revision head");
    const missing: Partial<typeof references> = { ...references };
    delete missing["after/capture-2.png"];
    await json(input, { ...request, references: missing });
    expect(produce).toThrow("after/capture-2.png");
    await json(input, request);
    const damaged = structuredClone(comparisonFixture);
    const mobile = damaged.states[1];
    if (mobile === undefined) {
      throw new Error("Missing fixture");
    }

    mobile.comparable = false;
    // An empty reasons array in the fixture is inferred as never[]; replace the state with a gap.
    await json(comparison, {
      ...damaged,
      states: [damaged.states[0], { ...mobile, reasons: ["Different dimensions"] }],
    });
    expect(produce).toThrow("Different dimensions");
    await json(comparison, { ...comparisonFixture, states: comparisonFixture.states.slice(0, 1) });
    expect(produce).toThrow("missing viewport mobile");
    await cp(join(fixture, "comparison.json"), comparison);
    const capture = join(bundle, "after/capture-2.png");
    await writeFile(capture, "tampered");
    expect(produce).toThrow("digest or PNG dimensions");
    await rm(capture);
    await symlink(join(fixture, "after/capture-2.png"), capture);
    expect(produce).toThrow("no symlinks");
    await rm(capture);
    await cp(join(fixture, "after/capture-2.png"), capture);

    const report = join(bundle, "after/report.json");
    const stalePages = reportFixture.pages.map((page) => ({
      ...page,
      evidence: { kind: "reused", createdAt: "2027-01-01T11:59:00.000Z" },
    }));
    await json(report, { ...reportFixture, pages: stalePages });
    const staleDigest = createHash("sha256")
      .update(await readFile(report))
      .digest("hex");
    await json(comparison, {
      ...comparisonFixture,
      after: { ...comparisonFixture.after, sha256: staleDigest },
      artifacts: comparisonFixture.artifacts.map((entry) =>
        entry.file === "after/report.json" ? { ...entry, sha256: staleDigest } : entry,
      ),
    });
    expect(produce).toThrow("predates the baseline");
    await cp(join(fixture, "comparison.json"), comparison);
    await json(report, {
      ...reportFixture,
      status: "fail",
      summary: { ...reportFixture.summary, errors: 1 },
    });
    expect(produce).toThrow("report does not match");
    const digest = createHash("sha256")
      .update(await readFile(report))
      .digest("hex");
    await json(comparison, {
      ...comparisonFixture,
      after: { ...comparisonFixture.after, sha256: digest },
      artifacts: comparisonFixture.artifacts.map((entry) =>
        entry.file === "after/report.json" ? { ...entry, sha256: digest } : entry,
      ),
    });
    expect(produce).toThrow("failing review");
    const failed = run(root, base, "--producer", "viewrule", "--producer-input", input);
    expect(failed.exit).toBe(1);
    expect(failed.stdout + failed.stderr).toContain("failing review");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("personal evidence uses private worktree policy and local Viewrule captures without upstream authority", async () => {
  const root = await mkdtemp("/tmp/publisher-personal-evidence-");
  try {
    const { base, briefing } = await setup(root);
    const before = commit(root, "status", "--porcelain");
    const { personalEvidencePath } = await import("../src/publication/evidence-defaults.js");
    const { personalEvidencePlan } = await import("../src/publication/personal-evidence.js");
    const seeded = initializeReviewDefaults(root, true, "personal");
    expect(seeded.status).toBe("created");
    expect(initializeReviewDefaults(root, true, "personal").status).toBe("preserved");
    expect(initializeReviewDefaults(root, false, "personal").status).toBe("disabled");
    expect(commit(root, "status", "--porcelain")).toBe(before);
    const policyPath = personalEvidencePath(root);
    expect(policyPath).toBe(join(await realpath(root), ".git", "publisher-personal-evidence.json"));
    const plan = await personalEvidencePlan(root, base, "HEAD");
    expect(plan.revision.policyDigest).not.toBe(briefing.revision.policyDigest);
    expect(plan.policyProvenance.target.revision).toEqual(briefing.revision);
    expect(plan.evidenceContracts.map(({ id }) => id)).toEqual(["web-ui", "performance"]);
    expect(run(root, base, "--personal", "--require-complete").exit).not.toBe(0);
    expect(run(root, "HEAD", "--personal", "--require-complete").exit).toBe(0);
    const input = join(root, ".git", "viewrule.json");
    await json(input, {
      revision: plan.revision,
      comparison: join(fixture, "comparison.json"),
      contractId: "web-ui",
      tableId: "comparison",
      page: comparisonFixture.states[0]?.page,
    });
    const result = evidenceTables(plan, producerSource(input));
    expect(result.satisfiedContracts).toEqual(["web-ui"]);
    expect(result.complete).toBe(false);
    expect(result.markdown).toBe("");
    const performance: EvidenceManifest = {
      schemaVersion: 1,
      revision: plan.revision,
      producer: "benchmark-runner",
      tables: [
        {
          contractId: "performance",
          tableId: "benchmark",
          rows: [
            {
              Workload: "100 requests",
              Metric: "p95",
              Unit: "ms",
              Before: 20,
              After: 15,
              Environment: "Linux x64",
              Reproduce: "bun bench/run.ts | grep `p95`",
            },
          ],
        },
      ],
    };
    const completeManifest = {
      ...result.manifest,
      tables: [...result.manifest.tables, ...performance.tables],
    };
    const manifestFile = join(root, ".git", "personal-manifest.json");
    await json(manifestFile, completeManifest);
    expect(
      run(root, base, "--personal", "--require-complete", "--manifest", manifestFile).exit,
    ).toBe(0);

    expect(JSON.stringify(result.manifest)).toContain("file://");
    expect(
      run(
        root,
        base,
        "--personal",
        "--require-complete",
        "--producer",
        "viewrule",
        "--producer-input",
        input,
      ).exit,
    ).not.toBe(0);
    expect(() => renderEvidenceManifest(briefing, result.manifest)).toThrow("revision");
    expect(() =>
      renderEvidenceManifest(briefing, { ...result.manifest, revision: briefing.revision }),
    ).toThrow("HTTPS");
    await writeFile(policyPath, (await readFile(policyPath, "utf8")) + "\n");
    const updated = await personalEvidencePlan(root, base, "HEAD");
    expect(updated.revision.policyDigest).not.toBe(plan.revision.policyDigest);
    expect(() => renderEvidenceManifest(updated, result.manifest)).toThrow("revision");
    expect(await reviewPlan(root, base, "HEAD")).toEqual(briefing);
    const policy = parseReviewIntakeContract(await readFile(policyPath, "utf8"));
    await json(policyPath, { ...policy, evidenceContracts: [] });
    expect(run(root, base, "--personal", "--require-complete").exit).toBe(0);
    await writeFile(policyPath, "invalid");
    expect(initializeReviewDefaults(root, true, "personal").status).toBe("unavailable");
    expect(await readFile(policyPath, "utf8")).toBe("invalid");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("evidence-only init works without a publication contract and isolates linked worktrees", async () => {
  const root = await mkdtemp("/tmp/publisher-personal-worktree-");
  try {
    const primary = join(root, "primary");
    const linked = join(root, "linked");
    await mkdir(primary);
    commit(primary, "init", "-q");
    commit(primary, "commit", "--allow-empty", "-qm", "initial");
    const { personalEvidencePath } = await import("../src/publication/evidence-defaults.js");
    const runInit = (scope: string) =>
      Bun.spawnSync([
        process.execPath,
        fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
        "pr",
        "evidence-init",
        "--scope",
        scope,
        "--cwd",
        primary,
        "--json",
      ]);
    expect(runInit("personal").exitCode).toBe(0);
    expect(commit(primary, "status", "--porcelain")).toBe("");
    commit(primary, "worktree", "add", "-qb", "linked", linked);
    expect(initializeReviewDefaults(linked, true, "personal").status).toBe("created");
    expect(personalEvidencePath(primary)).not.toBe(personalEvidencePath(linked));
    expect(commit(linked, "status", "--porcelain")).toBe("");
    expect(runInit("repository").exitCode).toBe(0);
    expect(commit(primary, "status", "--porcelain")).toBe("?? .publisher/");
    const separate = join(root, "separate");
    await mkdir(separate);
    commit(separate, "init", "--separate-git-dir=" + join(separate, "metadata"));
    expect(() => personalEvidencePath(separate)).toThrow("trackable");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
