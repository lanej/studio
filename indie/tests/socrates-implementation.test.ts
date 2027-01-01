import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { HandoffPhase, LocalTaskStatus } from "../discovery/model.ts";
import {
  configSchema,
  exampleConfig,
  DefaultProvider,
  ModelCapability,
  ReasoningLevel,
  runtimeProjectSchema,
  workerForTask,
} from "../config.ts";
import { LeadMode, draftSchema, planDigest } from "../planning/plan.ts";
import { beadSchema } from "../tasks/service-contracts.ts";
import { TaskBeads } from "../tasks/service.ts";
import { SpecStatus, specRecord } from "../socrates/spec.ts";
import { coverageFresh, coverageToken } from "../socrates/assessment.ts";
import {
  ImplementationPhase,
  ImplementationState,
  assessmentRevision,
  implementationPresentation,
  implementationObservationKey,
  implementationRead,
  readImplementation,
  type ImplementationSource,
  type ImplementationObservation,
} from "../socrates/implementation.ts";
import {
  fitSidebarGraph,
  renderSidebarGraph,
  renderSocratesDock,
  renderStatusSidebar,
} from "../socrates/sidebar.ts";
import { renderBeadProgress } from "../socrates/bead-progress.ts";
import { implementationColumn } from "../socrates/columns.ts";
import { socratesPresentation } from "../socrates/presentation.ts";
import { createImplementationWatch } from "../socrates/implementation-watch.ts";

const revision = randomUUID();
const projectId = randomUUID();
const authority = { url: "http://127.0.0.1:9", projectId };
const draft = draftSchema.parse({
  summary: "Recover transcripts without losing evidence.",
  tasks: [
    {
      key: "restore",
      title: "Restore transcripts",
      description: "Read the saved archive.",
      acceptance: "Recovered bytes match the original.",
      requirements: ["R1"],
      assignment: { capability: "advanced", reasoning: "high" },
    },
    {
      key: "verify",
      title: "Verify recovery",
      description: "Exercise interrupted sessions.",
      acceptance: "Interrupted recovery remains repeatable.",
      requirements: ["R1"],
      blockedBy: ["restore"],
    },
  ],
});
const specification = specRecord.parse({
  status: SpecStatus.Frozen,
  version: 1,
  acceptedRevision: revision,
  draft: null,
});
const proposed: ImplementationSource = {
  revision,
  specification,
  leadPlan: { mode: LeadMode.Planning, draft },
};
const digest = planDigest(draft);
const approved: ImplementationSource = {
  ...proposed,
  approved: digest,
  graph: { root: "bd-root", restore: "bd-restore", verify: "bd-verify" },
  handoff: {
    operation: randomUUID(),
    revision,
    digest,
    phase: HandoffPhase.Complete,
    workers: {
      restore: {
        provider: DefaultProvider.ChatGPTSubscription,
        model: "fixture-advanced",
        reasoning: ReasoningLevel.High,
      },
    },
    target: {
      ...runtimeProjectSchema.parse({
        root: "/project",
        source: authority,
        base: "main",
        beadsWorkspace: "/project",
        beadsDatabase: "fixture",
      }),
      id: projectId,
    },
  },
};

function observed(key: string, status: string) {
  return beadSchema.parse({
    id: `bd-${key}`,
    title: key,
    status,
    revision: "native-version",
    metadata: {
      "studio.graph": revision,
      "studio.approval": digest,
      "studio.task": { key },
    },
  });
}

await test("a frozen specification and proposed breakdown never imply execution", () => {
  const display = implementationPresentation(proposed);
  assert.equal(display.phase, ImplementationPhase.Proposed);
  assert.equal(display.label, "Review properties");
  assert.equal(display.counts[ImplementationState.Proposed], 2);
  assert.equal(display.counts[ImplementationState.InProgress], 0);
  assert.equal(implementationRead(proposed), undefined);
  assert.deepEqual(
    display.rows.map(({ wave }) => wave),
    [1, 2],
  );
  assert.match(
    display.rows[1]?.details ?? "",
    /Requirements · R1 · Definition unavailable in the saved specification/u,
  );
  assert.match(display.rows[1]?.details ?? "", /Depends on · restore/u);
  assert.match(display.rows[0]?.details ?? "", /Worker · advanced\nReasoning · high/u);
});

