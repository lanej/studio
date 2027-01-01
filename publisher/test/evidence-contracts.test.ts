import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  defaultReviewPolicy,
  type EvidenceContract,
} from "../src/publication/review-definition.js";
import {
  matchesEvidencePaths,
  supportedEvidenceGlob,
  triggeredEvidenceContracts,
} from "../src/publication/evidence-paths.js";
import { evidenceMarker } from "../src/publication/evidence-description.js";
import { checkReviewDescription } from "../src/publication/review-description.js";
import { parseReviewIntakeContract } from "../src/publication/review-policy.js";
import { resolveReviewPlan, type ReviewAssessment } from "../src/publication/review-model.js";
import { reviewPlan } from "../src/publication/review-planning.js";
import { checkReviewIntake } from "../src/review/intake.js";

const contracts: EvidenceContract[] = [
  { id: "web", kind: "ui-comparison", paths: ["web/**", "!web/tests/**", "web/tests/preview.ts"] },
  { id: "terminal", kind: "tui", paths: ["terminal/**"] },
  { id: "throughput", kind: "performance", paths: ["perf/**"] },
];
const policy = { ...defaultReviewPolicy, evidenceContracts: contracts };

test("ordered glob rules match full repository paths, including root and nested files", () => {
  const cases: [string[], string, boolean][] = [
    [["web/**/*.tsx"], "web/index.tsx", true],
    [["web/**/*.tsx"], "web/widgets/new/index.tsx", true],
    [["web/*.tsx"], "web/widgets/index.tsx", false],
    [["web/**"], "web/.private", true],
    [["web/**"], "website/index.tsx", false],
    [["**/benchmark-*.ts"], "benchmark-main.ts", true],
    [["**/benchmark-*.ts"], "tool/src/benchmark-main.ts", true],
    [["web/**", "!web/tests/**", "web/tests/preview.ts"], "web/tests/preview.ts", true],
    [["web/**", "!web/tests/**", "web/tests/preview.ts"], "web/tests/helper.ts", false],
    [["web/**", "!web/tests/**"], "web/preview.ts", true],
    [["Web/**"], "web/index.tsx", false],
  ];
  for (const [patterns, path, expected] of cases) {
    expect(matchesEvidencePaths(patterns, path), path).toBe(expected);
  }
  for (const glob of [
    "../*.ts",
    "/absolute/**",
    "web//**",
    "web/ab**",
    "web/{x,y}",
    "web/?.ts",
    "!",
  ]) {
    expect(supportedEvidenceGlob(glob), glob).toBe(false);
    expect(() =>
      parseReviewIntakeContract(
        JSON.stringify({ ...policy, evidenceContracts: [{ id: "x", kind: "ui", paths: [glob] }] }),
      ),
    ).toThrow("repository-relative paths");
  }
  expect(() =>
    parseReviewIntakeContract(
      JSON.stringify({
        ...policy,
        evidenceContracts: [{ id: "x", kind: "ui", paths: ["!web/**"] }],
      }),
    ),
  ).toThrow("at least one inclusion");
  expect(() =>
    parseReviewIntakeContract(
      JSON.stringify({ ...policy, evidenceContracts: [contracts[0], contracts[0]] }),
    ),
  ).toThrow("unique evidence contract IDs");
});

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
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }

  return result.stdout.toString().trim();
}

