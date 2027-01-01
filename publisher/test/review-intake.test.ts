import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { GitHubHTTPError } from "../src/github/reads.js";
import { digest } from "../src/publication/contract.js";
import { Check } from "typebox/value";
import {
  checkReviewDescription,
  descriptionContract,
  descriptionTemplate,
} from "../src/publication/review-description.js";
import { resolveReviewPlan, type ReviewAssessment } from "../src/publication/review-model.js";
import { reviewPlan } from "../src/publication/review-planning.js";
import { defaultReviewPolicy } from "../src/publication/review-definition.js";
import {
  effectiveReviewLevels,
  parseReviewIntakeContract,
} from "../src/publication/review-policy.js";
import { checkReviewIntake } from "../src/review/intake.js";

const outcome = "**Existing receipts** remain readable after a worker restart.";
const layout = {
  revision: { base: "a", head: "b", diffBase: "a", policyDigest: "policy" },
  findings: [
    {
      status: "observed",
      id: "receipt",
      impact: "durable_state",
      reach: "hard_to_reverse",
      consequence: outcome.replaceAll("**", ""),
      sources: [{ side: "after", path: "reader.ts", line: 1 }],
    },
  ],
} satisfies ReviewAssessment;
const evidence = [
  "<!-- review:decision -->\n\n**Use the compatible reader** on both sides of the upgrade.",
  "<!-- review:evidence compatibility -->\n\n**Saved receipts load** in both versions.",
  "<!-- review:evidence recovery -->\n\n**Replay the saved receipt** after a restart.",
].join("\n\n");
const visual = "![Screenshot: Receipt state after restart](https://example.com/receipt.png)";
const logs =
  '<details>\n<summary>Replay log</summary>\n\n```json\n{"read":true}\n```\n\n</details>';

function withFixtureWordBudget(plan: ReturnType<typeof resolveReviewPlan>) {
  const { reviewTemplate } = plan;

  return {
    ...plan,
    reviewTemplate: { ...reviewTemplate, limits: { ...reviewTemplate.limits, visibleMin: 1 } },
  };
}

function descriptionErrors(plan: Parameters<typeof checkReviewDescription>[0], body: string) {
  return checkReviewDescription(plan, body).errors;
}

test("templates keep decisive evidence visible and machine evidence collapsed", () => {
  const consequential = withFixtureWordBudget(resolveReviewPlan(layout, [], ["reader.ts"]));
  expect(descriptionErrors(consequential, [outcome, visual, evidence, logs].join("\n\n"))).toEqual(
    [],
  );
  expect(
    descriptionErrors(consequential, [outcome, evidence, logs].join("\n\n")).join(" "),
  ).toContain("comparison table");
  expect(
    descriptionErrors(consequential, [outcome, evidence, "| x |\n|---|"].join("\n\n")).join(" "),
  ).toContain("comparison table");
  expect(
    descriptionErrors(
      consequential,
      [outcome, visual, "<details>\n<summary>Evidence</summary>", evidence, "</details>"].join(
        "\n\n",
      ),
    ).join(" "),
  ).toContain("Add the recovery paragraph");
  expect(
    descriptionErrors(
      consequential,
      [outcome, visual, evidence, "```json\n{}\n```"].join("\n\n"),
    ).join(" "),
  ).toContain("Fold machine output");

  const item = layout.findings[0];
  if (item === undefined) {
    throw new Error("Missing test finding");
  }

  const brief = resolveReviewPlan(
    { ...layout, findings: [{ ...item, reach: "local", impact: "behavior" }] },
    [],
    ["reader.ts"],
  );
  expect(descriptionErrors(brief, outcome.replaceAll("**", ""))).toEqual([]);
  expect(descriptionErrors(brief, "## What changed\n\n" + outcome).join(" ")).toContain(
    "Start with a paragraph",
  );

  const focused = resolveReviewPlan(
    { ...layout, findings: [{ ...item, reach: "cross_boundary", impact: "visual" }] },
    [],
    ["reader.ts"],
  );
  expect(descriptionErrors(withFixtureWordBudget(focused), outcome + "\n\n" + visual)).toEqual([]);
  expect(
    descriptionErrors(focused, outcome + "\n\n[Recording](https://example.com)").join(" "),
  ).toContain("Place the required screenshot");
  expect(descriptionErrors(focused, outcome + "\n\n![Invalid](https://?)").join(" ")).toContain(
    "Place the required screenshot",
  );
  const hiddenScreenshot =
    "> <details>\n> <summary>Hidden</summary>\n>\n> " + visual + "\n>\n> </details>";
  expect(descriptionErrors(focused, [outcome, hiddenScreenshot].join("\n\n")).join(" ")).toContain(
    "nested details",
  );
});

