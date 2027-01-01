import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { initialize, contractPath } from "../src/publication/contract.js";
import { initializeReviewDefaults } from "../src/publication/evidence-defaults.js";
import { triggeredEvidenceContracts } from "../src/publication/evidence-paths.js";
import { defaultReviewPolicy } from "../src/publication/review-definition.js";
import { parseReviewIntakeContract, reviewIntakePath } from "../src/publication/review-policy.js";
import { reviewPlan } from "../src/publication/review-planning.js";
import { evidenceMarker } from "../src/publication/evidence-description.js";
import {
  renderEvidenceManifest,
  type EvidenceManifest,
} from "../src/publication/evidence-producers/manifest.js";
import { checkReviewDescription } from "../src/publication/review-description.js";
import { Check } from "typebox/value";
import { EvidenceContractSchema } from "../src/publication/evidence-definition.js";
import cookbook from "../src/publication/evidence-cookbook.json" with { type: "json" };

function git(root: string, ...args: string[]) {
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
    {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }

  return result.stdout.toString().trim();
}

async function write(root: string, path: string, text: string) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}

async function repo(files: Record<string, string>) {
  const root = await mkdtemp("/tmp/publisher-evidence-defaults-");
  git(root, "init", "-q");
  for (const [path, text] of Object.entries(files)) {
    await write(root, path, text);
  }
  git(root, "add", ".");
  git(root, "commit", "--allow-empty", "-qm", "initial");
  return root;
}

async function policy(root: string) {
  const raw = await readFile(join(root, reviewIntakePath), "utf8");
  const parsed = parseReviewIntakeContract(raw);
  if (parsed.schemaVersion !== 3) {
    throw new Error("Expected v3 policy");
  }

  return parsed;
}

function cli(root: string, ...args: string[]) {
  const response = Bun.spawnSync(
    [
      process.execPath,
      fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
      "pr",
      "init",
      "--cwd",
      root,
      ...args,
    ],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, OCTO_MANAGER_AGENT: "0" } },
  );
  if (response.exitCode !== 0) {
    throw new Error(response.stdout.toString() + response.stderr.toString());
  }

  const value: unknown = JSON.parse(response.stdout.toString());
  return value;
}

const webManifest = JSON.stringify({ dependencies: { "react-dom": "^19.0.0" } });
const terminalManifest = JSON.stringify({ dependencies: { "@opentui/core": "^0.9.0" } });

function affected(
  contracts: NonNullable<Awaited<ReturnType<typeof policy>>["evidenceContracts"]>,
  path: string,
) {
  return triggeredEvidenceContracts(contracts, [path]).map(({ id }) => id);
}

test("cookbook examples are complete declarative contracts matching the documented recipes", async () => {
  const markdown = await readFile(
    new URL("../docs/review-contract-cookbook.md", import.meta.url),
    "utf8",
  );
  const examples = [...markdown.matchAll(/```json\n([\s\S]*?)\n```/gu)].map((match) => {
    const example: unknown = JSON.parse(match[1] ?? "");
    if (!Check(EvidenceContractSchema, example)) {
      throw new Error("Invalid cookbook example");
    }

    return example;
  });
  const shipped: unknown = cookbook;
  expect(shipped).toEqual(examples);
  expect(examples.map(({ id }) => id)).toEqual([
    "web-ui",
    "terminal-ui",
    "performance",
    "migration",
    "api-compatibility",
    "infrastructure",
    "responsive-ui",
    "design-tokens",
    "authorization",
  ]);
  expect(
    parseReviewIntakeContract(
      JSON.stringify({ ...defaultReviewPolicy, evidenceContracts: examples }),
    ).schemaVersion,
  ).toBe(3);
});