function rejectionMessage(operation: Promise<unknown>) {
  return operation.then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

const screenshot = (name: string) =>
  `![Screenshot: ${name} state](https://example.com/${name}.png)`;
const uiTable = [
  "| State | Before | After |",
  "| --- | --- | --- |",
  `| Settings | ${screenshot("before")} | ${screenshot("after")} |`,
].join("\n");
const tuiTable = [
  "| Scenario | Start | End |",
  "| --- | --- | --- |",
  `| Navigation | ${screenshot("start")} | ${screenshot("end")} |`,
].join("\n");
const recordingTable = [
  "| Scenario | Recording |",
  "| --- | --- |",
  "| Navigation | [Navigation interaction recording](https://example.com/navigation.mp4) |",
].join("\n");
const performanceTable = [
  "| Workload | Metric | Unit | Before | After | Environment | Reproduce |",
  "| --- | --- | --- | --- | --- | --- | --- |",
  "| 100 items | Duration | ms | 14.3 | 10.1 | Linux x64 | `bench --items 100` |",
].join("\n");

test("candidate-only UI evidence satisfies the observed screenshot requirement", () => {
  const revision = {
    base: "a".repeat(40),
    diffBase: "a".repeat(40),
    head: "b".repeat(40),
    policyDigest: "c".repeat(64),
  };
  const assessment: ReviewAssessment = {
    revision,
    findings: [
      {
        id: "appearance",
        impact: "visual",
        reach: "local",
        status: "observed",
        consequence: "Adds the settings screen.",
        sources: [{ side: "after", path: "web/new.ts", line: 1 }],
      },
    ],
  };
  const config: EvidenceContract[] = [{ id: "new-screen", kind: "ui", paths: ["web/**"] }];
  expect(triggeredEvidenceContracts(config, ["api/new.ts"])).toEqual([]);
  const triggered = triggeredEvidenceContracts(config, ["web/new.ts"]);
  const plan = resolveReviewPlan(assessment, [], ["web/new.ts"], defaultReviewPolicy, triggered);
  const table = [
    "| State | After |",
    "| --- | --- |",
    `| Settings | ${screenshot("candidate")} |`,
  ].join("\n");
  const body = [
    "The settings screen now exposes the available preferences.",
    `<!-- review:${evidenceMarker("new-screen", revision)} -->`,
    table,
  ].join("\n\n");
  expect(checkReviewDescription(plan, body).errors).toEqual([]);
  expect(
    checkReviewDescription(
      plan,
      body.replace(screenshot("candidate"), "![Unlabeled](https://example.com/candidate.png)"),
    ).valid,
  ).toBe(false);
});

test("pinned glob evidence composes independently of findings and is enforced on the saved PR body", async () => {
  const root = await mkdtemp("/tmp/publisher-evidence-");
  try {
    git(root, "init", "-q");
    for (const dir of [".publisher", "web", "terminal", "perf"]) {
      await mkdir(join(root, dir));
    }
    const raw = JSON.stringify(policy);
    await writeFile(join(root, ".publisher/review-intake.json"), raw);
    await writeFile(join(root, "web/screen.ts"), "export const oldScreen = true;\n");
    await writeFile(join(root, "terminal/old.ts"), "export const oldTerminal = true;\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");
    const base = git(root, "rev-parse", "HEAD");
    await rm(join(root, "web/screen.ts"));
    await rename(join(root, "terminal/old.ts"), join(root, "moved.ts"));
    await writeFile(join(root, "perf/bench.ts"), "export const work = 100;\n");
    // Hide the matching paths beyond the briefing preview and remove head-side policy.
    for (let i = 0; i < 85; i++) {
      await writeFile(join(root, "a" + String(i)), "unrelated\n");
    }
    await writeFile(
      join(root, ".publisher/review-intake.json"),
      JSON.stringify(defaultReviewPolicy),
    );
    git(root, "add", ".");
    git(root, "commit", "-qm", "candidate");
    const head = git(root, "rev-parse", "HEAD");
    const packet = await reviewPlan(root, base, head);
    if (packet.kind !== "review_briefing") {
      throw new Error("Expected briefing");
    }

    expect(packet.changedPaths).not.toContain("web/screen.ts");
    expect(packet.evidenceContracts).toMatchObject([
      { id: "web", kind: "ui-comparison", matchedPaths: ["web/screen.ts"], omittedPaths: 0 },
      { id: "terminal", kind: "tui", matchedPaths: ["terminal/old.ts"], omittedPaths: 0 },
      { id: "throughput", kind: "performance", matchedPaths: ["perf/bench.ts"], omittedPaths: 0 },
    ]);
    const file = join(root, "assessment.json");
    await writeFile(
      join(root, "assessment.json"),
      JSON.stringify({
        revision: packet.revision,
        findings: [
          {
            id: "unrelated",
            status: "observed",
            impact: "behavior",
            reach: "local",
            consequence: "Adds an example.",
            sources: [{ side: "after", path: "a0", line: 1 }],
          },
        ],
      }),
    );
    const plan = await reviewPlan(root, base, head, file);
    if (plan.kind !== "review_plan") {
      throw new Error("Expected plan");
    }

    expect(plan.level).toBe("brief");
    expect(plan.evidenceContracts).toEqual(packet.evidenceContracts);
    const withMarker = (id: string, table: string) =>
      `<!-- review:${evidenceMarker(id, packet.revision)} -->\n\n${table}`;
    const opening = "The interface and workload changes now have explicit review evidence.";
    const ui = withMarker("web", uiTable);
    const tui = withMarker("terminal", tuiTable);
    const perf = withMarker("throughput", performanceTable);
    const valid = [opening, ui, tui, perf].join("\n\n");
    expect(plan.descriptionTemplate).toContain(evidenceMarker("web", packet.revision));
    expect(checkReviewDescription(plan, valid).errors).toEqual([]);
    expect(checkReviewDescription(plan, valid.replace(tuiTable, recordingTable)).valid).toBe(true);
    expect(checkReviewDescription(plan, valid.replace(ui, "")).errors.join(" ")).toContain(
      "table for web",
    );
    expect(checkReviewDescription(plan, valid.replace("14.3", "TBD")).errors.join(" ")).toContain(
      "finite numeric",
    );
    expect(
      checkReviewDescription(plan, valid.replace("Linux x64", "<!-- hidden environment -->")).valid,
    ).toBe(false);
    expect(checkReviewDescription(plan, valid.replace("Linux x64", "**TBD**")).valid).toBe(false);
    expect(
      checkReviewDescription(
        plan,
        valid.replace(screenshot("after"), screenshot("before")),
      ).errors.join(" "),
    ).toContain("distinct");
    expect(
      checkReviewDescription(
        plan,
        valid.replace(screenshot("after"), "[after](https://example.com/a.png)"),
      ).valid,
    ).toBe(false);
    expect(
      checkReviewDescription(
        plan,
        valid.replace(
          evidenceMarker("web", packet.revision),
          evidenceMarker("web", { ...packet.revision, head: base }),
        ),
      ).errors.join(" "),
    ).toContain("current merge-base and head");
    expect(checkReviewDescription(plan, [valid, ui].join("\n\n")).errors.join(" ")).toContain(
      "once",
    );
    expect(
      checkReviewDescription(
        plan,
        [opening, tui, perf, "<details>\n<summary>Hidden</summary>", ui, "</details>"].join("\n\n"),
      ).valid,
    ).toBe(false);

    let body = opening;
    const github = {
      read(path: string) {
        if (path.includes("/contents/")) {
          return Promise.resolve({
            type: "file",
            encoding: "base64",
            content: Buffer.from(raw).toString("base64"),
          });
        }

        return Promise.resolve({
          state: "open",
          draft: false,
          body,
          head: { sha: head, repo: { private: true, visibility: "private" } },
          base: { sha: base, repo: { private: true, visibility: "private" } },
        });
      },
    };
    const intake = () =>
      checkReviewIntake(github, "https://github.com/example/project/pull/1", root, file);
    expect(await rejectionMessage(intake())).toContain("table for web");
    body = valid;
    expect(await intake()).toEqual({ targetSha: base, headSha: head, diffBaseSha: base });
    git(root, "commit", "--allow-empty", "-qm", "new head");
    expect(await rejectionMessage(reviewPlan(root, base, "HEAD", file))).toContain(
      "policy changed",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const generalContract = {
  id: "api-regression",
  paths: ["api/**"],
  tables: [
    {
      id: "assertions",
      fields: [
        {
          name: "Scenario",
          type: "text",
          enum: ["Create", "Conflict", "Retry"],
          requiredValues: ["Retry"],
        },
        { name: "Platform", type: "text", enum: ["Linux", "macOS", "Windows"] },
        { name: "Passed", type: "boolean", equals: true, revision: "head" },
        { name: "Latency", type: "number", min: 0, max: 100, revision: "head" },
      ],
      minRows: 2,
      coverage: { Scenario: ["Create", "Conflict"], Platform: ["Linux", "macOS"] },
    },
    { id: "log", fields: [{ name: "Test log", type: "link", revision: "head" }] },
    { id: "invocation", fields: [{ name: "Command", type: "code", revision: "head" }] },
    { id: "output", fields: [{ name: "Result", type: "code", revision: "head" }] },
  ],
  require: { allOf: ["assertions", { anyOf: ["log", { allOf: ["invocation", "output"] }] }] },
} satisfies EvidenceContract;

test("declarative policy rejects malformed or unresolvable programs", () => {
  const parse = (contract: unknown) =>
    parseReviewIntakeContract(
      JSON.stringify({ ...defaultReviewPolicy, evidenceContracts: [contract] }),
    );
  expect(parse(generalContract)).toMatchObject({ evidenceContracts: [generalContract] });
  const cases: [unknown, string][] = [
    [{ ...generalContract, require: { anyOf: [] } }, "supported review intake schema"],
    [{ ...generalContract, require: { allOf: ["missing"] } }, "declared table ID"],
    [{ ...generalContract, require: "assertions" }, "Every declared table"],
    [
      { ...generalContract, tables: [...generalContract.tables, generalContract.tables[0]] },
      "unique table IDs",
    ],
    [
      {
        ...generalContract,
        tables: [{ id: "only", fields: [{ name: "X", type: "number", min: 9, max: 2 }] }],
        require: "only",
      },
      "Invalid numeric range",
    ],
    [
      {
        ...generalContract,
        tables: [
          {
            id: "only",
            fields: [
              { name: "X", type: "text" },
              { name: "x", type: "text" },
            ],
          },
        ],
        require: "only",
      },
      "unique field names",
    ],
    [
      {
        ...generalContract,
        tables: [
          {
            id: "only",
            fields: [
              { name: "X", type: "text" },
              { name: "Y", type: "number" },
            ],
            distinct: [["X", "Y"]],
          },
        ],
        require: "only",
      },
      "same type",
    ],
    [
      {
        ...generalContract,
        tables: [{ id: "only", fields: [{ name: "Bad|header", type: "text" }] }],
        require: "only",
      },
      "supported review intake schema",
    ],
    [
      {
        ...generalContract,
        tables: [{ id: "only", fields: [{ name: "X", type: "boolean", equals: "true" }] }],
        require: "only",
      },
      "supported review intake schema",
    ],
    [{ ...generalContract, kind: "tui" }, "supported review intake schema"],
  ];
  for (const [contract, message] of cases) {
    expect(() => parse(contract)).toThrow(message);
  }
});

test("a repository-defined contract composes typed fields and alternatives at saved-body intake", async () => {
  const root = await mkdtemp("/tmp/publisher-general-evidence-");
  try {
    git(root, "init", "-q");
    await mkdir(join(root, ".publisher"));
    await mkdir(join(root, "api"));
    const raw = JSON.stringify({ ...defaultReviewPolicy, evidenceContracts: [generalContract] });
    await writeFile(join(root, ".publisher/review-intake.json"), raw);
    await writeFile(join(root, "api/handler.ts"), "export const status = 200;\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "base");
    const base = git(root, "rev-parse", "HEAD");
    await writeFile(join(root, "api/handler.ts"), "export const status = 201;\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "candidate");
    const head = git(root, "rev-parse", "HEAD");
    const briefing = await reviewPlan(root, base, head);
    if (briefing.kind !== "review_briefing") {
      throw new Error("Expected briefing");
    }

    expect(briefing.evidenceContracts).toMatchObject([
      { id: generalContract.id, tables: generalContract.tables, require: generalContract.require },
    ]);
    const file = join(root, "assessment.json");
    await writeFile(
      file,
      JSON.stringify({
        revision: briefing.revision,
        findings: [
          {
            id: "handler",
            status: "observed",
            impact: "behavior",
            reach: "local",
            consequence: "The handler responds with Created.",
            sources: [{ side: "after", path: "api/handler.ts", line: 1 }],
          },
        ],
      }),
    );
    const plan = await reviewPlan(root, base, head, file);
    if (plan.kind !== "review_plan") {
      throw new Error("Expected review plan");
    }

    expect(plan.descriptionTemplate).toContain("(assertions and (log or (invocation and output)))");
    expect(plan.descriptionTemplate).toContain("Passed: true at head");
    expect(plan.descriptionTemplate).toContain('Include every value for Scenario: "Retry".');
    expect(plan.descriptionTemplate).toContain(
      'Scenario ("Create", "Conflict") × Platform ("Linux", "macOS") (4 combinations).',
    );
    expect(plan.descriptionTemplate).toContain(
      evidenceMarker(generalContract.id, plan.revision, "output"),
    );
    const opening = "The create endpoint now returns the expected status to callers.";
    const mark = (id: string, table: string) =>
      `<!-- review:${evidenceMarker(generalContract.id, plan.revision, id)} -->\n\n${table}`;
    const assertions = mark(
      "assertions",
      [
        "| Scenario | Platform | Passed | Latency |",
        "| --- | --- | --- | --- |",
        "| Create | Linux | true | 42 |",
        "| Create | macOS | true | 43 |",
        "| Conflict | Linux | true | 50 |",
        "| Conflict | macOS | true | 51 |",
        "| Retry | Windows | true | 60 |",
      ].join("\n"),
    );
    const log = mark(
      "log",
      "| Test log |\n| --- |\n| [Integration test log](https://example.com/log.txt) |",
    );
    const invocation = mark("invocation", "| Command |\n| --- |\n| `bun test api` |");
    const output = mark("output", "| Result |\n| --- |\n| `2 tests passed` |");
    const withLog = [opening, assertions, log].join("\n\n");
    const withOutput = [opening, assertions, invocation, output].join("\n\n");
    const check = (body: string) => checkReviewDescription(plan, body);
    expect(check(withLog).errors).toEqual([]);
    expect(check(withLog).satisfiedEvidenceTables).toEqual({
      [generalContract.id]: ["assertions", "log"],
    });
    expect(check(withOutput).errors).toEqual([]);
    expect(check([opening, assertions, invocation].join("\n\n")).valid).toBe(false);
    expect(check([opening, output, log].join("\n\n")).valid).toBe(false);
    expect(check(withLog.replace("true | 42", "false | 42")).errors.join(" ")).toContain(
      "Passed: true",
    );
    expect(check(withLog.replace("true | 42", "~~true~~ | 42")).valid).toBe(false);
    expect(check(withLog.replace("true | 42", "true | 101")).errors.join(" ")).toContain(
      "finite numeric",
    );
    const duplicate = withLog.replace(
      "| Conflict | macOS | true | 51 |",
      "| Conflict | Linux | true | 50 |",
    );
    expect(check(duplicate).errors.join(" ")).toContain(
      'Missing 1 coverage combination(s): Scenario="Conflict", Platform="macOS"',
    );
    expect(check(duplicate).satisfiedEvidenceTables).toEqual({ [generalContract.id]: ["log"] });
    expect(
      check(withLog.replace("| Retry | Windows | true | 60 |", "")).errors.join(" "),
    ).toContain('Missing required values for Scenario: "Retry"');
    expect(
      check(withLog.replace("Retry | Windows | true", "Retry | Windows | false")).errors.join(" "),
    ).toContain('Missing required values for Scenario: "Retry"');
    expect(
      check(withLog.replace("Conflict | macOS | true", "Conflict | macOS | false")).errors.join(
        " ",
      ),
    ).toContain('Scenario="Conflict", Platform="macOS"');
    expect(check(withLog.replace("Create | macOS", "Create | FreeBSD")).errors.join(" ")).toContain(
      'Platform: one of "Linux", "macOS", "Windows"',
    );
    expect(check(withLog.replace("Conflict | macOS", "Conflict | MacOS")).valid).toBe(false);
    expect(check(withLog.replace("Conflict | macOS", "Conflict | ~~macOS~~Linux")).valid).toBe(
      false,
    );
    expect(check(withLog.replace("Conflict | macOS", "Conflict | **macOS**")).valid).toBe(true);
    expect(
      check(withLog.replace(/\n\| (?:Conflict|Retry|Create \| macOS)[^\n]*/gu, "")).errors.join(
        " ",
      ),
    ).toContain("at least 2");
    expect(check(withOutput.replace("`bun test api`", "bun test api")).errors.join(" ")).toContain(
      "inline code",
    );
    expect(
      check(withLog.replace("https://example.com/log.txt", "http://example.com/log.txt")).valid,
    ).toBe(false);
    expect(check([withLog, log].join("\n\n")).errors.join(" ")).toContain("once");
    expect(
      check(
        withLog.replace(
          evidenceMarker(generalContract.id, plan.revision, "log"),
          evidenceMarker(generalContract.id, { ...plan.revision, head: base }, "log"),
        ),
      ).errors.join(" "),
    ).toContain("current merge-base and head");
    expect(
      check(
        [opening, assertions, "<details>\n<summary>Log</summary>", log, "</details>"].join("\n\n"),
      ).valid,
    ).toBe(false);

    // Unqualified markers from the original schema remain accepted if the table shape identifies exactly one definition.
    const oldLog = log.replace(
      evidenceMarker(generalContract.id, plan.revision, "log"),
      evidenceMarker(generalContract.id, plan.revision),
    );
    expect(check([opening, assertions, oldLog].join("\n\n")).valid).toBe(true);
    expect(check([opening, assertions, oldLog, log].join("\n\n")).errors.join(" ")).toContain(
      "once",
    );
    expect(check([opening, assertions, log, oldLog].join("\n\n")).errors.join(" ")).toContain(
      "once",
    );

    // A remote PR is checked against the same pinned assessment, not a caller-supplied success flag.
    let body = [opening, assertions, invocation].join("\n\n");
    const github = {
      read(path: string) {
        if (path.includes("/contents/")) {
          return Promise.resolve({
            type: "file",
            encoding: "base64",
            content: Buffer.from(raw).toString("base64"),
          });
        }

        return Promise.resolve({
          state: "open",
          draft: false,
          body,
          head: { sha: head, repo: { private: true, visibility: "private" } },
          base: { sha: base, repo: { private: true, visibility: "private" } },
        });
      },
    };
    const intake = () =>
      checkReviewIntake(github, "https://github.com/example/project/pull/1", root, file);
    expect(await rejectionMessage(intake())).toContain(
      "assertions and (log or (invocation and output))",
    );
    body = duplicate;
    expect(await rejectionMessage(intake())).toContain('Scenario="Conflict", Platform="macOS"');
    body = withOutput;
    expect(await intake()).toEqual({ targetSha: base, headSha: head, diffBaseSha: base });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("qualified table IDs disambiguate identical schemas and generic image fields retain typed visual evidence", () => {
  const revision = {
    base: "a".repeat(40),
    diffBase: "a".repeat(40),
    head: "b".repeat(40),
    policyDigest: "c".repeat(64),
  };
  const assessment: ReviewAssessment = {
    revision,
    findings: [
      {
        id: "appearance",
        impact: "visual",
        reach: "local",
        status: "observed",
        consequence: "Changes the preferences display.",
        sources: [{ side: "after", path: "ui.ts", line: 1 }],
      },
    ],
  };
  const config: EvidenceContract[] = [
    {
      id: "multiple",
      paths: ["ui.ts"],
      tables: [
        {
          id: "desktop",
          fields: [{ name: "Capture", type: "image", imageKind: "screenshot", revision: "head" }],
        },
        {
          id: "mobile",
          fields: [{ name: "Capture", type: "image", imageKind: "screenshot", revision: "head" }],
        },
      ],
      require: { allOf: ["desktop", "mobile"] },
    },
  ];
  const plan = resolveReviewPlan(
    assessment,
    [],
    ["ui.ts"],
    defaultReviewPolicy,
    triggeredEvidenceContracts(config, ["ui.ts"]),
  );
  const opening = "The preferences display now adapts to both supported layouts.";
  const table = (id: string) => "| Capture |\n| --- |\n| " + screenshot(id) + " |";
  const mark = (id: string) => `<!-- review:${evidenceMarker("multiple", revision, id)} -->`;
  const desktop = [mark("desktop"), table("desktop")].join("\n\n");
  const mobile = [mark("mobile"), table("mobile")].join("\n\n");
  const body = [opening, desktop, mobile].join("\n\n");
  expect(checkReviewDescription(plan, body).errors).toEqual([]);
  expect(checkReviewDescription(plan, body).structuredDescription.visuals).toHaveLength(2);
  expect(
    checkReviewDescription(
      plan,
      body.replace(mark("desktop"), `<!-- review:${evidenceMarker("multiple", revision)} -->`),
    ).errors.join(" "),
  ).toContain("matching columns");
  expect(
    checkReviewDescription(
      plan,
      body.replace(
        screenshot("desktop"),
        "![Diagram: Desktop layout](https://example.com/desktop.svg)",
      ),
    ).valid,
  ).toBe(false);
});

test("coverage configuration rejects malformed, conflicting, or oversized domains", () => {
  const parse = (table: unknown) =>
    parseReviewIntakeContract(
      JSON.stringify({
        ...defaultReviewPolicy,
        evidenceContracts: [
          { id: "matrix", paths: ["web/**"], tables: [table], require: "capture" },
        ],
      }),
    );
  const fields = [
    {
      name: "Viewport",
      type: "text",
      enum: ["desktop", "mobile", "tablet"],
      requiredValues: ["tablet"],
    },
    { name: "Theme", type: "text" },
    { name: "Capture", type: "image" },
  ];
  const valid = {
    id: "capture",
    fields,
    coverage: { Viewport: ["desktop", "mobile"], Theme: ["light", "dark"] },
  };
  expect(parse(valid)).toMatchObject({ evidenceContracts: [{ tables: [valid] }] });
  const wrongFields = (change: object) => [{ ...fields[0], ...change }, ...fields.slice(1)];
  const many = Array.from({ length: 11 }, (_, index) => "value-" + String(index));
  const cases: [unknown, string][] = [
    [{ ...valid, coverage: {} }, "supported review intake schema"],
    [{ ...valid, coverage: { Viewport: [] } }, "supported review intake schema"],
    [
      { ...valid, coverage: { Viewport: ["desktop", "desktop"] } },
      "supported review intake schema",
    ],
    [{ ...valid, coverage: { Viewport: ["desktop", "phone"] } }, "must belong to its enum"],
    [{ ...valid, coverage: { Typo: ["desktop"] } }, "must reference declared text fields"],
    [{ ...valid, coverage: { Capture: ["desktop"] } }, "must reference declared text fields"],
    [{ ...valid, coverage: { Theme: [" dark"] } }, "substantive single-line labels"],
    [{ ...valid, coverage: { Theme: ["dark -->"] } }, "substantive single-line labels"],
    [
      { ...valid, fields: wrongFields({ enum: ["desktop", "desktop"] }) },
      "supported review intake schema",
    ],
    [{ ...valid, fields: wrongFields({ requiredValues: ["phone"] }) }, "must belong to its enum"],
    [
      { ...valid, fields: wrongFields({ requiredValues: ["unknown"] }) },
      "substantive single-line labels",
    ],
    [
      { ...valid, fields: wrongFields({ requiredValues: ["tablet", "tablet"] }) },
      "supported review intake schema",
    ],
    [{ ...valid, fields: wrongFields({ type: "number" }) }, "supported review intake schema"],
    [
      {
        ...valid,
        fields: [{ name: "Viewport", type: "text" }, ...fields.slice(1)],
        coverage: { Viewport: many, Theme: many },
      },
      "100 combinations",
    ],
    [
      {
        ...valid,
        coverage: { Viewport: ["desktop"], Theme: ["desktop"] },
        distinct: [["Viewport", "Theme"]],
      },
      "conflicts with a distinct group",
    ],
  ];
  for (const [table, message] of cases) {
    expect(() => parse(table), JSON.stringify(table)).toThrow(message);
  }
  expect(
    parse({
      ...valid,
      fields: [{ name: "Viewport", type: "text" }, ...fields.slice(1)],
      coverage: { Viewport: many.slice(0, 10), Theme: many.slice(0, 10) },
    }),
  ).toBeDefined();
});

test("required values alone allow extra labels and matrix coverage counts only rows satisfying distinctness", () => {
  const revision = {
    base: "a".repeat(40),
    diffBase: "a".repeat(40),
    head: "b".repeat(40),
    policyDigest: "c".repeat(64),
  };
  const assessment: ReviewAssessment = {
    revision,
    findings: [
      {
        id: "appearance",
        impact: "visual",
        reach: "local",
        status: "observed",
        consequence: "Changes the preferences display.",
        sources: [{ side: "after", path: "ui.ts", line: 1 }],
      },
    ],
  };
  const fields = [
    { name: "Viewport", type: "text", requiredValues: ["desktop", "mobile"] },
    { name: "Before", type: "image", imageKind: "screenshot", revision: "base" },
    { name: "After", type: "image", imageKind: "screenshot", revision: "head" },
  ] satisfies import("../src/publication/evidence-definition.js").EvidenceField[];
  const contract = (matrix: boolean): EvidenceContract => ({
    id: "layouts",
    paths: ["ui.ts"],
    tables: [
      {
        id: "capture",
        fields,
        distinct: [["Before", "After"]],
        ...(matrix ? { coverage: { Viewport: ["desktop", "mobile"] } } : {}),
      },
    ],
    require: "capture",
  });
  const plan = (matrix: boolean) =>
    resolveReviewPlan(
      assessment,
      [],
      ["ui.ts"],
      defaultReviewPolicy,
      triggeredEvidenceContracts([contract(matrix)], ["ui.ts"]),
    );
  const row = (label: string, distinct = true) =>
    `| ${label} | ${screenshot("before")} | ${screenshot(distinct ? "after" : "before")} |`;
  const body = (...rows: string[]) =>
    [
      "The preferences display now adapts to both supported layouts.",
      `<!-- review:${evidenceMarker("layouts", revision, "capture")} -->`,
      ["| Viewport | Before | After |", "| --- | --- | --- |", ...rows].join("\n"),
    ].join("\n\n");
  expect(
    checkReviewDescription(plan(false), body(row("desktop"), row("mobile"), row("tablet"))).errors,
  ).toEqual([]);
  expect(
    checkReviewDescription(plan(true), body(row("desktop"), row("mobile"), row("tablet"))).errors,
  ).toEqual([]);
  const duplicate = checkReviewDescription(plan(false), body(row("desktop"), row("desktop")));
  expect(duplicate.errors.join(" ")).toContain('Missing required values for Viewport: "mobile"');
  const invalid = checkReviewDescription(plan(true), body(row("desktop"), row("mobile", false)));
  expect(invalid.errors.join(" ")).toContain('Missing required values for Viewport: "mobile"');
  expect(invalid.errors.join(" ")).toContain(
    'Missing 1 coverage combination(s): Viewport="mobile"',
  );
});