function rejectionMessage(operation: Promise<unknown>) {
  return operation.then(
    () => undefined,
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}

test("supporting Markdown carries material evidence without replacing the scan-first visual", () => {
  const plan = withFixtureWordBudget(resolveReviewPlan(layout, [], ["reader.ts"]));
  const callout = "> [!WARNING]\n> **Let assessed requests finish** before rolling back Producer.";
  const table =
    "| Reader version | Saved receipts |\n| --- | --- |\n| Previous | Load normally |\n| Updated | Load normally |";
  const introduction = [
    outcome,
    visual,
    "<!-- review:decision -->",
    "**Use the compatible reader** during staged rollout.",
  ];
  const support = [
    "<!-- review:evidence compatibility -->",
    table,
    "<!-- review:evidence recovery -->",
    callout,
    "- [ ] Replay stored receipts after restarting the worker.",
    "```sh\npublisher review status review-id\n```",
  ];
  const body = [...introduction, ...support].join("\n\n");
  const check = checkReviewDescription(plan, body);
  expect(check.errors).toEqual([]);
  expect(check.structuredDescription.support).toMatchObject({
    "evidence compatibility":
      "Reader version Saved receipts Previous Load normally Updated Load normally",
    "evidence recovery": "Let assessed requests finish before rolling back Producer.",
  });
  expect(check.structuredDescription.visuals).toHaveLength(1);
  expect(checkReviewDescription(plan, body.replace("> [!WARNING]\n> ", "")).visibleWords).toBe(
    check.visibleWords,
  );
  const wrapped = body.replace(
    "**Let assessed requests finish** before rolling back Producer.",
    "Note that assessed requests\n> must finish before rolling back Producer.",
  );
  const line = wrapped.split("\n").findIndex((source) => source.startsWith("> Note")) + 1;
  expect(checkReviewDescription(plan, wrapped).writingFindings).toMatchObject([
    { code: "paragraph_lead", section: "Recovery", line },
  ]);
  expect(
    checkReviewDescription(
      plan,
      [outcome, ...introduction.slice(2), ...support].join("\n\n"),
    ).errors.join(" "),
  ).toContain("immediately after the opening paragraph");
  expect(
    checkReviewDescription(
      plan,
      body.replace("**Let assessed requests finish**", "Note that assessed requests must finish"),
    ).writingFindings,
  ).toMatchObject([{ code: "paragraph_lead", section: "Recovery" }]);
  expect(checkReviewDescription(plan, body.replace("```sh", "```json")).errors).toContain(
    "Fold machine output and code blocks longer than 12 lines.",
  );
  const disguisedDump = [
    "> [!NOTE]",
    "> Output from restart.",
    ">",
    "> ```mermaid",
    ...Array<string>(20).fill("> receipt data"),
    "> ```",
  ].join("\n");
  expect(checkReviewDescription(plan, body + "\n\n" + disguisedDump).errors).toContain(
    "Use a supported Mermaid diagram with visible content.",
  );
});

test("documentation descriptions satisfy their visual and answer contracts", async () => {
  const focusedQuestion = "Where can the owner find the merged PR?";
  const consequentialQuestion = "What does Studio need to use assessed review?";
  const item = layout.findings[0];
  if (item === undefined) {
    throw new Error("Missing test finding");
  }

  const brief = resolveReviewPlan(
    { ...layout, findings: [{ ...item, impact: "behavior", reach: "local" }] },
    [],
    ["reader.ts"],
  );
  const focused = resolveReviewPlan(
    {
      ...layout,
      findings: [{ ...item, impact: "visual", reach: "cross_boundary", question: focusedQuestion }],
    },
    [],
    ["reader.ts"],
  );
  const substantial = resolveReviewPlan(
    {
      ...layout,
      findings: [
        {
          ...item,
          impact: "consumer_contract",
          reach: "cross_boundary",
          question: "What does a retry do after the connection drops?",
        },
      ],
    },
    [],
    ["reader.ts"],
  );
  const critical = resolveReviewPlan(
    {
      ...layout,
      findings: [
        { ...item, impact: "authority", question: "What if the head changes before execution?" },
      ],
    },
    [],
    ["reader.ts"],
  );
  const consequential = resolveReviewPlan(
    {
      ...layout,
      findings: [
        { ...item, question: consequentialQuestion },
        { ...item, id: "queued", question: consequentialQuestion },
      ],
    },
    [],
    ["reader.ts"],
  );
  for (const [plan, expectedLevel, filename, expectedKind] of [
    [brief, "brief", "launcher-fixture.md", undefined],
    [focused, "focused", "notification-preview.md", "screenshot"],
    [substantial, "substantial", "review-retry.md", "comparison"],
    [consequential, "consequential", "assessed-review-intake.md", "comparison"],
    [critical, "critical", "merge-authority.md", "comparison"],
  ] as const) {
    expect(plan.level).toBe(expectedLevel);
    const body = await Bun.file(
      new URL("../docs/review-examples/" + filename, import.meta.url),
    ).text();
    const check = checkReviewDescription(plan, body);
    expect(check.errors).toEqual([]);
    expect(Check(descriptionContract(plan).schema, check.structuredDescription)).toBe(true);
    expect(check.structuredDescription.visuals[0]?.kind).toBe(expectedKind);
    expect(Object.keys(check.structuredDescription.answers)).toHaveLength(plan.unresolved.length);
  }
  const answerPlan = withFixtureWordBudget(focused);
  const answer = "**Open the link** in the first line.";
  const valid = [outcome, visual, "<!-- review:answer receipt -->", answer].join("\n\n");
  expect(checkReviewDescription(answerPlan, valid).valid).toBe(true);
  expect(
    checkReviewDescription(answerPlan, valid.replace(answer, focusedQuestion + " " + answer))
      .errors,
  ).toContain("Start with the answer. The hidden marker already identifies the review question.");
  expect(
    checkReviewDescription(answerPlan, valid + " <!-- review:answer unrelated -->").errors,
  ).toContain("Put review markers on their own lines immediately above the paragraph.");
  const contract = descriptionContract(answerPlan);
  const { structuredDescription } = checkReviewDescription(answerPlan, valid);
  expect(Check(contract.schema, { ...structuredDescription, answers: {} })).toBe(false);
  expect(
    Check(contract.schema, {
      ...structuredDescription,
      visuals: [{ kind: "comparison", label: "Old / new" }],
    }),
  ).toBe(false);
  expect(
    checkReviewDescription(
      answerPlan,
      valid.replace(visual, "[" + visual + "](https://example.com/receipt)"),
    ).valid,
  ).toBe(true);
  expect(
    checkReviewDescription(answerPlan, valid.replace(visual + "\n\n", "") + "\n\n" + visual).valid,
  ).toBe(false);
  expect(
    checkReviewDescription(answerPlan, valid.replace(answer, "To be determined.")).errors.join(" "),
  ).toContain(focusedQuestion);
  expect(
    checkReviewDescription(answerPlan, valid.replace(answer, "— To be determined.")).valid,
  ).toBe(false);
  expect(
    checkReviewDescription(
      answerPlan,
      valid.replace("review:answer receipt", "review:answer unrelated"),
    ).valid,
  ).toBe(false);
  expect(
    checkReviewDescription(
      answerPlan,
      valid + "\n\n<!-- review:answer receipt -->\n\nOpen the link again.",
    ).valid,
  ).toBe(false);
  expect(descriptionTemplate(consequential).split(consequentialQuestion)).toHaveLength(2);
  expect(descriptionTemplate(consequential)).toContain(
    "Start the opening and each marked paragraph or callout",
  );
  const withoutQuestion = resolveReviewPlan(
    { ...layout, findings: [{ ...item, impact: "behavior", reach: "cross_boundary" }] },
    [],
    ["reader.ts"],
  );
  const supporting = "Compare the two receipt states during startup.";
  const placeholderTable =
    "| <!-- Old --> | <!-- New --> |\n| --- | --- |\n| <!-- Before --> | <!-- After --> |";
  expect(
    checkReviewDescription(withoutQuestion, [outcome, placeholderTable, supporting].join("\n\n"))
      .valid,
  ).toBe(false);
  expect(
    checkReviewDescription(
      withoutQuestion,
      [outcome, "```mermaid\nflowchart TD\nthis is not a valid diagram !!!\n```", supporting].join(
        "\n\n",
      ),
    ).valid,
  ).toBe(false);
});

test("scan feedback locates the affected prose and keeps independent word budgets", () => {
  const item = layout.findings[0];
  if (item === undefined) {
    throw new Error("Missing test finding");
  }

  const brief = resolveReviewPlan(
    { ...layout, findings: [{ ...item, impact: "behavior", reach: "local" }] },
    [],
    ["reader.ts"],
  );
  const words = (count: number) => Array.from({ length: count }, () => "receipt").join(" ") + ".";
  expect(checkReviewDescription(brief, words(7)).writingFindings).toMatchObject([
    { code: "description_words", line: 1, words: { actual: 7, min: 8, max: 120 } },
  ]);
  expect(checkReviewDescription(brief, words(8)).valid).toBe(true);
  expect(checkReviewDescription(brief, words(45)).valid).toBe(true);
  for (const actual of [5, 46]) {
    expect(
      checkReviewDescription(brief, words(actual)).writingFindings.filter(
        ({ code }) => code === "opening_words",
      ),
    ).toMatchObject([{ code: "opening_words", line: 1, words: { actual, min: 6, max: 45 } }]);
  }
  expect(
    checkReviewDescription(brief, "One two three four five &amp;.").writingFindings.filter(
      ({ code }) => code === "opening_words",
    ),
  ).toMatchObject([{ code: "opening_words", words: { actual: 5 } }]);
  expect(
    checkReviewDescription(
      brief,
      "Th&#105;s&nbsp;PR updates receipts and restores delivery after retries.",
    ).writingFindings,
  ).toMatchObject([{ code: "paragraph_lead", line: 1 }]);
  expect(
    checkReviewDescription(
      brief,
      "Receipt restoration replays unchanged state after [recovery tests].\n\n[recovery tests]: https://example.com",
    ).valid,
  ).toBe(true);
  expect(
    checkReviewDescription(
      brief,
      [outcome, "> # " + words(100) + "\n> " + visual].join("\n\n"),
    ).errors.join(" "),
  ).toContain("Use paragraphs for review prose.");
  const fold = ["<details>\n<summary>Machine notes</summary>", words(500), "</details>"].join(
    "\n\n",
  );
  expect(checkReviewDescription(brief, [outcome, fold].join("\n\n"))).toMatchObject({
    valid: true,
    visibleWords: 10,
  });
  const longSummary = fold.replace("Machine notes", words(113));
  expect(
    checkReviewDescription(brief, [outcome, longSummary].join("\n\n")).writingFindings,
  ).toMatchObject([
    { code: "description_words", line: 4, words: { actual: 121, min: 8, max: 120 } },
  ]);

  const consequential = resolveReviewPlan(layout, [], ["reader.ts"]);
  const body = [
    "In this PR the receipt reader survives a service restart.",
    "<!-- review:decision -->",
    "**Keep the compatible reader available during staged activation.**",
    "<!-- review:evidence compatibility -->",
    "**Existing readers** still accept stored receipt IDs.",
    "- Retain the saved IDs across versions.\n- Please note that existing workers are supported. [Click here](https://example.com).",
    "<!-- review:evidence recovery -->",
    "**Saved receipts** " + words(75),
    visual,
  ]
    .join("\r\n\r\n")
    .replace(/(?<!\r)\n/gu, "\r\n");
  expect(checkReviewDescription(consequential, body).writingFindings).toMatchObject([
    { code: "paragraph_lead", line: 1 },
    { code: "paragraph_emphasis", section: "Review decision", line: 5 },
    { code: "list_item_lead", line: 12 },
    { code: "link_label", line: 12 },
    { code: "paragraph_words", section: "Recovery", words: { actual: 77, min: 0, max: 75 } },
  ]);

  const draftWithBlocksOf = (count: number) =>
    [
      outcome,
      visual,
      ...["decision", "evidence compatibility", "evidence recovery"].flatMap((marker) => [
        "<!-- review:" + marker + " -->",
        "**Saved receipts** " + words(count - 2),
        words(count),
        words(count),
      ]),
    ].join("\n\n");
  expect(checkReviewDescription(consequential, draftWithBlocksOf(48))).toMatchObject({
    valid: true,
    visibleWords: 440,
  });
  expect(
    checkReviewDescription(consequential, draftWithBlocksOf(72)).writingFindings,
  ).toMatchObject([{ code: "description_words", words: { actual: 656, min: 90, max: 650 } }]);
  const focused = resolveReviewPlan(
    { ...layout, findings: [{ ...item, impact: "behavior", reach: "cross_boundary" }] },
    [],
    ["reader.ts"],
  );
  const diagram = ["```mermaid", "flowchart LR", `Reader --> Receipt["${words(100)}"]`, "```"].join(
    "\n",
  );
  expect(checkReviewDescription(focused, [outcome, diagram, fold].join("\n\n"))).toMatchObject({
    visibleWords: 10,
    structuredDescription: { visuals: [{ kind: "diagram" }] },
    writingFindings: [{ code: "description_words", words: { actual: 10, min: 30, max: 280 } }],
  });
  const crowdedSection = [outcome, visual, "- " + words(37), words(32), words(31)].join("\n\n");
  expect(checkReviewDescription(focused, crowdedSection).writingFindings).toMatchObject([
    { code: "list_item_words", line: 5, words: { actual: 37, min: 0, max: 36 } },
  ]);
});

test("focused descriptions put the outcome and marked answers at the left edge", () => {
  const item = layout.findings[0];
  if (item === undefined) {
    throw new Error("Missing test finding");
  }

  const plan = withFixtureWordBudget(
    resolveReviewPlan(
      {
        ...layout,
        findings: [
          {
            ...item,
            impact: "behavior",
            reach: "cross_boundary",
            question: "What survives a restart?",
          },
        ],
      },
      [],
      ["reader.ts"],
    ),
  );
  const answer = "> [!NOTE]\n> **Saved receipts** load again when the worker restarts.";
  const description = [outcome, visual, "<!-- review:answer receipt -->", answer].join("\n\n");
  expect(checkReviewDescription(plan, description).writingFindings).toEqual([]);
  expect(
    checkReviewDescription(
      plan,
      description
        .replace("**Existing receipts**", "[**Existing receipts**](https://example.com/receipt)")
        .replace("[!NOTE]", "[!NOTE]  "),
    ).writingFindings,
  ).toEqual([]);
  for (const [plain, code] of [
    ["Existing receipts **remain readable** after a worker restart.", "scan_lead"],
    ["**Existing receipts:** readable after a worker restart.", "scan_lead"],
    ["**Existing receipts**. They remain readable after a worker restart.", "scan_lead"],
    ["**Existing receipts**  \nRemain readable after a worker restart.", "scan_lead"],
    ["**Existing receipts** **remain readable** after a worker restart.", "scan_lead"],
    [
      "**Existing receipts** [**remain readable after a worker restart**](https://example.com/receipt).",
      "scan_lead",
    ],
    ["**Existing receipts** ***remain readable after a worker restart***.", "scan_lead"],
    ["**Existing receipts**remain readable after a worker restart.", "scan_lead"],
    [
      "**Existing receipts survive a worker restart** ![Alt text only](https://example.com/receipt.png)",
      "scan_lead",
    ],
    ["**Receipts** remain readable after a worker restart.", "scan_lead_words"],
    [
      "**Existing receipts stored by a worker before a restart** remain readable.",
      "scan_lead_words",
    ],
  ] as const) {
    expect(
      checkReviewDescription(plan, description.replace(outcome, plain)).writingFindings,
    ).toMatchObject([{ code, line: 1 }]);
  }
  expect(
    checkReviewDescription(plan, description.replace("**Saved receipts**", "Saved receipts"))
      .writingFindings,
  ).toMatchObject([{ code: "scan_lead", section: "What survives a restart?", line: 8 }]);
});

function git(root: string, ...args: string[]) {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=Example",
      "-c",
      "user.email=example@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    { cwd: root },
  );
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.toString());
  }

  return result.stdout.toString().trim();
}