const plain = (value: string) => value;
const sidebarTheme = {
  accent: plain,
  bold: plain,
  muted: plain,
  success: plain,
  error: plain,
  warning: plain,
  selected: plain,
  lane: (_lane: number, value: string) => value,
};

await test("local progress replaces the empty specification and keeps the current task visible when clipped", () => {
  const view = (verify: LocalTaskStatus, plan = draft) =>
    socratesPresentation(
      {
        id: "local",
        label: draft.summary,
        revision,
        leadPlan: { mode: LeadMode.Planning, draft: plan },
        localProgress: { restore: LocalTaskStatus.Done, verify },
      },
      { working: false, paused: false },
    );
  const snapshot = view(LocalTaskStatus.InProgress);
  for (const columns of [snapshot.columns, snapshot.dockColumns]) {
    assert.deepEqual(
      columns.map((column) => column.id),
      ["implementation"],
    );
  }
  const text = renderStatusSidebar(snapshot, sidebarTheme, 44, 8).join("\n");
  assert.match(text, /1\/2 done.*50%/u);
  assert.ok(text.includes("✓  Restore transcripts"));
  assert.ok(text.includes("◐  Verify recovery"));
  assert.doesNotMatch(text, /Specification/u);
  assert.ok(
    renderStatusSidebar(snapshot, sidebarTheme, 44, 4)
      .join("\n")
      .includes("In progress  Verify recovery"),
  );
  const longer = view(LocalTaskStatus.InProgress, {
    ...draft,
    tasks: [
      ...draft.tasks,
      ...draft.tasks.map((task) => ({
        ...task,
        key: `later-${task.key}`,
        title: "Publish after review",
        blockedBy: ["verify"],
      })),
    ],
  });
  for (let height = 3; height <= 12; height++) {
    const lines = renderStatusSidebar(longer, sidebarTheme, 44, height);
    assert.equal(lines.filter((line) => line.includes("Verify recovery")).length, 1);
  }
  const blocked = renderSocratesDock(view(LocalTaskStatus.Blocked), sidebarTheme, 40, 2, false);
  assert.match(blocked.join("\n"), /Local plan.*1\/2 done.*50%\n× Blocked {2}Verify recovery/u);
  const complete = renderSocratesDock(view(LocalTaskStatus.Done), sidebarTheme, 40, 2, false);
  assert.match(complete.join("\n"), /2\/2 done.*100%/u);
  assert.equal(complete.length, 1);
  assert.equal(
    implementationPresentation({ ...proposed, localProgress: { restore: LocalTaskStatus.Done } })
      .counts[ImplementationState.Closed],
    0,
  );
});

await test("the local plan sidebar uses spare rows for the full summary and task titles", () => {
  const summary =
    "Add read-only Jira Service Management Cloud Assets to the existing command line client and verify the compiled binary.";
  const titles = [
    "Pin the supported Assets wire contract and credentials",
    "Resolve the Cloud site and workspace with an Assets client",
  ];
  const implementation = implementationPresentation({
    revision,
    leadPlan: {
      mode: LeadMode.Planning,
      draft: {
        ...draft,
        summary,
        tasks: draft.tasks.map((task, i) => ({ ...task, title: titles[i] ?? task.title })),
      },
    },
  });
  const snapshot = {
    implementation,
    dockColumns: [implementationColumn(implementation)],
    prioritizeSpecification: false,
  };
  for (const width of [56, 36]) {
    const rows = renderStatusSidebar(snapshot, sidebarTheme, width, 18);
    assert.ok(rows.every((line) => visibleWidth(line) === width));
    const content = rows.map((line) => line.slice(2).trimEnd());
    assert.equal(content[2], "");
    const heading = content.indexOf("Summary");
    assert.ok(heading > 3);
    assert.equal(content[heading - 1], "");
    const tasks = content.slice(3, heading - 1).map((line) =>
      line
        .replace(/^[│○]/u, "")
        .replace(/✧ A ▆$/u, "")
        .trim(),
    );
    assert.equal(tasks.filter(Boolean).join(" "), titles.join(" "));
    assert.equal(
      content
        .slice(heading + 1)
        .filter(Boolean)
        .join(" "),
      summary,
    );
  }
  const graph = renderSidebarGraph(implementation, sidebarTheme, 20);
  const short = fitSidebarGraph(graph, 3, sidebarTheme);
  assert.equal(short.length, 3);
  assert.match(short[1] ?? "", /…$/u);
  assert.equal(short[2], "+1 more · /plan");
  assert.ok(short.every((line) => visibleWidth(line) <= 20));
  const single = renderSidebarGraph(
    { ...implementation, rows: implementation.rows.slice(0, 1) },
    sidebarTheme,
    20,
  );
  assert.match(fitSidebarGraph(single, 2, sidebarTheme).at(-1) ?? "", /…$/u);
});

