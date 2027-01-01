import assert from "node:assert/strict";
import { test } from "node:test";
import { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import sage from "../resources/sage-midnight.json" with { type: "json" };
import { handoffOverview } from "../discovery/handoff-overview.ts";
import { createHandoffReview } from "../discovery/handoff-review.ts";
import { draftSchema, planWorkersSchema } from "../planning/plan.ts";
import {
  coveragePropertyCatalog,
  coverageToken,
  pendingCoverageReview,
} from "../socrates/assessment.ts";
import { specRecord, specText, SpecStatus } from "../socrates/spec.ts";

const theme = new Theme(sage.colors, sage.colors, "truecolor");
const draft = draftSchema.parse({
  summary: "Publish the handbook and its search index.",
  pullRequestMerge: "manual",
  tasks: [
    { key: "terms", title: "Define glossary" },
    {
      key: "guide",
      title: "Write handbook",
      blockedBy: ["terms"],
      delivery: "pull-request",
    },
    {
      key: "index",
      title: "Index headings",
      blockedBy: ["terms"],
      delivery: "pull-request",
    },
    { key: "notes", title: "Collect notes" },
  ].map((task) => ({
    ...task,
    description: `Prepare the ${task.key} section.`,
    acceptance: `Verify ${task.key} independently.`,
    check: ["bun", "test", `tests/${task.key}.ts`],
    owns: [`docs/${task.key}.md`],
    requirements: ["R1"],
    assignment: { capability: "standard", reasoning: "high" },
  })),
});
const specification = specRecord.parse({
  status: SpecStatus.Frozen,
  version: 2,
  acceptedRevision: "brief",
  draft: {
    objective: "Publish a searchable handbook.",
    scope: ["Documentation"],
    requirements: [
      {
        id: "R1",
        outcome: "Find each section",
        acceptance: "Search returns matching headings",
      },
      {
        id: "R2",
        outcome: "Keep headings legible when the reader switches to a much narrower window",
        acceptance: "Headings wrap without losing words",
      },
    ],
    decisions: [
      {
        id: "D1",
        decision: "Publish the guide and index separately",
        disposition: "resolved",
        basis: "decided",
        evidence: "Owner approved both PRs",
        uncertainty: "None",
      },
    ],
    deliveryPolicy: {
      decisionId: "D1",
      pullRequests: "selected",
      publish: ["guide", "index"],
      merge: "manual",
    },
    blockingQuestions: [],
    coverage: {
      domains: [],
      assessments: coveragePropertyCatalog
        .filter(({ domain }) => domain === "universal")
        .map(({ id }) => ({
          propertyId: id,
          status: "satisfied",
          reason: `The operator reviewed ${id} against R1.`,
        })),
    },
  },
});
specification.coverageRevision = coverageToken(specification);

function review(height: number, project = "/work/handbook", guidance?: string[]) {
  const decisions: boolean[] = [];
  const component = createHandoffReview(
    {
      title: "Handbook",
      draft,
      specification,
      project,
      sourceId: "handbook-source",
      profile: "personal",
      execution: "background",
      guidance,
      workers: planWorkersSchema.parse({
        terms: { provider: "openai-codex", model: "reviewer", reasoning: "high" },
      }),
    },
    theme,
    () => height,
    (approved) => {
      decisions.push(approved);
    },
    () => undefined,
  );
  return { component, decisions };
}

await test("handoff preview shows the pinned guidance scope before confirmation", () => {
  const { component } = review(40, "/work/handbook", [
    "enforce · 0123456789ab",
    "guide · AGENTS.md, .agents/skills/testing",
  ]);
  const plain = component.render(122).map(stripTerminalSequences).join("\n");
  assert.match(plain, /Guidance +enforce · 0123456789ab/u);
  assert.match(plain, /guide · AGENTS\.md, \.agents\/skills\/testing/u);
});

await test("the handoff opens on the dependency graph and PR contents in the Studio palette", () => {
  const { component } = review(35);
  const rows = component.render(122);
  assert.equal(rows.length, 35);
  assert.ok(rows.every((row) => visibleWidth(row) === 122));
  const plain = rows.map(stripTerminalSequences).join("\n");
  assert.match(plain, /Approve Handbook/u);
  const title = "Approve Handbook";
  const header = [
    theme.fg("border", "╭─ "),
    theme.inverse(theme.fg("borderAccent", theme.bold(title))),
    theme.fg("border", ` ${"─".repeat(122 - 5 - title.length)}╮`),
  ].join("");
  assert.ok((rows[0] ?? "").includes(header));
  for (const task of draft.tasks) {
    assert.ok(plain.includes(task.title), task.key);
  }
  assert.match(plain, /Write handbook[^\n]*\n[^\n]*After {2}Define glossary/u);
  assert.match(plain, /R1 {2}Find each section/u);
  assert.match(plain, /◆ Frozen.*13 satisfied/u);
  const heading = rows
    .map(stripTerminalSequences)
    .find((row) => row.includes("Implementation") && row.includes("Delivery"));
  assert.ok(heading !== undefined);
  const deliveryStart = heading.indexOf("Delivery");
  const contents = rows
    .map((row) => stripTerminalSequences(row).slice(deliveryStart, -1).trim())
    .filter(Boolean)
    .join("\n");
  assert.match(
    contents,
    /Write handbook\nAlso includes Define glossary\nIndex headings\nAlso includes Define glossary\nStays local\nCollect notes\n/u,
  );
  assert.match(plain, /manual/iu);
  assert.doesNotMatch(plain, /Verify notes independently|Enter to create tasks and implement/u);
  const footer = rows.at(-2) ?? "";
  assert.ok(
    footer.includes(
      theme.inverse(theme.fg("success", theme.bold(" Enter to review specification "))),
    ),
  );
  assert.ok(footer.includes(theme.inverse(theme.fg("error", theme.bold(" Esc to cancel ")))));
  assert.match(stripTerminalSequences(rows.at(-1) ?? ""), /^╰─+╯$/u);
});

await test("a held bead keeps its prerequisite and distinguishes matching titles", () => {
  const duplicateTitles = {
    ...draft,
    tasks: draft.tasks.map((task) => ({
      ...task,
      title: task.key === "terms" || task.key === "notes" ? "Prepare text" : task.title,
      ...(task.key === "guide" ? { hold: true as const } : {}),
    })),
  };
  const overview = handoffOverview(theme, 118, duplicateTitles, specification)
    .map(stripTerminalSequences)
    .join("\n");
  assert.match(overview, /On hold.*After {2}Prepare text \(terms\)/u);
  assert.match(overview, /Stays local.*\n.*Prepare text \(notes\)/u);
});

await test("a follow-up keeps the existing property evidence visible in the handoff overview", () => {
  const pending = {
    ...specification,
    pendingReview: pendingCoverageReview(specification, {
      timestamp: 1,
      content: "Which PR will contain the glossary?",
    }),
  };
  const overview = handoffOverview(theme, 110, draft, pending)
    .map(stripTerminalSequences)
    .join("\n");
  assert.match(overview, /13 satisfied/u);
  assert.doesNotMatch(overview, /recheck/u);
});

await test("the approval distinguishes exact target paths containing control characters and literal escapes", () => {
  for (const [project, expected] of [
    ["/work/\x1b[31mproject", "/work/\\u001b[31mproject"],
    ["/work/\\u001b[31mproject", "/work/\\\\u001b[31mproject"],
  ] as const) {
    const { component } = review(35, project);
    const frame = component.render(122).map(stripTerminalSequences).join("\n");
    assert.ok(frame.includes(expected), frame);
  }
});

await test("paging a narrow handoff exposes the full reviewed scope before an explicit confirmation", () => {
  const { component, decisions } = review(17);
  const pages: string[] = [];
  const width = 51;
  for (let page = 0; page < 100; page++) {
    const rows = component.render(width);
    assert.ok(rows.length === 17 && rows.every((row) => visibleWidth(row) === width));
    const frame = rows.map(stripTerminalSequences).join("\n");
    pages.push(frame);
    if (frame.includes("Enter to create tasks and implement")) {
      const approve = theme.inverse(
        theme.fg("success", theme.bold(" Enter to create tasks and implement ")),
      );
      assert.ok(rows.some((row) => row.includes(approve)));
      break;
    }

    component.handleInput("\r");
    component.handleInput("\r");
    assert.deepEqual(decisions, [], "queued input cannot approve an unseen page");
  }
  assert.match(pages.at(-1) ?? "", /Enter to create tasks and implement/u);
  const transcript = pages.join("\n");
  for (const required of [
    "Publish a searchable handbook.",
    "handbook-source",
    "/work/handbook",
    "personal",
    "background",
    "• Documentation",
    "• R1  Find each section",
    "• D1  Publish the guide and index",
    "Included in PR · Write handbook",
    "R1  Find each section",
    "After  Define glossary",
    "Stays local",
    "docs/guide.md",
  ]) {
    assert.ok(transcript.includes(required), required);
  }
  assert.doesNotMatch(
    transcript,
    /Search returns matching headings|Verify notes independently|tests\/index\.ts|Controller check/u,
  );
  assert.doesNotMatch(transcript, /Worker {2}/u);
  assert.match(specText(specification), /^Morris v2 · frozen\n/u);
  assert.match(specText(specification), /Acceptance · Search returns matching headings/u);
  component.handleInput("\r");
  component.handleInput("\r");
  assert.deepEqual(decisions, [true], "approval is emitted once");
});

await test("spec headings, worker pills and owned-file hyperlinks survive review framing", () => {
  const { component } = review(18, "/work/hand book");
  const frames: string[] = [];
  for (let page = 0; page < 80; page++) {
    const rows = component.render(69);
    assert.ok(rows.every((row) => visibleWidth(row) <= 69));
    frames.push(...rows);
    if (rows.some((row) => row.includes("Enter to create tasks and implement"))) {
      break;
    }

    component.handleInput("\r");
  }
  for (const heading of ["Scope", "Requirements", "Decisions"]) {
    assert.ok(
      frames.some((row) => row.includes(theme.fg("accent", theme.bold(heading)))),
      heading,
    );
  }
  assert.ok(
    frames.some((row) =>
      row.includes(theme.getBgAnsi("selectedBg") + theme.fg("accent", theme.bold(" standard "))),
    ),
  );
  assert.ok(
    frames.some((row) =>
      row.includes(
        theme.getBgAnsi("selectedBg") + theme.fg("thinkingHigh", theme.bold(" high reasoning ")),
      ),
    ),
  );
  assert.ok(
    frames.some((row) =>
      row.includes(
        theme.getBgAnsi("selectedBg") + theme.fg("muted", theme.bold(" openai-codex/reviewer ")),
      ),
    ),
  );
  for (const path of ["docs/terms.md", "docs/guide.md", "docs/index.md", "docs/notes.md"]) {
    assert.ok(
      frames.some((row) => row.includes(`\x1b]8;;file:///work/hand%20book/${path}\x1b\\`)),
      path,
    );
  }
});

await test("Escape can cancel both the first page and the final confirmation", () => {
  for (const atEnd of [false, true]) {
    const { component, decisions } = review(30);
    for (let page = 0; page < 100; page++) {
      const frame = component.render(100).map(stripTerminalSequences).join("\n");
      if (!atEnd || frame.includes("Enter to create tasks and implement")) {
        break;
      }

      component.handleInput("\r");
    }
    component.handleInput("\x1b");
    assert.deepEqual(decisions, [false]);
  }
});

await test("a wrapped action hint never strands approval in a narrow split", () => {
  const { component, decisions } = review(15);
  let last = "";
  for (let page = 0; page < 100 && decisions.length === 0; page++) {
    const rows = component.render(35);
    last = rows.map(stripTerminalSequences).join("\n");
    assert.ok(rows.length === 15 && rows.every((row) => visibleWidth(row) === 35));
    component.handleInput("\r");
  }
  assert.deepEqual(decisions, [true], last);
});

await test("a pane too small for evidence still masks the lead and only permits cancellation", () => {
  const { component, decisions } = review(4);
  const rows = component.render(18);
  assert.ok(rows.length === 4 && rows.every((row) => visibleWidth(row) === 18));
  assert.match(rows.map(stripTerminalSequences).join("\n"), /Esc to cancel/u);
  component.handleInput("\r");
  assert.deepEqual(decisions, []);
  component.handleInput("\x1b");
  assert.deepEqual(decisions, [false]);
});

await test("handoff rules separate requirements and bead details without interrupting wrapped text", () => {
  const { component } = review(100);
  const width = 50;
  const rule = theme.fg("borderMuted", "─".repeat(width - 4));
  const lines = (rows: string[]) =>
    rows.slice(3, -1).map((row) => stripTerminalSequences(row).slice(2, -2).trim());
  const isRule = (line: string) => /^─+$/u.test(line);
  assert.ok(lines(component.render(width)).every((line) => !isRule(line)));
  component.handleInput("\r");
  const spec = component.render(width);
  assert.equal(spec.filter((row) => row.includes(rule)).length, 1);
  assert.match(
    lines(spec).join("\n"),
    /Requirements\n• R1 {2}Find each section\n─+\n• R2 {2}Keep headings legible when the reader\nswitches to a much narrower window\n\nDecisions/u,
  );
  component.handleInput("\r");
  const details = component.render(width);
  assert.equal(details.filter((row) => row.includes(rule)).length, draft.tasks.length - 1);
  assert.match(lines(details).join("\n"), /Delivery {2}Stays local\n─+\nWrite handbook/u);
});