test("review intake checks the saved GitHub body against the opted-in target and detects a changed PR", async () => {
  const root = await mkdtemp("/tmp/publisher-intake-");
  try {
    git(root, "init", "-q");
    await mkdir(join(root, ".publisher"));
    const config = { schemaVersion: 1, template: ".github/pull_request_template.md" };
    await writeFile(join(root, ".publisher/pr-contract.json"), JSON.stringify(config));
    const [brief, focused] = defaultReviewPolicy.levels;
    const consequential = defaultReviewPolicy.levels.find(({ id }) => id === "consequential");
    if (brief === undefined || focused === undefined || consequential === undefined) {
      throw new Error("Missing default levels");
    }

    const migration = {
      id: "migration",
      name: "Migration",
      boundaries: [{ id: "retained-state", when: { impact: ["durable_state"], reach: ["local"] } }],
      schema: {
        ...consequential.schema,
        limits: { ...consequential.schema.limits, visibleMin: 50 },
        visual: "optional",
        scanning: { pattern: "f-pattern", blocks: ["opening"], leadWords: { min: 3, max: 4 } },
        sections: [{ id: "rollback", name: "Rollback triggers", format: "table" }],
      },
    };
    const intake = {
      schemaVersion: 3,
      rules: [],
      observedEvidence: { durable_state: ["recovery"] },
      levels: [
        { ...brief, id: "short", name: "Short" },
        {
          ...focused,
          id: "normal",
          name: "Normal",
          boundaries: [{ id: "persisted-data", when: { impact: ["durable_state"] } }],
        },
        migration,
      ],
    };
    const intakeRaw = JSON.stringify(intake);
    await writeFile(join(root, ".publisher/review-intake.json"), intakeRaw);
    git(root, "add", ".");
    git(root, "commit", "-qm", "intake policy");
    const base = git(root, "rev-parse", "HEAD");
    await writeFile(join(root, "reader.ts"), "export const receipt = 1;\n");
    await writeFile(
      join(root, ".publisher/review-intake.json"),
      JSON.stringify({ schemaVersion: 1 }),
    );

    git(root, "add", ".");
    git(root, "commit", "-qm", "new reader");
    const head = git(root, "rev-parse", "HEAD");
    const packet = await reviewPlan(root, base, head);
    expect(packet).toMatchObject({
      policySource: ".publisher/review-intake.json",
      reviewLevels: intake.levels,
    });
    expect((await reviewPlan(root, head, head)).revision.policyDigest).not.toBe(
      packet.revision.policyDigest,
    );
    const file = join(root, "assess.json");
    await writeFile(
      file,
      JSON.stringify({
        revision: packet.revision,
        findings: layout.findings.map((finding) => ({ ...finding, reach: "local" })),
      }),
    );
    const plan = await reviewPlan(root, base, head, file);
    if (plan.kind !== "review_plan") {
      throw new Error("Expected a resolved review plan");
    }

    expect(plan).toMatchObject({
      level: "migration",
      levelName: "Migration",
      evidenceNeeded: [{ kind: "recovery", findings: ["receipt"] }],
      reasons: [{ finding: "receipt", rule: "retained-state", level: "migration" }],
    });
    expect(plan.descriptionTemplate).toContain("<!-- review:section rollback -->");
    const url = "https://github.com/example/project/pull/11";
    let body = outcome;
    let overwrite = false;
    let optedIn = true;
    let remoteIntake = intakeRaw;
    const github = {
      read(path: string) {
        if (path.includes("/contents/")) {
          expect(path).toEndWith("?ref=" + base);
          if (!optedIn) {
            return Promise.reject(new GitHubHTTPError(404));
          }

          return Promise.resolve({
            type: "file",
            encoding: "base64",
            content: Buffer.from(remoteIntake).toString("base64"),
          });
        }

        const snapshot = {
          state: "open",
          draft: false,
          body,
          head: { sha: head, repo: { private: true, visibility: "private" } },
          base: { sha: base, repo: { private: true, visibility: "private" } },
        };
        if (overwrite && optedIn) {
          body += "\n\nEdited after intake.";
        }

        return Promise.resolve(snapshot);
      },
    };
    const check = (assessment?: string) => checkReviewIntake(github, url, root, assessment);
    expect(await rejectionMessage(check())).toContain("requires --assessment");
    expect(await rejectionMessage(check(file))).toContain("Migration review description");
    const support = [
      "<!-- review:decision -->\n\nUse the compatible reader on both sides of the upgrade.",
      "<!-- review:evidence recovery -->\n\nReplay the saved receipt after a restart.",
    ].join("\n\n");
    body = [outcome, support, logs].join("\n\n");
    expect(await rejectionMessage(check(file))).toContain("Expected 3–4");
    body = body.replace(
      outcome,
      "**Stored receipt records** remain readable after a worker restart.",
    );
    expect(await rejectionMessage(check(file))).toContain("rollback triggers");
    body = body.replace(
      logs,
      "<!-- review:section rollback -->\n\nRoll back when the worker cannot read receipts.",
    );
    expect(await rejectionMessage(check(file))).toContain("Use a populated table");
    body = body.replace(
      "Roll back when the worker cannot read receipts.",
      "| Trigger | Action |\n| --- | --- |\n| Worker fails to load receipts | Restore the prior version |",
    );
    expect(await rejectionMessage(check(file))).toContain("Expected 50–650");
    body +=
      "\n\nPublisher can look up the accepted request by ID after a service restart and recover the result for the same Git revision.";
    const checked = checkReviewDescription(plan, body);
    expect(checked.valid).toBe(true);
    expect(checked.structuredDescription.sections["rollback"]).toEqual({
      kind: "table",
      text: "Trigger Action Worker fails to load receipts Restore the prior version",
    });
    expect(
      Check(plan.descriptionContract.schema, { ...checked.structuredDescription, sections: {} }),
    ).toBe(false);
    const prose = { rollback: { kind: "prose", text: "Roll back after a failed restart." } };
    expect(
      Check(plan.descriptionContract.schema, { ...checked.structuredDescription, sections: prose }),
    ).toBe(false);
    expect(await check(file)).toEqual({ targetSha: base, headSha: head, diffBaseSha: base });
    remoteIntake = '{"schemaVersion":1}';
    expect(await rejectionMessage(check(file))).toContain("must match the saved GitHub contract");
    remoteIntake = intakeRaw;
    overwrite = true;
    expect(await rejectionMessage(check(file))).toContain("PR changed during assessment");
    optedIn = false;
    await check();
    expect(parseReviewIntakeContract('{"schemaVersion":1,"$schema":"legacy.json"}')).toMatchObject({
      schemaVersion: 1,
    });
    const legacyLevels = [brief, focused, consequential].map((level) => {
      const { opening, paragraphMax, listItemMax, visible } = level.schema.limits;

      return {
        ...level,
        schema: {
          ...level.schema,
          limits: {
            opening,
            paragraphMax,
            listItemMax,
            visible: level.id === "focused" ? 220 : visible,
          },
        },
      };
    });
    const legacyRaw = JSON.stringify({
      schemaVersion: 2,
      levels: Object.fromEntries(
        legacyLevels.map(({ id, schema }) => [
          id,
          Object.fromEntries(
            Object.entries(schema)
              .filter(([key]) => key !== "sections")
              .sort(([left], [right]) => left.localeCompare(right)),
          ),
        ]),
      ),
      rules: [],
    });
    const legacy = parseReviewIntakeContract(legacyRaw);
    await writeFile(join(root, ".publisher/review-intake.json"), legacyRaw);
    git(root, "add", ".publisher/review-intake.json");
    git(root, "commit", "-qm", "legacy three-level policy");
    const legacyBriefing = await reviewPlan(root, "HEAD", "HEAD");
    expect(legacyBriefing.revision.policyDigest).toBe(
      digest({
        version: 3,
        intake: 2,
        rules: [],
        levels: legacyLevels,
        observedEvidence: defaultReviewPolicy.observedEvidence,
      }),
    );
    const v2Levels = effectiveReviewLevels(legacy);
    expect(v2Levels).toEqual(legacyLevels);
    const v2Plan = resolveReviewPlan(
      {
        ...layout,
        findings: layout.findings.map((finding) => ({ ...finding, reach: "cross_boundary" })),
      },
      [],
      ["reader.ts"],
      { levels: v2Levels, observedEvidence: defaultReviewPolicy.observedEvidence },
    );
    expect(v2Plan).toMatchObject({
      level: "focused",
      reviewTemplate: { limits: { visible: 220 } },
    });
    expect(() =>
      parseReviewIntakeContract(
        JSON.stringify({
          ...intake,
          rules: [{ id: "removed", impact: "behavior", minimum: "focused", evidence: [] }],
        }),
      ),
    ).toThrow("names an unknown level focused");
    expect(() =>
      parseReviewIntakeContract(
        JSON.stringify({ ...intake, levels: [...intake.levels].reverse() }),
      ),
    ).toThrow("Put one unconditional boundary in the first review level");

    const unreachable = {
      ...migration,
      boundaries: [{ id: "no-question", when: { status: ["inferred"], hasQuestion: false } }],
    };
    expect(() =>
      parseReviewIntakeContract(
        JSON.stringify({ ...intake, levels: [intake.levels[0], unreachable] }),
      ),
    ).toThrow("missing questions only match observed");
    const invalid = structuredClone(migration);
    const invalidPolicy = () => JSON.stringify({ ...intake, levels: [intake.levels[0], invalid] });
    invalid.schema.scanning.leadWords.min = 5;
    expect(() => parseReviewIntakeContract(invalidPolicy())).toThrow(
      "Invalid F-pattern lead word range",
    );
    invalid.schema.scanning.leadWords.min = 3;
    invalid.schema.limits.visible = invalid.schema.limits.opening.min;
    expect(() => parseReviewIntakeContract(invalidPolicy())).toThrow("Invalid visible word range");
    invalid.schema.limits.visibleMin = invalid.schema.limits.opening.min;
    expect(() => parseReviewIntakeContract(invalidPolicy())).toThrow(
      "The visible word limit is too small",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