await test("local plans prioritize whole tasks and separate long context from the checklist", () => {
  const summary =
    "Restore saved transcripts without dropping evidence. Keep a copy of each archive before restoring it. Verify the result against the original.";
  const implementation = implementationPresentation({
    revision,
    leadPlan: { mode: LeadMode.Planning, draft: { ...draft, summary } },
  });
  const view = (width: number, height: number, text = summary) => {
    const snapshot = {
      implementation,
      dockColumns: [{ ...implementationColumn(implementation), summary: text }],
      prioritizeSpecification: false,
    };
    const rows = renderStatusSidebar(snapshot, sidebarTheme, width, height);
    assert.equal(rows.length, height);
    assert.ok(rows.every((line) => visibleWidth(line) === width));
    return rows.map((line) => line.slice(2).trimEnd());
  };
  const wide = view(76, 18);
  assert.equal(wide[2], "");
  assert.match(wide[3] ?? "", /^○ {2}Restore transcripts +✧ A ▆$/u);
  assert.deepEqual(wide.slice(4, 8), ["│", "○  Verify recovery", "", "Summary"]);
  assert.doesNotMatch(wide.join("\n"), /advanced|high/u);
  const points = view(44, 18).slice(8).filter(Boolean);
  assert.equal(points.map((line) => line.slice(2)).join(" "), summary);
  assert.equal(points.filter((line) => line.startsWith("• ")).length, 3);
  assert.equal(points[1]?.startsWith("  "), true);
  assert.deepEqual(view(44, 12, "First line\nSecond line").slice(8, 10), [
    "First line",
    "Second line",
  ]);
  const clipped = view(44, 9).at(-1);
  assert.match(clipped ?? "", /^• .*…$/u);
  for (let height = 5; height <= 8; height++) {
    const tight = view(76, height).join("\n");
    assert.match(tight, /Restore transcripts +✧ A ▆\n│\n○ {2}Verify recovery/u);
    assert.doesNotMatch(tight, /Summary|advanced/u);
  }
  assert.ok(view(76, 4).includes("+1 more · /plan"));
  assert.match(
    renderSidebarGraph(implementationPresentation(proposed), sidebarTheme, 76).lines[0] ?? "",
    /advanced · high/u,
  );
});

await test("local worker settings stay aligned when task titles wrap", () => {
  const tasks = [
    { capability: "fast", reasoning: "minimal", title: "Inspect archived data" },
    {
      capability: "standard",
      reasoning: "medium",
      title: "Restore all archived records including 東京 shipments",
    },
    { capability: "advanced", reasoning: "high", title: "Verify all rows" },
    { capability: "standard", reasoning: "off", title: "Write the report" },
  ].map(({ capability, reasoning, title }, i) => ({
    key: `task${String(i)}`,
    title,
    description: title,
    acceptance: title,
    assignment: { capability, reasoning },
    blockedBy: i === 0 ? [] : [`task${String(i - 1)}`],
  }));
  const implementation = implementationPresentation({
    revision,
    leadPlan: {
      mode: LeadMode.Planning,
      draft: draftSchema.parse({ summary: "Restore archives", tasks }),
    },
  });
  const narrow = renderSidebarGraph(implementation, sidebarTheme, 24);
  assert.match(fitSidebarGraph(narrow, 2, sidebarTheme)[0] ?? "", /… +✧ F ▁$/u);
  for (const width of [33, 40, 69]) {
    const graph = renderSidebarGraph(implementation, sidebarTheme, width);
    assert.ok(graph.lines.every((line) => visibleWidth(line) <= width));
    const labels = graph.lines.filter((line) => line.includes("✧"));
    assert.deepEqual(
      labels.map((line) => line.slice(-5)),
      ["✧ F ▁", "✧ S ▄", "✧ A ▆", "✧ S  "],
    );
    assert.ok(labels.every((line) => visibleWidth(line) === width));
    const text = graph.lines
      .map((line) => line.replace(/✧.*$/u, "").slice(3).trim())
      .filter(Boolean)
      .join(" ");
    assert.equal(text, tasks.map((task) => task.title).join(" "));
  }
});