test("indexed monorepo signals seed scoped executable policy and leave target-branch authority intact", async () => {
  const root = await repo({
    "package.json": webManifest,
    "apps/web/package.json": webManifest,
    "apps/web/src/components/button.tsx": "export const button = true;",
    "apps/web/src/components/button.css": "button {}",
    "apps/web/src/components/button.test.tsx": "// test",
    "apps/web/playwright.config.ts": "throw new Error('must not execute configuration');",
    "apps/terminal/package.json": terminalManifest,
    "apps/terminal/src/tui/app.tsx": "export const app = true;",
    "apps/terminal/src/service.ts": "export const service = true;",
    "apps/mixed/package.json": JSON.stringify({ dependencies: { "react-dom": "*", ink: "*" } }),
    "apps/mixed/src/shared.tsx": "// ambiguous",
    "apps/mixed/src/tui/app.tsx": "// terminal",
    "apps/mixed/src/web/app.tsx": "// browser",
    "go/go.mod":
      "module example.com/terminal\nrequire (\n github.com/charmbracelet/bubbletea v1.3.0\n)\n",
    "go/tui/view.go": "package tui",
    "rust/Cargo.toml": '[package]\nname="tui"\n[dependencies]\nratatui="0.29"\n',
    "rust/src/tui.rs": "fn view() {}",
    "plain/package.json": "{}",
    "plain/src/abstract.tsx": "// not a web package",
    "service/benchmarks/load.ts": "// benchmark",
    "service/db/migrations/001.sql": "CREATE TABLE example (id int);",
    "service/proto/v1/api.proto": 'syntax="proto3";',
    "service/openapi.yaml": "openapi: 3.0.0",
    "infra/main.tf": "terraform {}",
    "deploy/k8s/service.yaml": "apiVersion: v1\nkind: Service\n",
    "deploy/k8s/other/readme.yaml": "other: value",
    "docs/examples/bench/example.ts": "// example only",
    ".github/workflows/check.yml":
      "jobs:\n  checks:\n    strategy:\n      matrix:\n        os: [ubuntu-latest, macos-latest]\n        include: [{os: windows-latest}]\n",
    "ignored/package.json": "{}",
    "ignored/ui.tsx": "// not web",
  });
  try {
    // Working-tree content is not the detection input.
    await write(root, "ignored/package.json", webManifest);
    await write(root, "untracked/package.json", webManifest);
    await write(root, "untracked/src/ui.tsx", "// untracked");
    await mkdir(join(root, "linked"));
    await symlink(join(root, "apps/web/package.json"), join(root, "linked/package.json"));
    await write(root, "linked/ui.tsx", "// symlinked manifest");
    git(root, "add", "linked");
    initialize(root);
    const result = initializeReviewDefaults(root, true);
    expect(result.status).toBe("created");
    if (result.status !== "created") {
      throw new Error("Expected created policy");
    }

    expect(result.detected.map(({ contract }) => contract.id)).toEqual([
      "web-ui",
      "terminal-ui",
      "performance",
      "migration",
      "api-compatibility",
      "infrastructure",
    ]);
    expect(result.verification).toEqual([
      ".github/workflows/check.yml",
      "apps/web/playwright.config.ts",
    ]);
    expect(result.observedWorkflowAxes).toEqual([
      {
        path: ".github/workflows/check.yml",
        job: "checks",
        axis: "os",
        values: ["ubuntu-latest", "macos-latest"],
      },
    ]);
    expect(result.notes.join(" ")).toContain("ambiguous");
    expect(result.detected[0]?.signals.join(" ")).toContain("react-dom");
    const { evidenceContracts = [] } = await policy(root);
    expect(evidenceContracts).toEqual(result.detected.map(({ contract }) => contract));
    const cases: [string, string[]][] = [
      ["apps/web/src/components/new.tsx", ["web-ui"]],
      ["apps/web/src/components/button.css", ["web-ui"]],
      ["apps/web/src/components/button.test.tsx", []],
      ["apps/terminal/src/tui/new.tsx", ["terminal-ui"]],
      ["apps/terminal/src/service.ts", []],
      ["apps/mixed/src/shared.tsx", []],
      ["apps/mixed/src/tui/app.tsx", ["terminal-ui"]],
      ["apps/mixed/src/web/app.tsx", ["web-ui"]],
      ["go/tui/new.go", ["terminal-ui"]],
      ["rust/src/tui.rs", ["terminal-ui"]],
      ["plain/src/abstract.tsx", []],
      ["ignored/ui.tsx", []],
      ["linked/ui.tsx", []],
      ["untracked/src/ui.tsx", []],
      ["service/benchmarks/new.ts", ["performance"]],
      ["service/db/migrations/002.sql", ["migration"]],
      ["service/proto/v1/new.proto", ["api-compatibility"]],
      ["service/openapi.yaml", ["api-compatibility"]],
      ["infra/new.tf", ["infrastructure"]],
      ["deploy/k8s/service.yaml", ["infrastructure"]],
      ["deploy/k8s/other/readme.yaml", []],
      ["docs/examples/bench/example.ts", []],
    ];
    for (const [path, expected] of cases) {
      expect(affected(evidenceContracts, path), path).toEqual(expected);
    }
    expect(git(root, "status", "--short")).toContain("?? .publisher/");
    const base = git(root, "rev-parse", "HEAD");
    git(root, "add", reviewIntakePath);
    git(root, "commit", "-qm", "adopt policy");
    const adopted = git(root, "rev-parse", "HEAD");
    await write(root, "apps/web/src/components/button.tsx", "export const button = false;");
    git(root, "add", "apps/web/src/components/button.tsx");
    git(root, "commit", "-qm", "candidate");
    const beforePlan = await reviewPlan(root, base, "HEAD");
    const adoptedPlan = await reviewPlan(root, adopted, "HEAD");
    if (beforePlan.kind !== "review_briefing" || adoptedPlan.kind !== "review_briefing") {
      throw new Error("Expected briefings");
    }

    expect(beforePlan.evidenceContracts).toEqual([]);
    expect(adoptedPlan.evidenceContracts).toMatchObject([
      {
        id: "web-ui",
        tables: [{ id: "comparison", coverage: { Viewport: ["desktop", "mobile"] } }],
      },
    ]);
    expect(adoptedPlan.evidenceContracts[0]?.tables[0]?.coverage).toEqual({
      Viewport: ["desktop", "mobile"],
    });
    const assessment = join(root, "assessment.json");
    await writeFile(
      assessment,
      JSON.stringify({
        revision: adoptedPlan.revision,
        findings: [
          {
            id: "button",
            status: "observed",
            impact: "visual",
            reach: "local",
            consequence: "Changes the button display.",
            sources: [{ side: "after", path: "apps/web/src/components/button.tsx", line: 1 }],
          },
        ],
      }),
    );
    const plan = await reviewPlan(root, adopted, "HEAD", assessment);
    if (plan.kind !== "review_plan") {
      throw new Error("Expected plan");
    }

    expect(plan.descriptionTemplate).toContain('Viewport ("desktop", "mobile") (2 combinations).');
    const row = (viewport: string, after = viewport + "-after") =>
      `| Button | ${viewport} | ![Screenshot: previous button state](https://example.com/${viewport}-before.png) | ![Screenshot: updated button state](https://example.com/${after}.png) |`;
    const body = (...rows: string[]) =>
      [
        "The button display now adapts to different widths.",
        `<!-- review:${evidenceMarker("web-ui", plan.revision, "comparison")} -->`,
        ["| State | Viewport | Before | After |", "| --- | --- | --- | --- |", ...rows].join("\n"),
      ].join("\n\n");
    const check = (...rows: string[]) => checkReviewDescription(plan, body(...rows));
    expect(check(row("desktop"), row("mobile")).errors).toEqual([]);
    expect(check(row("desktop"), row("mobile"), row("tablet")).errors).toEqual([]);
    expect(check(row("desktop"), row("desktop")).errors.join(" ")).toContain('Viewport="mobile"');
    expect(check(row("mobile")).errors.join(" ")).toContain('Viewport="desktop"');
    expect(check(row("desktop"), row("mobile", "mobile-before")).errors.join(" ")).toContain(
      'Viewport="mobile"',
    );
    const raw = await readFile(join(root, reviewIntakePath), "utf8");
    expect(initializeReviewDefaults(root, true).status).toBe("preserved");
    expect(await readFile(join(root, reviewIntakePath), "utf8")).toBe(raw);
    await rm(join(root, reviewIntakePath));
    expect(initializeReviewDefaults(root, true).status).toBe("preserved");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("real pr init supports opt-out, no confident signals, preserved authored policy and legacy scoped rules", async () => {
  const root = await repo({ "README.md": "No detected source", "package.json": "malformed" });
  try {
    expect(cli(root, "--no-review-intake")).toMatchObject({
      ready: true,
      reviewIntake: { status: "disabled" },
    });
    expect(await Bun.file(join(root, reviewIntakePath)).exists()).toBe(false);
    const rule = {
      id: "legacy",
      impact: "behavior",
      minimum: "focused",
      pathPrefix: "src/",
      evidence: ["example"],
    };
    await write(
      root,
      contractPath,
      JSON.stringify({
        schemaVersion: 1,
        template: ".github/pull_request_template.md",
        review: [rule],
      }),
    );
    expect(cli(root)).toMatchObject({
      ready: true,
      reviewIntake: {
        status: "created",
        detected: [],
        notes: ["Skipped malformed indexed manifests."],
      },
    });
    expect(await policy(root)).toMatchObject({ rules: [rule], evidenceContracts: [] });
    const authored = '{"schemaVersion":1}\n';
    await write(root, reviewIntakePath, authored);
    expect(cli(root)).toMatchObject({ ready: true, reviewIntake: { status: "preserved" } });
    expect(await readFile(join(root, reviewIntakePath), "utf8")).toBe(authored);
    expect(cli(root, "--no-review-intake")).toMatchObject({
      ready: true,
      reviewIntake: { status: "disabled" },
    });
    expect(await readFile(join(root, reviewIntakePath), "utf8")).toBe(authored);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("real pr init installs viewport coverage without a workflow and preserves an edited matrix", async () => {
  const root = await repo({
    "package.json": webManifest,
    "src/button.tsx": "export const button = true;",
  });
  try {
    expect(cli(root, "--no-review-intake")).toMatchObject({
      ready: true,
      reviewIntake: { status: "disabled" },
    });
    expect(await Bun.file(join(root, reviewIntakePath)).exists()).toBe(false);
    expect(cli(root)).toMatchObject({
      ready: true,
      reviewIntake: {
        status: "created",
        detected: [
          {
            contract: { id: "web-ui", tables: [{ coverage: { Viewport: ["desktop", "mobile"] } }] },
          },
        ],
        observedWorkflowAxes: [],
      },
    });
    const generated = await readFile(join(root, reviewIntakePath), "utf8");
    const customized = generated.replace('"mobile"', '"tablet"');
    expect(customized).not.toBe(generated);
    parseReviewIntakeContract(customized);
    await writeFile(join(root, reviewIntakePath), customized);
    expect(cli(root)).toMatchObject({ ready: true, reviewIntake: { status: "preserved" } });
    expect(await readFile(join(root, reviewIntakePath), "utf8")).toBe(customized);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("oversized retained scoped rules do not produce an unusable review policy", async () => {
  const root = await repo({ "README.md": "no detected surfaces" });
  try {
    initialize(root);
    const review = Array.from({ length: 24 }, (_, index) => ({
      id: "rule-" + String(index),
      impact: "behavior",
      minimum: "brief",
      pathPrefix: "src/" + "x".repeat(490) + "/",
      evidence: [
        "example",
        "compatibility",
        "recovery",
        "boundary_test",
        "runtime_check",
        "screenshot",
        "diagram",
      ],
    }));
    await write(
      root,
      contractPath,
      JSON.stringify({ schemaVersion: 1, template: ".github/pull_request_template.md", review }),
    );
    expect(initializeReviewDefaults(root, true)).toMatchObject({
      status: "unavailable",
      reason:
        "Shipped levels and existing scoped rules exceed 16 KiB; configure review intake manually.",
    });
    expect(await Bun.file(join(root, reviewIntakePath)).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function viewruleConfig(
  viewports: string[],
  pages: { name: string; viewports?: string[] | { include: string[]; exclude: string[] } }[] = [
    { name: "main" },
  ],
) {
  return JSON.stringify({
    version: 1,
    sourcePaths: ["."],
    accessibility: true,
    pages: pages.map((page) => ({ path: "/", ready: "main", ...page })),
    viewports: viewports.map((name, index) => ({ name, width: 1440 + index * 240, height: 900 })),
  });
}

test("staged Viewrule settings seed the exact active matrix through real initialization and target intake", async () => {
  const root = await repo({
    ".ui-review/config.json": viewruleConfig(
      ["wide", "compact", "unused"],
      [
        { name: "dashboard", viewports: { include: ["*"], exclude: ["unused"] } },
        { name: "settings", viewports: ["compact"] },
      ],
    ),
    "app/index.html": "<main>Hello</main>",
    "app/style.css": "main {}",
    "app/style.test.css": "/* test */",
    ".ui-review/runs/old/report.html": "<main>old</main>",
  });
  try {
    expect(cli(root, "--no-review-intake")).toMatchObject({
      ready: true,
      reviewIntake: { status: "disabled" },
    });
    expect(await Bun.file(join(root, reviewIntakePath)).exists()).toBe(false);
    // The unstaged worktree cannot replace the staged configuration.
    await write(root, ".ui-review/config.json", viewruleConfig(["unstaged"]));
    expect(cli(root)).toMatchObject({
      ready: true,
      reviewIntake: {
        status: "created",
        detected: [
          {
            contract: { id: "web-ui", tables: [{ coverage: { Viewport: ["wide", "compact"] } }] },
            signals: [
              "Viewrule viewport matrix: .ui-review/config.json",
              ".ui-review/config.json + app/index.html",
              ".ui-review/config.json + app/style.css",
            ],
          },
        ],
        verification: [".ui-review/config.json"],
      },
    });
    const generated = await readFile(join(root, reviewIntakePath), "utf8");
    const { evidenceContracts = [] } = await policy(root);
    expect(affected(evidenceContracts, "app/future.html")).toEqual(["web-ui"]);
    expect(affected(evidenceContracts, "app/style.test.css")).toEqual([]);
    expect(affected(evidenceContracts, ".ui-review/runs/new/report.html")).toEqual([]);
    git(root, "add", reviewIntakePath);
    git(root, "commit", "-qm", "adopt Viewrule coverage");
    const base = git(root, "rev-parse", "HEAD");
    await write(root, "app/index.html", "<main>Changed</main>");
    git(root, "add", "app/index.html");
    git(root, "commit", "-qm", "UI change");
    const plan = await reviewPlan(root, base, "HEAD");
    if (plan.kind !== "review_briefing") {
      throw new Error("Expected briefing");
    }

    expect(plan.evidenceContracts).toMatchObject([
      { id: "web-ui", tables: [{ coverage: { Viewport: ["wide", "compact"] } }] },
    ]);
    const row = (viewport: string) => ({
      State: "Home",
      Viewport: viewport,
      Before: {
        label: "Before " + viewport,
        url: "https://example.com/before-" + viewport + ".png",
      },
      After: { label: "After " + viewport, url: "https://example.com/after-" + viewport + ".png" },
    });
    const evidence = (viewports: string[]): EvidenceManifest => ({
      schemaVersion: 1,
      producer: "test-capture",
      revision: plan.revision,
      tables: [{ contractId: "web-ui", tableId: "comparison", rows: viewports.map(row) }],
    });
    expect(() => renderEvidenceManifest(plan, evidence(["desktop", "mobile"]))).toThrow(
      'Viewport="wide"',
    );
    expect(() => renderEvidenceManifest(plan, evidence(["wide"]))).toThrow('Viewport="compact"');
    expect(renderEvidenceManifest(plan, evidence(["wide", "compact"]))).toMatchObject({
      complete: true,
      satisfiedContracts: ["web-ui"],
    });
    const customized = generated.replace('"compact"', '"handheld"');
    expect(customized).not.toBe(generated);
    parseReviewIntakeContract(customized);
    await writeFile(join(root, reviewIntakePath), customized);
    expect(cli(root)).toMatchObject({ reviewIntake: { status: "preserved" } });
    expect(await readFile(join(root, reviewIntakePath), "utf8")).toBe(customized);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Viewrule projects keep separate viewport matrices; nearest invalid or linked configs retain fallback", async () => {
  const root = await repo({
    "apps/desk/package.json": webManifest,
    "apps/desk/.ui-review/config.json": viewruleConfig(["ultrawide"]),
    "apps/desk/src/app.tsx": "// desktop only",
    "apps/desk/nested/.ui-review/config.json": viewruleConfig(["compact", "large"]),
    "apps/desk/nested/src/app.tsx": "// independently configured",
    "apps/desk/invalid/.ui-review/config.json": viewruleConfig(["duplicate", "duplicate"]),
    "apps/desk/invalid/src/app.tsx": "// invalid child config",
    "apps/desk/linked/src/app.tsx": "// linked child config",
    "apps/desk/oversized/.ui-review/config.json": " ".repeat(65537),
    "apps/desk/oversized/src/app.tsx": "// oversized child config",
    "apps/desk/future/.ui-review/config.json": viewruleConfig(["unsupported"]).replace(
      '"version":1',
      '"version":2',
    ),
    "apps/desk/future/src/app.tsx": "// unsupported config version",
    "apps/desk/bad-label/.ui-review/config.json": viewruleConfig(["unknown"]),
    "apps/desk/bad-label/src/app.tsx": "// unusable label",
    "apps/unconfigured/package.json": webManifest,
    "apps/unconfigured/src/app.tsx": "// fallback despite untracked config",
    "apps/tui/package.json": terminalManifest,
    "apps/tui/.ui-review/config.json": viewruleConfig(["not-a-terminal-size"]),
    "apps/tui/src/tui/view.tsx": "// terminal",
    "examples/example/.ui-review/config.json": viewruleConfig(["example"]),
    "examples/example/index.html": "<main>example</main>",
  });
  try {
    await mkdir(join(root, "apps/desk/linked/.ui-review"));
    await symlink(
      "../../.ui-review/config.json",
      join(root, "apps/desk/linked/.ui-review/config.json"),
    );
    git(root, "add", "apps/desk/linked/.ui-review/config.json");
    await write(root, "apps/unconfigured/.ui-review/config.json", viewruleConfig(["untracked"]));
    initialize(root);
    const result = initializeReviewDefaults(root, true);
    if (result.status !== "created") {
      throw new Error("Expected created policy");
    }

    const { evidenceContracts = [] } = await policy(root);
    const coverage = (path: string) =>
      triggeredEvidenceContracts(evidenceContracts, [path]).map(
        ({ tables }) => tables[0]?.coverage,
      );
    expect(coverage("apps/desk/src/new.tsx")).toEqual([{ Viewport: ["ultrawide"] }]);
    expect(coverage("apps/desk/nested/src/new.tsx")).toEqual([{ Viewport: ["compact", "large"] }]);
    for (const path of ["invalid", "linked", "oversized", "future", "bad-label"]) {
      expect(coverage("apps/desk/" + path + "/src/app.tsx"), path).toEqual([
        { Viewport: ["desktop", "mobile"] },
      ]);
    }
    expect(coverage("apps/unconfigured/src/app.tsx")).toEqual([
      { Viewport: ["desktop", "mobile"] },
    ]);
    expect(affected(evidenceContracts, "apps/tui/src/tui/view.tsx")).toEqual(["terminal-ui"]);
    expect(affected(evidenceContracts, "examples/example/index.html")).toEqual([]);
    expect(result.detected).toHaveLength(4);
    expect(result.notes.join(" ")).toContain("invalid/.ui-review/config.json");
    expect(result.notes.join(" ")).toContain("oversized/.ui-review/config.json");
    expect(result.notes.join(" ")).toContain("future/.ui-review/config.json");
    expect(result.notes.join(" ")).toContain("bad-label/.ui-review/config.json");
    expect(result.notes.join(" ")).toContain("linked or non-regular");
    expect(result.verification).not.toContain("apps/unconfigured/.ui-review/config.json");
    const distinct = affected(evidenceContracts, "apps/desk/src/new.tsx");
    expect(distinct[0]).toMatch(/^web-ui-apps-desk-/u);
    expect(affected(evidenceContracts, "apps/desk/nested/src/new.tsx")[0]).not.toBe(distinct[0]);
    await rm(join(root, reviewIntakePath));
    expect(initializeReviewDefaults(root, true)).toMatchObject(result);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("complex Viewrule page scopes preserve declared viewport names with an explicit calibration note", async () => {
  const root = await repo({
    ".ui-review/config.json": viewruleConfig(
      ["wide", "compact"],
      [{ name: "main", viewports: ["comp*"] }],
    ),
    "app/index.html": "<main>review</main>",
  });
  try {
    initialize(root);
    const result = initializeReviewDefaults(root, true);
    if (result.status !== "created") {
      throw new Error("Expected created policy");
    }

    expect(result.detected).toMatchObject([
      { contract: { tables: [{ coverage: { Viewport: ["wide", "compact"] } }] } },
    ]);
    expect(result.notes.join(" ")).toContain("Complex page viewport selections were not expanded");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