await test("draft labels follow worker configuration while approved models stay pinned", () => {
  const profile = configSchema.parse({
    profile: {
      ...exampleConfig.profile,
      worker: { provider: "fixture", model: "openai.gpt-6.1-sol", reasoning: "off" },
      workerModels: { advanced: { provider: "fixture", model: "gpt-6.1-astra" } },
    },
  }).profile;
  assert.ok(profile);
  const source: ImplementationSource = {
    revision,
    leadPlan: { mode: LeadMode.Planning, draft },
    workerProfile: profile,
  };
  const plan = implementationPresentation(source);
  assert.deepEqual(plan.rows[0]?.worker, workerForTask(profile, draft.tasks[0]?.assignment));
  assert.deepEqual(plan.rows[1]?.worker, profile.worker);
  assert.match(plan.rows[0].details, /Model · fixture\/gpt-6.1-astra/u);
  const lines = renderSidebarGraph(plan, sidebarTheme, 50).lines;
  assert.match(lines[0] ?? "", /⊛ 6\.1 \uF005 ▆$/u);
  assert.match(lines[2] ?? "", /⊛ 6\.1 \uE30D *$/u);
  const pinned = implementationPresentation({ ...approved, workerProfile: profile });
  assert.equal(pinned.rows[0]?.worker?.model, "fixture-advanced");
  assert.equal(pinned.rows[1]?.worker, undefined);
  assert.match(renderSidebarGraph(pinned, sidebarTheme, 50).lines[0] ?? "", /fixture-advanced ▆$/u);
  const unresolved = implementationPresentation({
    ...source,
    workerProfile: { ...profile, workerModels: {} },
  });
  assert.equal(unresolved.rows[0]?.worker, undefined);
  assert.match(renderSidebarGraph(unresolved, sidebarTheme, 50).lines[0] ?? "", /✧ A ▆$/u);
  assert.throws(
    () =>
      workerForTask(profile, { capability: ModelCapability.Fast, reasoning: ReasoningLevel.Low }),
    /Configure the fast worker/u,
  );
});

await test("long custom worker names leave space for wrapped titles and reasoning", () => {
  const model = "team/very-long-configured-model-name-v3";
  const workerProfile = configSchema.parse({
    profile: {
      ...exampleConfig.profile,
      workerModels: { advanced: { provider: "fixture", model } },
    },
  }).profile;
  const plan = implementationPresentation({
    revision,
    leadPlan: { mode: LeadMode.Planning, draft },
    workerProfile,
  });
  const graph = renderSidebarGraph(plan, sidebarTheme, 33);
  assert.ok(graph.lines.every((line) => visibleWidth(line) <= 33));
  assert.match(stripTerminalSequences(graph.lines[0] ?? ""), /team\/.*… ▆$/u);
  assert.ok(plan.rows[0]?.details.includes(model) === true);
});

await test("sidebar draws dependency forks and joins, clipping at task boundaries", () => {
  const theme = sidebarTheme;
  const tasks = [
    { key: "merge", title: "Verify together", blockedBy: ["mac", "linux"] },
    { key: "setup", title: "Prepare", blockedBy: [] },
    { key: "mac", title: "Run on macOS", blockedBy: ["setup"] },
    { key: "linux", title: "Run on Linux", blockedBy: ["setup"] },
  ].map((task) => ({
    ...task,
    description: task.title,
    acceptance: task.title,
  }));
  const implementation = implementationPresentation({
    revision,
    leadPlan: {
      mode: LeadMode.Planning,
      draft: draftSchema.parse({ summary: "Portability check", tasks }),
    },
  });
  const graph = renderSidebarGraph(implementation, theme, 35);
  assert.deepEqual(
    graph.lines.map((line) => line.trimEnd()),
    [
      "○    Prepare",
      "├─╮",
      "○ │  Run on macOS",
      "│ │",
      "│ ○  Run on Linux",
      "├─╯",
      "○    Verify together",
    ],
  );
  assert.deepEqual(graph.nodeEnds, [1, 3, 5, 7]);
  // If the next task cannot fit with its connector and overflow count,
  // stop at the previous task. At seven rows the whole graph fits exactly.
  for (const [height, expected] of [
    [0, []],
    [1, graph.lines.slice(0, 1)],
    [2, [...graph.lines.slice(0, 1), "+3 more · /plan"]],
    [3, [...graph.lines.slice(0, 1), "+3 more · /plan"]],
    [4, [...graph.lines.slice(0, 3), "+2 more · /plan"]],
    [5, [...graph.lines.slice(0, 3), "+2 more · /plan"]],
    [6, [...graph.lines.slice(0, 5), "+1 more · /plan"]],
    [7, graph.lines],
  ] as const) {
    assert.deepEqual(fitSidebarGraph(graph, height, theme), expected);
  }
  const snapshot = {
    implementation,
    dockColumns: [implementationColumn(implementation)],
    prioritizeSpecification: false,
  };
  const sidebar = renderStatusSidebar(snapshot, theme, 35, 24).join("\n");
  assert.match(sidebar, /├─╮/u);
  assert.match(sidebar, /├─╯/u);
  assert.doesNotMatch(sidebar, /Wave|Local integration/u);
  for (const row of implementation.rows) {
    row.state = ImplementationState.Closed;
  }
  const live = renderSidebarGraph(implementation, theme, 35);
  assert.equal(live.lines[2], "✓ │  Run on macOS");
  assert.equal(renderSidebarGraph(implementation, theme, 17).lines[2], "✓ │  Run on macOS");
  assert.equal(live.lines[1], graph.lines[1]);
  assert.equal(live.lines[5], graph.lines[5]);
  const narrow = renderSidebarGraph(implementation, theme, 15);
  assert.deepEqual(
    narrow.lines.map((line) => line.trimEnd()),
    [
      "✓    Prepare",
      "├─╮",
      "✓ │  Run on",
      "│ │  macOS",
      "│ ✓  Run on",
      "│ │  Linux",
      "├─╯",
      "✓    Verify",
      "     together",
    ],
  );
  assert.deepEqual(fitSidebarGraph(narrow, 4, theme), ["✓    Prepare", "+3 more · /plan"]);
  assert.deepEqual(fitSidebarGraph(narrow, 5, theme), [
    ...narrow.lines.slice(0, 4),
    "+2 more · /plan",
  ]);
  assert.deepEqual(fitSidebarGraph(narrow, 8, theme), [
    ...narrow.lines.slice(0, 6),
    "+1 more · /plan",
  ]);
});

await test("linked native bead states remain independent of approval and dependencies", () => {
  const request = implementationRead(approved);
  assert.ok(request !== undefined);
  assert.deepEqual(request.authority, authority);
  assert.deepEqual(request.ids, ["bd-restore", "bd-verify"]);
  const loading = implementationPresentation(approved);
  assert.equal(loading.phase, ImplementationPhase.Loading);
  assert.equal(loading.counts[ImplementationState.Unknown], 2);
  assert.match(loading.rows[0]?.details ?? "", /Model · openai-codex\/fixture-advanced/u);
  const display = implementationPresentation(approved, {
    key: request.key,
    state: "current",
    tasks: [observed("restore", "closed"), observed("verify", "open")],
  });
  assert.equal(display.phase, ImplementationPhase.Tracking);
  assert.equal(display.specificationVersion, 1);
  assert.equal(display.rows[0]?.status, "Closed");
  assert.equal(display.rows[1]?.status, "Open");
  assert.equal(display.counts[ImplementationState.Closed], 1);
  assert.equal(display.counts[ImplementationState.Open], 1);
  assert.equal(display.counts[ImplementationState.InProgress], 0);
});

await test("linked beads wrap in plan order within the available columns and rows", () => {
  const identity = (s: string) => s;
  const theme = {
    bold: identity,
    muted: identity,
    success: identity,
    accent: identity,
    selected: identity,
    error: identity,
    warning: identity,
    lane: (_: number, s: string) => s,
  };
  const request = implementationRead(approved);
  assert.ok(request !== undefined);
  const impl = implementationPresentation(approved, {
    key: request.key,
    state: "current",
    tasks: [observed("restore", "closed"), observed("verify", "in_progress")],
  });
  const [closed, active] = impl.rows;
  assert.ok(closed !== undefined && active !== undefined);
  const open = { ...closed, state: ImplementationState.Open };
  const eleven = {
    ...impl,
    rows: [
      closed,
      active,
      ...Array.from({ length: 9 }, (_, index) => ({
        ...open,
        id: `task-${String(index)}`,
      })),
    ],
  };
  assert.deepEqual(renderBeadProgress(eleven, theme, 48, 3), ["Beads  ●◐○○○○○○○○", "       ○"]);
  assert.deepEqual(renderBeadProgress(eleven, theme, 11, 3), [
    "Beads  ●◐○○",
    "       ○○○○",
    "       ○○○",
  ]);
  assert.deepEqual(renderBeadProgress(eleven, theme, 48, 1), ["Beads  ●◐○○○○○○○○ +1"]);
  assert.deepEqual(renderBeadProgress(eleven, theme, 11, 1), ["Beads  +11"]);
  assert.deepEqual(renderBeadProgress(implementationPresentation(approved), theme, 40, 3), []);
  assert.deepEqual(renderBeadProgress(eleven, theme, 0, 3), []);
  const large = { ...eleven, rows: Array.from({ length: 61 }, () => active) };
  const rows = renderBeadProgress(large, theme, 40, 20);
  assert.equal(rows.length, 3);
  assert.equal(rows.at(-1), "       ◐◐◐◐◐◐◐◐◐◐ +31");
  const snapshot = {
    implementation: eleven,
    prioritizeSpecification: false,
    dockColumns: [implementationColumn(eleven)],
  };
  assert.deepEqual(
    renderSocratesDock(snapshot, theme, 48, 1, false),
    renderBeadProgress(eleven, theme, 48, 1),
  );
  assert.match(renderStatusSidebar(snapshot, theme, 45, 14).join("\n"), /Beads {2}●◐○○○○○○○○/u);
  const linked = socratesPresentation(
    { ...approved, id: "linked", label: "Restore transcripts" },
    { working: true, paused: false },
    {
      key: request.key,
      state: "current",
      tasks: [observed("restore", "closed"), observed("verify", "in_progress")],
    },
  );
  assert.deepEqual(renderSocratesDock(linked, theme, 57, 3, false), ["Beads  ●◐"]);
  for (const rows of [
    renderStatusSidebar(linked, theme, 57, 12),
    renderSocratesDock(linked, theme, 57, 8, true),
  ]) {
    assert.doesNotMatch(rows.join(" "), /Specification/u);
    assert.match(rows.join(" "), /Implementation.*Restore transcripts.*Verify recovery/u);
  }
  const partial = implementationPresentation(approved, {
    key: request.key,
    state: "current",
    tasks: [observed("restore", "closed")],
  });
  assert.deepEqual(renderBeadProgress(partial, theme, 48, 1), ["Beads  ●?"]);
});

await test("stale, missing and mismatched observations cannot preserve a completed state", () => {
  const request = implementationRead(approved);
  assert.ok(request !== undefined);
  const wrongKey = implementationPresentation(approved, {
    key: "another-plan",
    state: "current",
    tasks: [observed("restore", "closed")],
  });
  assert.equal(wrongKey.counts[ImplementationState.Unknown], 2);
  const changed = observed("restore", "closed");
  changed.metadata["studio.approval"] = "old-digest";
  const mismatch = implementationPresentation(approved, {
    key: request.key,
    state: "current",
    tasks: [changed],
  });
  assert.equal(mismatch.counts[ImplementationState.Unknown], 2);
  const unavailable = implementationPresentation(approved, {
    key: request.key,
    state: "unavailable",
  });
  assert.equal(unavailable.label, "Beads unavailable");
  assert.equal(unavailable.counts[ImplementationState.Unknown], 2);
  const changedPlan = { ...approved, approved: "old-digest" };
  assert.equal(implementationRead(changedPlan), undefined);
  assert.equal(implementationPresentation(changedPlan).phase, ImplementationPhase.LinkChanged);
});

await test("pending and uncertain handoffs retain task uncertainty", () => {
  assert.ok(approved.handoff !== undefined);
  for (const [handoff, phase] of [
    [HandoffPhase.Pending, ImplementationPhase.HandoffPending],
    [HandoffPhase.Uncertain, ImplementationPhase.HandoffUncertain],
  ] as const) {
    const source: ImplementationSource = {
      ...approved,
      handoff: { ...approved.handoff, phase: handoff },
    };
    const display = implementationPresentation(source);
    assert.equal(display.phase, phase);
    assert.equal(display.counts[ImplementationState.Unknown], 2);
    assert.equal(implementationRead(source), undefined);
  }
  const empty = implementationPresentation({ revision });
  assert.equal(empty.phase, ImplementationPhase.NotPlanned);
  assert.deepEqual(empty.rows, []);
});

await test("task-bound approval preserves its explicit spec version and supports no child breakdown", () => {
  const bead = beadSchema.parse({
    id: "bd-parent",
    title: "Restore transcript",
    status: "in_progress",
    revision: "accepted-version",
  });
  const direct = draftSchema.parse({
    summary: "Restore the current bead.",
    tasks: [],
  });
  const source: ImplementationSource = {
    revision: "approval-version",
    specification,
    source: authority,
    bead,
    leadPlan: {
      mode: LeadMode.Implementing,
      draft: direct,
      digest: planDigest(direct),
      specificationVersion: 1,
      children: {},
    },
  };
  const request = implementationRead(source);
  assert.ok(request !== undefined);
  assert.deepEqual(request.ids, [bead.id]);
  const display = implementationPresentation(source, {
    key: request.key,
    state: "current",
    tasks: [{ ...bead, revision: "completion-version", status: "closed" }],
  });
  assert.equal(display.specificationVersion, 1);
  assert.equal(display.rows[0]?.status, "Closed");
  assert.equal(
    implementationRead({
      ...source,
      specification: { ...specification, version: 2 },
    }),
    undefined,
  );
});

await test("only the confirmed metadata revision preserves existing coverage on an approved task-bound plan", () => {
  const frozen = specRecord.parse({
    ...specification,
    draft: {
      objective: "Recover transcripts.",
      scope: ["Local sessions"],
      requirements: [{ id: "R1", outcome: "Recover bytes", acceptance: "Byte equality" }],
      decisions: [],
      blockingQuestions: [],
      coverage: {
        domains: [],
        assessments: [
          {
            propertyId: "verification",
            status: "satisfied",
            reason: "R1 requires byte equality.",
          },
        ],
      },
    },
  });
  frozen.coverageRevision = coverageToken(frozen);
  const plan = {
    mode: LeadMode.Implementing as const,
    draft,
    digest,
    specificationVersion: frozen.version,
    briefRevisionAdvance: { from: frozen.acceptedRevision, to: "metadata-v2" },
    children: { restore: "bd-restore", verify: "bd-verify" },
  };
  const source: ImplementationSource = {
    revision: "metadata-v2",
    specification: frozen,
    source: authority,
    bead: observed("parent", "in_progress"),
    leadPlan: plan,
  };
  assert.equal(coverageFresh(frozen, assessmentRevision(source)), true);
  const invalidated = { ...frozen, coverageRevision: undefined };
  assert.equal(
    coverageFresh(invalidated, assessmentRevision({ ...source, specification: invalidated })),
    false,
  );
  for (const unconfirmed of [
    { ...source, revision: "changed-after-approval" },
    { ...source, leadPlan: { ...plan, briefRevisionAdvance: undefined } },
    { ...source, leadPlan: { ...plan, digest: "different-draft" } },
    { ...source, leadPlan: { ...plan, specificationVersion: 2 } },
  ]) {
    assert.equal(coverageFresh(frozen, assessmentRevision(unconfirmed)), false);
  }
});

await test("a switched graph ignores a late read and polling failure replaces confirmed states", async () => {
  const requests: {
    key: string;
    finish: (value: ImplementationObservation) => void;
    fail: (error: Error) => void;
  }[] = [];
  const waitFor = async (matches: () => boolean) => {
    for (let count = 0; count < 100 && !matches(); count++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    }
    assert.ok(matches());
  };
  const watch = createImplementationWatch({
    changed: () => {},
    pollMs: 4,
    read: (source) =>
      new Promise((finish, fail) => {
        const request = implementationRead(source);
        assert.ok(request !== undefined);
        requests.push({ key: request.key, finish, fail });
      }),
  });
  try {
    watch.setSource(proposed);
    assert.equal(watch.observation(), undefined);
    watch.setSource(approved);
    watch.setSource(approved);
    await waitFor(() => requests.length === 1);
    const old = requests[0];
    assert.ok(old !== undefined);
    const other = {
      ...approved,
      graph: { ...approved.graph, verify: "bd-other" },
    };
    watch.setSource(other);
    await waitFor(() => requests.length === 2);
    const next = requests[1];
    assert.ok(next !== undefined);
    old.finish({
      key: old.key,
      state: "current",
      tasks: [observed("restore", "closed")],
    });
    next.finish({
      key: next.key,
      state: "current",
      tasks: [observed("restore", "in_progress")],
    });
    await waitFor(() => watch.observation()?.state === "current");
    assert.equal(watch.observation()?.key, next.key);
    assert.equal(
      implementationPresentation(other, watch.observation()).rows[0]?.status,
      "In progress",
    );
    await waitFor(() => requests.length === 3);
    assert.equal(watch.observation()?.state, "current");
    requests[2]?.fail(new Error("Offline"));
    await waitFor(() => watch.observation()?.state === "unavailable");
    assert.equal(
      implementationPresentation(other, watch.observation()).counts[ImplementationState.Unknown],
      2,
    );
    watch.setSource(undefined);
    assert.equal(watch.observation(), undefined);
  } finally {
    watch.dispose();
  }
});

await test("the worker roster distinguishes an empty plan from partial and failed Beads reads", async (ctx) => {
  const active = {
    ...observed("restore", "in_progress"),
    assignee: `pi:${randomUUID()}`,
  };
  const finished = observed("verify", "closed");
  const served = new Map([
    [active.id, active],
    [finished.id, finished],
  ]);
  ctx.mock.method(TaskBeads.prototype, "get", (id: string) => {
    const row = served.get(id);
    return !row ? Promise.reject(new Error("Beads unavailable")) : Promise.resolve(row);
  });

  const initial = await readImplementation(approved);
  assert.ok(initial?.state === "current");
  assert.equal(initial.workerEvidenceError, undefined);
  assert.deepEqual(
    initial.workers?.map((worker) => worker.beadId),
    [active.id],
  );

  served.delete(finished.id);
  const partial = await readImplementation(approved);
  assert.ok(partial?.state === "current");
  assert.ok(partial.workerEvidenceError !== undefined);
  assert.deepEqual(
    partial.workers?.map((worker) => worker.beadId),
    [active.id],
  );

  served.set(finished.id, finished);
  served.delete(active.id);
  const lost = await readImplementation(approved);
  assert.ok(lost?.state === "current");
  assert.ok(lost.workerEvidenceError !== undefined);
  assert.deepEqual(lost.workers ?? [], []);

  served.set(active.id, {
    ...active,
    metadata: { ...active.metadata, "studio.graph": "replaced" },
  });
  const foreign = await readImplementation(approved);
  assert.ok(foreign?.state === "current");
  assert.ok(foreign.workerEvidenceError !== undefined);
  assert.deepEqual(foreign.workers ?? [], []);

  served.clear();
  const unavailable = await readImplementation(approved);
  assert.ok(unavailable?.state === "unavailable");
  assert.ok(unavailable.message !== undefined);

  served.set(active.id, { ...active, status: "closed" });
  served.set(finished.id, finished);
  const recovered = await readImplementation(approved);
  assert.ok(recovered?.state === "current");
  assert.equal(recovered.workerEvidenceError, undefined);
  assert.deepEqual(recovered.workers ?? [], []);
});

await test("native tasks use the existing presentation without inventing dependencies", () => {
  const source: ImplementationSource = {
    revision,
    openSpec: { project: "/project", change: "native-example" },
  };
  const key = implementationObservationKey(source);
  assert(key !== undefined);
  const observation: ImplementationObservation = {
    key,
    state: "native",
    native: {
      apply: {
        changeName: "native-example",
        changeDir: "/project/openspec/changes/native-example",
        contextFiles: {},
        progress: { total: 2, complete: 1, remaining: 1 },
        tasks: [
          { id: "1", description: "Verified behavior", done: true },
          { id: "2", description: "Remaining work", done: false },
        ],
        state: "ready",
        instruction: "Continue the work",
      },
      tokens: { "1": "first", "2": "second" },
    },
  };
  const plan = implementationPresentation(source, observation);
  assert.equal(plan.phase, ImplementationPhase.Local);
  assert.equal(plan.native, true);
  assert.deepEqual(
    plan.rows.map((row) => row.state),
    [ImplementationState.Closed, ImplementationState.Open],
  );
  assert(plan.rows.every((row) => row.blockedBy.length === 0));
  assert.equal(plan.counts[ImplementationState.Closed], 1);
  assert.equal(plan.rows[0]?.toggleToken, "first");
  const other = { ...source, openSpec: { project: "/project", change: "another" } };
  assert.equal(implementationPresentation(other, observation).phase, ImplementationPhase.Loading);
});
