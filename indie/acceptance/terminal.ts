import statusSymbols from "../resources/sage-statusline.json" with { type: "json" };
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { visibleWidth } from "@earendil-works/pi-tui";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { attemptSchema, Attempts } from "../execution/interactive-attempts.ts";
import { Discoveries } from "../discovery/store.ts";
import { ExecutionStore, executionSchema } from "../execution/store.ts";
import { draftSchema } from "../planning/plan.ts";
import { run } from "../process.ts";
import { coveragePropertyCatalog, coverageToken } from "../socrates/assessment.ts";
import { SpecStatus, specRecord } from "../socrates/spec.ts";
import {
  complete,
  completionSchema,
  fixtureHome,
  messageText,
  PiTerminal,
  readJson,
  root,
  temporary,
  writeJson,
} from "./pi-terminal-fixture.ts";
import { taskPanelSession } from "./task_panel_session.ts";

const options = parseArgs({
  options: {
    output: { type: "string" },
    "task-review": { type: "boolean" },
    "discovery-only": { type: "boolean" },
    "remap-workspace": { type: "boolean" },
  },
}).values;
const reviewMode = options["task-review"] === true;
const discoveryOnly = options["discovery-only"] === true;
const remapWorkspace = options["remap-workspace"] === true;
const workspaceKey = remapWorkspace ? "\x1bw" : "\x1bm";
const workspaceCodepoint = remapWorkspace ? 119 : 109;
const workspacePress = `\x1b[${String(workspaceCodepoint)};3:1u`;
const workspaceRelease = `\x1b[${String(workspaceCodepoint)};3:3u`;
const workspaceRepeat = `\x1b[${String(workspaceCodepoint)};3:2u`;
const workspaceLabel = remapWorkspace ? "Alt+W" : "Alt+M";
const hideWorkspace = `${workspaceLabel} hide to conversation`;
const reopenWorkspace = `${workspaceLabel} reopen`;
assert(!(reviewMode && discoveryOnly), "Choose either --task-review or --discovery-only");
const output = resolve(options.output ?? join(root, ".aot/terminal"));
const wide = discoveryOnly ? { columns: 100, rows: 26 } : { columns: 80, rows: 24 };
const narrow = { columns: 60, rows: 20 };
const studioMark = await readFile(join(root, "docs/brand/studio-mark.svg"), "utf8");
const bladeColors = studioMark.toLowerCase().match(/(?<=fill="#)[a-f\d]{6}(?=")/gu) ?? [];
assert.equal(new Set(bladeColors).size, 6);
const rolesSchema = z.record(z.string(), z.string());
const sage = z
  .object({ states: rolesSchema, roles: rolesSchema, symbols: rolesSchema })
  .parse(await readJson(join(root, "resources/sage-terminal-ui.json")));
const { roles } = sage;
const colorFile = "sage-midnight.json";
const theme = z
  .object({ colors: rolesSchema })
  .parse(await readJson(join(root, "resources", colorFile))).colors;

function requireGlyph(value: string | undefined): string {
  assert(value !== undefined, "Missing Sage task glyph");
  return value;
}

const selection = requireGlyph(sage.symbols["ui.selection"]);
const running = requireGlyph(sage.states["execution.running"]);
const open = requireGlyph(sage.symbols["task.open"]);
const closed = requireGlyph(sage.symbols["task.closed"]);

const reviewProject = "a93fe08d-5663-4c9b-bf6e-97a846663808";
const repairId = "5aa0f531-21d0-435a-9152-51dfcbb7ce3f";
const reviewId = "87797acd-e225-42b6-9512-9d565a029308";
const reviewFinding =
  "Which function owns the width cutoff? Both `chooseLayout()` and `renderDiff()` test it. Changing one can make the same hunk switch layouts twice.";
const reviewQuestion = "How should these diffs read?";
const reviewAnswer =
  "Use the shape of the change to pick the layout.\n\n- **Additions or deletions** use one full-width column.\n- **Short replacements** keep the changed words inline.\n- **Narrow terminals** fall back to a unified diff.";
const reviewTasks = [
  { id: "ui-12", title: "Diff presentation", status: "in_progress" },
  {
    id: "ui-12.1",
    parent: "ui-12",
    title: "Inline replacements",
    status: "in_progress",
    assignee: `pi:${repairId}`,
    description: "Show short word replacements on one line when they fit.",
    acceptance_criteria: "A resize switches to unified layout when an inline edit no longer fits.",
  },
  {
    id: "ui-12.2",
    parent: "ui-12",
    title: "Enclosing declarations",
    status: "in_progress",
    assignee: `pi:${reviewId}`,
    description: "Show the nearest enclosing declaration above each hunk.",
  },
  { id: "ui-12.3", parent: "ui-12", title: "One-sided hunks", status: "closed" },
].map((task) => {
  const details = {
    key: "first",
    title: task.title,
    description: "Native task delivery",
    acceptance: "Review delivery",
    delivery: task.id === "ui-12.2" ? "pull-request" : "local",
  };
  const metadata =
    task.id === "ui-12.2"
      ? {
          "pi.plan": "native-interactive-approval",
          "pi.plan_parent": "ui-12",
          "pi.plan_key": "first",
          "pi.plan_task": details,
        }
      : { "studio.approval": "native-delivery-review", "studio.task": details };
  return { ...task, revision: "r1", metadata };
});
const dailyTasks = [
  { id: "daily-1", title: "Studio", status: "in_progress" },
  {
    id: "daily-1.1",
    title: "Idle compaction",
    status: "open",
    parent: "daily-1",
    description: "Compact settled sessions after five minutes and 60%.",
    acceptance_criteria: "Preserve drafts, task identity, and pending effects.",
  },
  { id: "daily-1.1.1", title: "Check idle guard", status: "closed", parent: "daily-1.1" },
  {
    id: "daily-1.2",
    title: "Deliver through Publisher",
    status: "open",
    parent: "daily-1",
    dependencies: [{ id: "daily-1.1", dependency_type: "blocks" }],
  },
];
const panelTasks = reviewMode
  ? reviewTasks
  : dailyTasks.map((task) => ({ ...task, metadata: {}, revision: "r1" }));
const listing = (items: typeof panelTasks) => ({ status: 200, body: { items, has_more: false } });
const unavailable = { status: 503, body: { code: "unavailable", reason: "Service unavailable" } };
const observations = {
  reads: 0,
  responses: 0,
  page: listing(panelTasks) as { status: number; body: unknown },
};
let issueReadGate: Promise<undefined> | undefined;
let providerFailure: unknown;

function answer(content: z.infer<typeof completionSchema>): string {
  const messages = content.messages;
  const user = [...messages].reverse().find((message) => message.role === "user");
  assert(user !== undefined);
  if (reviewMode) {
    assert(messageText(user).includes(reviewQuestion), messageText(user));
    return reviewAnswer;
  }

  const prompt = messages
    .filter((message) => message.role === "system")
    .map(messageText)
    .join("\n");
  assert(prompt.includes("Harmony"), prompt);
  const title = prompt.match(/Selected discovery · ([^\n]+)/u)?.[1];
  assert(title !== undefined, prompt);
  const resumed = messageText(user).includes("Resume Morris discovery");
  if (title === "Explore independently") {
    const context =
      messages
        .map(messageText)
        .find((message) => message.startsWith("Current saved discovery\n")) ?? "";
    assert(
      messages.map(messageText).join("\n").includes("Keep the lead free for research"),
      context,
    );
    if (resumed) {
      assert(context.includes("Operator answer · After review"), context);
    }
  }

  return `${resumed ? "Discovery resumed" : "Discovery remains open"}: ${title}.`;
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    try {
      if (request.method === "POST") {
        observations.responses++;
        return complete({ content: answer(completionSchema.parse(await request.json())) });
      }

      const path = new URL(request.url).pathname;
      if (path === "/v0/beads/issues") {
        observations.reads++;
        await issueReadGate;
        return Response.json(observations.page.body, { status: observations.page.status });
      }

      if (path === "/v0/beads/context") {
        return Response.json({
          project_id: reviewProject,
          backend: "dolt",
          dolt_mode: "server",
          capabilities: ["project.enforce", "issues.get", "issues.create", "issues.update"],
        });
      }

      if (path === "/v0/beads/dependencies") {
        return Response.json({ items: [], missing: [] });
      }

      const task = panelTasks.find(({ id }) => path === `/v0/beads/issues/${id}`);
      return task === undefined ? Response.json({}, { status: 404 }) : Response.json(task);
    } catch (error) {
      providerFailure = error;
      return Response.json({ error: String(error) }, { status: 500 });
    }
  },
});
const port = server.port;
assert(port !== undefined, "No loopback fixture port assigned");
const source = { projectId: reviewProject, url: `http://127.0.0.1:${String(port)}` };

async function capture(terminal: PiTerminal, name: string, startAt?: string): Promise<void> {
  const { screen } = terminal;
  const lines = screen.display;
  const occupied = lines.flatMap((line, row) => (line.trim() === "" ? [] : [row]));
  const start =
    startAt === undefined ? (occupied[0] ?? 0) : lines.findIndex((line) => line.includes(startAt));
  const firstRow = reviewMode ? 0 : Math.max(0, start - 1);
  const lastRow = reviewMode ? screen.rows : Math.min(screen.rows, (occupied.at(-1) ?? 0) + 2);
  const filename =
    reviewMode && screen.columns === wide.columns ? name : `${name}-${String(screen.columns)}`;
  const staging = await mkdtemp(join(output, ".capture-"));
  try {
    await screen.writePng(join(staging, `${filename}.png`), {
      firstRow,
      lastRow,
      cellWidth: reviewMode ? 11 : 9,
      cellHeight: reviewMode ? 23 : 18,
    });
    for (const extension of ["png", "theme.json"]) {
      const target = `${filename}.${extension}`;
      await rename(join(staging, target), join(output, target));
    }
    for (const [extension, content] of [
      ["txt", `${lines.join("\n")}\n`],
      ["ansi", terminal.raw],
    ] as const) {
      const target = `${filename}.${extension}`;
      await writeFile(join(staging, target), content);
      await rename(join(staging, target), join(output, target));
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function seedDiscovery(store: Discoveries, project: string, workspace: string) {
  const original = store.create(project, "terminal-fixture", "Explore independently");
  store.create(workspace, "terminal-fixture", "Foreign discovery");
  const decision = {
    id: "D1",
    decision: "Choose work timing",
    basis: "observed",
    evidence: "Operator workflow",
    disposition: "open",
    uncertainty: "Need timing",
  };
  const draft = {
    objective: "Keep the lead free for research",
    scope: ["Independent discovery"],
    requirements: [
      { id: "R1", outcome: "Review proposed work", acceptance: "No tasks before approval" },
    ],
    decisions: [decision],
    blockingQuestions: ["When should work begin?"],
  };
  store.change(original.id, (row) => {
    row.specification = specRecord.parse({
      status: SpecStatus.Interrogating,
      version: 1,
      acceptedRevision: row.revision,
      draft,
      exchange: {
        prompt: {
          decisionId: "D1",
          question: "When should work begin?",
          options: [
            { label: "After review", description: "Keep the lead free" },
            { label: "Keep exploring", description: "Leave work unqueued" },
          ],
        },
      },
    });
    row.leadPlan.draft = draftSchema.parse({
      summary: "Review before creating tasks",
      tasks: [
        {
          key: "first",
          title: "Keep lead available",
          description: "Use separate workers",
          acceptance: "Lead remains free",
          hold: false,
          check: ["bun", "test"],
          owns: ["src"],
        },
        {
          key: "verify",
          title: "Check the review flow",
          description: "Exercise the lead during review",
          acceptance: "Work starts after review",
          requirements: ["R1"],
          blockedBy: ["first"],
          delivery: "pull-request",
        },
      ],
    });
  });
  const ready = store.create(project, "terminal-fixture", "Explore independently");
  store.change(ready.id, (row) => {
    const spec = specRecord.parse({
      status: SpecStatus.Interrogating,
      version: 1,
      acceptedRevision: row.revision,
      draft: {
        ...draft,
        blockingQuestions: [],
        decisions: [
          {
            ...decision,
            basis: "decided",
            evidence: "After review",
            disposition: "resolved",
            uncertainty: "None",
          },
          {
            id: "D2",
            decision: "Integrate locally without publishing a PR.",
            basis: "decided",
            evidence: "The operator selected local delivery for R1.",
            disposition: "resolved",
            uncertainty: "None",
          },
        ],
        deliveryPolicy: { decisionId: "D2", pullRequests: "none" },
        coverage: {
          domains: [],
          assessments: coveragePropertyCatalog
            .filter((property) => property.domain === "universal")
            .map(({ id }) => ({
              propertyId: id,
              status: "satisfied",
              reason: "Reviewed against R1 and the recorded timing decision",
            })),
        },
      },
    });
    spec.coverageRevision = coverageToken(spec);
    row.specification = spec;
  });
  return { discovery: original.id, ready: ready.id };
}

function seedReviews(state: string): void {
  const repair = reviewTasks.find(({ id }) => id === "ui-12.1");
  const published = reviewTasks.find(({ id }) => id === "ui-12.2");
  assert(repair !== undefined && published !== undefined);
  const store = new ExecutionStore(state);
  try {
    store.saveAttempt(
      executionSchema.parse({
        id: repairId,
        project: reviewProject,
        bead: repair,
        profile: "personal",
        phase: "running",
        message: "",
        resultRef: "refs/studio/results/native-local",
        reviewFinding,
      }),
    );
  } finally {
    store.close();
  }
  const interactive = new Attempts(state);
  try {
    interactive.reserve(
      attemptSchema.parse({
        id: reviewId,
        source,
        bead: published,
        revision: "r1",
        check: [],
        profile: "personal",
        model: { provider: "fixture", model: "tiny", reasoning: "off" },
        live: false,
        processStarted: null,
        reservation: {
          primary: "/tmp/fixture",
          root: "/tmp/fixture-checkouts",
          holder: reviewId,
          agent: "pi",
          branch: "task",
          baseRef: "main",
          baseCommit: "a".repeat(40),
          attempted: false,
        },
        checkout: null,
        session: "native",
        pane: null,
        pid: null,
        transcript: null,
        phase: "running",
        verification: null,
        message: "",
        delivery: {
          requestId: "native-request",
          requestDigest: "native-digest",
          head: "a".repeat(40),
          pr: "native-pr",
          url: "https://github.com/example/studio/pull/7",
        },
      }),
    );
  } finally {
    interactive.close();
  }
}

const escapeKey = "\x1b";
const down = "\x1b[B";
const left = "\x1b[D";
const taskShortcut = "\x1b[44;5u";

async function restoreTranscript(terminal: PiTerminal): Promise<void> {
  await terminal.send("/settings\r");
  await terminal.pump(350);
  await terminal.send("notices");
  await terminal.contains("Notices");
  await terminal.send("\r");
  await terminal.contains("Cache misses");
  await terminal.send("\r");
  await terminal.pump(200);
  await terminal.send("\r");
  await terminal.pump(150);
  await terminal.send(escapeKey);
  await terminal.pump(250);
  await terminal.send(escapeKey);
  await terminal.pump(250);
}

async function selectHandoff(terminal: PiTerminal): Promise<void> {
  await terminal.send("/discoveries\r");
  await terminal.contains("Select a saved discovery");
  await terminal.send(down + down);
  await terminal.pump(200);
  await terminal.send("\r");
  await terminal.pump(350);
  await terminal.send("/morris-status min\r");
}

async function waitAll(terminal: PiTerminal, ...labels: string[]): Promise<void> {
  await terminal.wait(
    () => labels.every((text) => terminal.text().includes(text)),
    `Missing one of ${labels.join(", ")}`,
    12_000,
  );
}

async function scrollTo(terminal: PiTerminal, text: string, limit = 24): Promise<void> {
  for (let index = 0; index < limit && !terminal.text().includes(text); index++) {
    await terminal.send("j");
  }
  await terminal.wait(
    () => terminal.text().includes(text),
    `Missing ${JSON.stringify(text)} after scrolling`,
  );
}

async function checkLeadStartup(terminal: PiTerminal): Promise<void> {
  const screen = terminal.screen;
  await terminal.wait(
    () => {
      const seen = new Set<string>();
      for (const [row, line] of screen.display.entries()) {
        for (const block of line.matchAll(/[▀-▟]/gu)) {
          seen.add(screen.cell(row, block.index).fg);
        }
      }
      return bladeColors.every((color) => seen.has(color));
    },
    "Expected the six Studio aperture blade colors on the opening screen",
    30_000,
  );
}

async function exerciseReview(terminal: PiTerminal): Promise<void> {
  const selected = (title: string) =>
    terminal.screen.display.some((line) => line.includes(`${selection} `) && line.includes(title));
  const browserOpen = () => terminal.text().includes("Tasks · Beads");
  const showHints = terminal.screen.columns === wide.columns;
  await terminal.wait(() => terminal.text().includes("tiny"), "Pi startup", 45_000);
  await terminal.pump(500);
  await terminal.send(`${reviewQuestion}\r`);
  await terminal.contains("unified diff.");
  await restoreTranscript(terminal);
  await terminal.send("/tasks\r");
  await terminal.contains("Approve a Morris plan");
  await selectHandoff(terminal);
  observations.page = listing([]);
  await terminal.send("/tasks\r");
  await terminal.contains("No tasks yet");
  const empty = terminal.text();
  for (const label of ["Tasks · Beads", "Tasks added in Beads"]) {
    assert(empty.includes(label), empty);
  }
  if (showHints) {
    assert(empty.includes("Esc close"), empty);
  }

  for (const label of [
    reviewProject,
    "Review finding",
    "Changes requested",
    ...reviewTasks.map(({ title }) => title),
  ]) {
    assert(!empty.includes(label), empty);
  }
  await capture(terminal, "task-empty");
  await terminal.send(escapeKey);
  await terminal.wait(
    () => !terminal.text().includes("No tasks yet"),
    "Escape did not close the empty panel",
  );

  observations.page = listing(reviewTasks);
  await terminal.send("preserved lead draft");
  const before = { ...observations };
  const release = Promise.withResolvers<undefined>();
  issueReadGate = release.promise;
  try {
    await terminal.send(taskShortcut);
    await terminal.contains("Loading…");
    await terminal.wait(
      () => observations.reads > before.reads,
      "Tasks did not attempt a service read",
    );
    await terminal.send("j\r");
    await terminal.pump(200);
    await terminal.send(escapeKey);
    await terminal.wait(
      () => !terminal.text().includes("Loading…"),
      "Loading panel did not dismiss",
    );
  } finally {
    issueReadGate = undefined;
    release.resolve(undefined);
  }
  await terminal.contains("preserved lead draft");
  assert.equal(observations.responses, before.responses);
  assert(!browserOpen(), terminal.text());
  await terminal.send(taskShortcut);
  await waitAll(terminal, "Diff presentation", "Tasks · Beads");
  if (showHints) {
    await terminal.contains("Enter inspect");
  }

  assert(selected("Diff presentation"), terminal.text());
  await capture(terminal, "task-status-panel");
  await terminal.send("\x1bt");
  assert(browserOpen(), terminal.text());
  observations.page = listing(
    reviewTasks.map((task) => (task.id === "ui-12.1" ? { ...task, status: "closed" } : task)),
  );
  await terminal.wait(
    () => terminal.text().includes(`${closed} Inline replacements`),
    "Tasks did not render the closed state",
  );
  await capture(terminal, "task-status-updated");
  await terminal.send(escapeKey);
  await terminal.wait(
    () => terminal.text().includes("preserved lead draft") && !browserOpen(),
    "Lead draft was not restored",
  );
  await terminal.send("\x15");
  const responses = observations.responses;
  await terminal.send(`${reviewQuestion}\r`);
  await terminal.wait(
    () => observations.responses > responses,
    "Lead input did not return to the provider",
  );
  await terminal.pump(500);
  observations.page = listing(reviewTasks);
  await terminal.send("/tasks\r");
  await waitAll(terminal, "Tasks · Beads", "Diff presentation");
  if (showHints) {
    await waitAll(terminal, "Enter inspect", "z refresh");
    assert(!terminal.text().includes("r refresh"), terminal.text());
  }

  const reads = observations.reads;
  await terminal.send("z");
  await terminal.wait(
    () => observations.reads > reads,
    "Configured refresh did not reach the service",
  );
  await terminal.send("j\r");
  await waitAll(
    terminal,
    "Inline replacements",
    "The reviewer found:",
    "chooseLayout()",
    "renderDiff()",
  );
  for (const label of [
    "Changes requested",
    "Reviewing",
    "activation/extension.ts",
    'Extension "',
  ]) {
    assert(!terminal.text().includes(label), terminal.text());
  }
  await capture(terminal, "task-readability-review");
  await terminal.send("\t\t\t\r");
  await scrollTo(terminal, "refs/studio/results/native-local");
  await capture(terminal, "delivery-local");
  await terminal.send("q");
  await terminal.send("/tasks ui-12.2\r");
  await terminal.contains("Enclosing declarations");
  await terminal.send("\t\t\t\r");
  await scrollTo(terminal, "example/studio#7");
  assert(terminal.raw.includes("\x1b]8;;https://github.com/example/studio/pull/7"));
  await writeJson(join(output, `delivery-link-${String(terminal.screen.columns)}.json`), {
    target: "https://github.com/example/studio/pull/7",
    nativeOSC8: true,
  });
  await capture(terminal, "delivery-published");

  await terminal.send("q");
  await terminal.send("/tasks ui-12.1\r");
  await terminal.contains("The reviewer found:");
  await terminal.send(left);
  await terminal.wait(
    () => selected("Inline replacements"),
    "Task list did not restore the inspected selection",
  );
  await terminal.send(escapeKey);
  await terminal.wait(() => !browserOpen(), "Task list did not dismiss");
  await terminal.send("/tasks ui-12.1\r");
  await terminal.contains("The reviewer found:");
  const compact = terminal.screen.rows === narrow.rows;
  // The outage notice sits in the task footer below the fixed dock at 60×20.
  if (compact) {
    await terminal.resize(narrow.columns, 26);
  }

  observations.page = unavailable;
  await waitAll(terminal, "Beads HTTP 503", "Inline replacements");
  await capture(terminal, "task-status-unavailable");
  observations.page = listing(reviewTasks);
  await terminal.wait(
    () => !terminal.text().includes("Beads HTTP 503"),
    "Task status did not recover",
  );
  if (compact) {
    await terminal.resize(narrow.columns, narrow.rows);
  }

  await terminal.send(escapeKey);
  await terminal.pump(300);
  const finalReads = observations.reads;
  await terminal.pump(5_300);
  assert.equal(observations.reads, finalReads, "Dismissal did not stop polling");
  observations.page = unavailable;
  await terminal.send("/tasks\r");
  await terminal.contains("Beads HTTP 503");
  assert(!terminal.text().includes("No tasks yet"), terminal.text());

  await terminal.send("/discoveries\r");
  await terminal.contains("Select a saved discovery");
  await terminal.send(down);
  await terminal.send("\r");
  await terminal.send("/morris\r");
  await terminal.contains("When should work begin?");
  await terminal.send(escapeKey);
  await terminal.pump(350);
  observations.page = listing([]);
  await terminal.send("/tasks\r");
  await terminal.contains("Approve a Morris plan");
  assert(!terminal.text().includes("No tasks yet"), terminal.text());
  await terminal.send("/plan\r");
  await terminal.contains("Review before creating tasks");
}

async function exerciseTitles(
  terminal: PiTerminal,
  store: Discoveries,
  design: string,
  discovery: string,
): Promise<void> {
  await terminal.contains("✦ ~/design");
  await terminal.send("/discoveries\r");
  await terminal.contains("No saved discoveries for this project.");
  assert.deepEqual(store.list(design), []);
  const titles: string[] = [];
  for (const title of [undefined, "Fix the runtime handoff", "list", "new Another topic"]) {
    const name = title ?? "Discovery";
    titles.push(name);
    await terminal.send(
      title === undefined ? "/morris --markdown\r" : `/morris --markdown ${title}\r`,
    );
    await terminal.contains(`Discovery remains open: ${name}.`);
    const records = store.list(design).reverse();
    assert.deepEqual(
      records.map((record) => record.title),
      titles,
    );
    assert(
      records.every(
        (record) =>
          record.specification?.status === SpecStatus.Interrogating &&
          record.graph === undefined &&
          record.approved === undefined,
      ),
      JSON.stringify(records),
    );
  }
  const records = store.list(design).reverse();
  await terminal.send("/discoveries\r");
  await terminal.contains("#1 Discovery");
  assert(terminal.text().includes("Fix the runtime handoff"), terminal.text());
  for (const record of records) {
    assert(!terminal.text().includes(record.id), terminal.text());
  }
  for (let index = 1; index < titles.length; index++) {
    await terminal.send(down);
  }
  await terminal.send("\r");
  await terminal.pump(300);
  await terminal.send("/discoveries\r");
  await terminal.contains("#1 Discovery · interrogating · selected");
  await capture(terminal, "discovery-selected");
  await terminal.send(escapeKey);
  await terminal.send("/morris\r");
  await terminal.contains("Discovery resumed: Discovery.");
  assert.deepEqual(
    store.list(design).reverse(),
    records,
    "Selecting and resuming must preserve records",
  );
  await terminal.send(`/morris --markdown ${discovery}\r`);
  await terminal.contains(`Discovery remains open: ${discovery}.`);
  const literal = store.list(design).reverse();
  assert.deepEqual(literal.slice(0, -1), records);
  const last = literal.at(-1);
  assert(
    last?.title === discovery &&
      last.id !== discovery &&
      last.graph === undefined &&
      last.approved === undefined,
  );
}

async function exerciseDiscovery(
  terminal: PiTerminal,
  store: Discoveries,
  ids: ReturnType<typeof seedDiscovery>,
): Promise<void> {
  const columns = terminal.screen.columns;
  const { changedFiles, addedLines, removedLines, untrackedFiles, branch } = statusSymbols;
  const counts = `${changedFiles} 1 ${addedLines} 2 ${removedLines} 1 ${untrackedFiles} 1`;
  await terminal.contains(counts);
  const footer = terminal.screen.display.find(
    (line) => line.includes("tiny") && line.includes("dotfiles"),
  );
  assert(
    footer !== undefined &&
      visibleWidth(footer) === columns &&
      footer.includes(`${branch} main ${counts}`),
    terminal.text(),
  );
  await capture(terminal, "daily-driver");
  const fullLine = "x".repeat(columns - 2);
  await terminal.send(`${fullLine}end`);
  await terminal.wait(
    () => terminal.text().includes(` ${fullLine} \n end`),
    "Expected one cell around wrapped input",
  );
  await terminal.send("\x15");
  await terminal.send("/panes\r");
  await terminal.contains("Studio panes");
  await terminal.send(escapeKey);
  await terminal.wait(() => !terminal.text().includes("Studio panes"), "Panes did not close");
  await terminal.send("cursor");
  await terminal.contains("cursor");
  await terminal.send("\x1b[32;5u" + "saved-");
  await terminal.contains("saved-cursor");
  await terminal.send("\x00" + "still-");
  await terminal.contains("still-saved-cursor");
  await terminal.send("\x05\x15");
  await terminal.send("/discoveries\r");
  await terminal.contains("Select a saved discovery");
  assert(
    terminal.text().includes("#3 Explore independently") &&
      terminal.text().includes("#2 Explore independently"),
    terminal.text(),
  );
  for (const noise of [ids.discovery, ids.ready, "Foreign discovery"]) {
    assert(!terminal.text().includes(noise), terminal.text());
  }
  await terminal.send(down);
  await terminal.send("\r");
  await terminal.pump(300);
  await terminal.send("/discoveries\r");
  const expected = columns === wide.columns ? "question open" : "answer saved";
  await terminal.contains(`#2 Explore independently · ${expected} · selected`);
  await capture(terminal, "discovery-picker", "Select a saved discovery");
  await terminal.send(escapeKey);
  await terminal.send("/morris\r");
  if (columns === wide.columns) {
    await terminal.contains("When should work begin?");
    await capture(terminal, "discovery-question");
    await terminal.contains(hideWorkspace);
    await terminal.send(workspaceKey);
    await terminal.wait(
      () => !terminal.text().includes(hideWorkspace),
      "Decision workspace did not hide",
    );
    await terminal.send(workspaceKey);
    await waitAll(terminal, "When should work begin?", hideWorkspace);
    await terminal.send("jj");
    await terminal.contains("→ Type an answer");
    await terminal.send("\r");
    await terminal.contains("Your answer");
    await terminal.send("unsent-decision-answer");
    await terminal.contains("unsent-decision-answer");
    await terminal.send(workspaceKey);
    await terminal.wait(
      () => !terminal.text().includes(hideWorkspace),
      "Typed decision did not hide",
    );
    await terminal.send(workspaceKey);
    await waitAll(terminal, "unsent-decision-answer", hideWorkspace);
    await terminal.send(escapeKey);
    await terminal.wait(
      () => !terminal.text().includes(hideWorkspace),
      "Typed decision did not close",
    );
    await terminal.send("/morris\r");
    await waitAll(terminal, "When should work begin?", hideWorkspace);
    await terminal.send("\r");
  }

  await terminal.contains("Discovery resumed: Explore independently.");
  const record = store.get(ids.discovery);
  assert.equal(record.specification?.exchange?.answer?.text, "After review");
  assert(record.graph === undefined && record.approved === undefined, JSON.stringify(record));

  await terminal.send("/plan\r");
  await waitAll(
    terminal,
    "Enter details",
    "Review before creating tasks",
    "Keep lead available",
    "Check the review flow",
  );
  assert(!terminal.text().includes("Wave 2"), terminal.text());
  await capture(terminal, "discovery-breakdown");
  await terminal.send("j");
  if (columns === wide.columns) {
    await waitAll(terminal, "Keep lead available", "Work starts after review");
  } else {
    assert(!terminal.text().includes("Work starts after review"), terminal.text());
  }

  await terminal.send("\r");
  await waitAll(terminal, "Check the review flow", "Work starts after review");
  await scrollTo(terminal, "Proposed requirements", 12);
  await scrollTo(terminal, "R1 · Review proposed work", 12);
  await scrollTo(terminal, "Acceptance · No tasks before approval", 12);
  await scrollTo(terminal, "Depends on  first", 12);
  await scrollTo(terminal, "Opens a PR", 12);
  const leadFooter = () => terminal.screen.rowText(terminal.screen.rows - 1);
  assert(leadFooter().includes("¶ Morris") && !leadFooter().includes("Attended"), terminal.text());
  await capture(terminal, "delivery-plan");
  await terminal.contains(hideWorkspace);
  const breakdown = terminal.findAttachedFrame("Explore independently");
  assert(breakdown !== undefined, terminal.text());
  const workspaceFooter = breakdown[1] + 1;
  assert(breakdown[0] > 0 && workspaceFooter < terminal.screen.rows - 1, terminal.text());
  assert(terminal.screen.rowText(workspaceFooter + 1).startsWith("─"), terminal.text());
  assert.equal(terminal.screen.rowText(workspaceFooter).trim(), hideWorkspace, terminal.text());
  const leadFooterRow = terminal.screen.rows - 1;
  const glyph = terminal.screen.findText(leadFooterRow, "¶ Morris")[0];
  assert(glyph !== undefined, terminal.text());
  assert.equal(terminal.screen.cell(leadFooterRow, glyph[0]).width, 1, terminal.text());
  await terminal.send("\x1b[17~");
  await terminal.pump(100);
  assert.equal(terminal.screen.rowText(workspaceFooter).trim(), hideWorkspace, terminal.text());
  await terminal.send(workspacePress + workspaceRelease);
  await terminal.wait(
    () => !terminal.text().includes(hideWorkspace),
    "Breakdown workspace did not hide",
  );
  assert.equal(terminal.screen.findText(leadFooterRow, "¶ Morris").length, 1, terminal.text());
  assert(leadFooter().includes(reopenWorkspace), terminal.text());
  await terminal.send("unsent-workspace-draft");
  await terminal.contains("unsent-workspace-draft");
  await terminal.send(workspacePress + workspaceRepeat);
  await waitAll(terminal, "Check the review flow", "Opens a PR", hideWorkspace);
  await terminal.contains("unsent-workspace-draft");
  await terminal.send(escapeKey);
  await terminal.contains("Enter details");
  await terminal.send(escapeKey);
  await terminal.wait(
    () => !terminal.text().includes(hideWorkspace),
    "Breakdown workspace did not close",
  );
  await terminal.contains("unsent-workspace-draft");
  await terminal.send("\x15");
  await terminal.send("/attendance unattended\r");
  await terminal.send("/attendance\r");
  await terminal.contains("Attendance is Unattended");
  assert.match(leadFooter(), /¶ Morris/u);
  assert.doesNotMatch(leadFooter(), /\b(?:Attended|Unattended)\b/u);
  await terminal.send("/attendance attended\r");
  await terminal.send("/attendance\r");
  await terminal.contains("Attendance is Attended");
  await terminal.send("/morris-end\r");
  await terminal.wait(
    () => !leadFooter().includes("¶ Morris") && !/\b(?:Attended|Unattended)\b/u.test(leadFooter()),
    "Direct coding did not restore the default footer",
  );

  await terminal.send("/discoveries\r");
  await terminal.contains("Select a saved discovery");
  await terminal.send("\r");
  await terminal.send("/morris\r");
  await terminal.contains("Specification");
  await terminal.send("/morris-status spec\r");
  await waitAll(terminal, "Morris v1", "Keep the lead free for research", hideWorkspace);
  await terminal.send(workspaceKey);
  await terminal.wait(
    () => !terminal.text().includes(hideWorkspace),
    "Specification workspace did not hide",
  );
  await terminal.send(workspaceKey);
  await waitAll(terminal, "Morris v1", "Keep the lead free for research", hideWorkspace);
  await terminal.send(escapeKey);
  await terminal.wait(
    () => !terminal.text().includes("Morris v1"),
    "Specification status did not close",
  );
  if (columns === wide.columns) {
    await terminal.send("/spec-freeze\r");
    await terminal.contains("Freeze specification");
    for (
      let action = 0;
      action < 12 && store.get(ids.ready).specification?.status !== SpecStatus.Frozen;
      action++
    ) {
      await terminal.send("\r");
      await terminal.pump(200);
    }
    await terminal.pump(500);
  }

  const ready = store.get(ids.ready);
  assert.equal(ready.specification?.status, SpecStatus.Frozen);
  assert.equal(ready.graph, undefined);
}

async function exerciseTasksAndArchives(
  terminal: PiTerminal,
  archive: string,
  originalArchive: Buffer,
): Promise<void> {
  const { screen } = terminal;
  await restoreTranscript(terminal);
  await terminal.send("/tasks\r");
  await terminal.contains("Approve a Morris plan");
  await selectHandoff(terminal);
  await terminal.send("/tasks\r");
  await waitAll(
    terminal,
    `${running} Studio`,
    `├─ ${open} Idle compaction`,
    `│  └─ ${closed} Check idle guard`,
    "Deliver through Publisher",
  );
  for (const noise of [
    "daily-1",
    "Status:",
    "navigation",
    "Pi can explain",
    "[Extensions]",
    "[Extension issues]",
    "Warning: Extension",
    "idle compact",
    "escape/ctrl+c",
  ]) {
    assert(!terminal.text().includes(noise), terminal.text());
  }
  const containsAccent = screen.display.some((_, y) =>
    Array.from({ length: screen.columns }, (__, x) => screen.cell(y, x)).some(
      ({ fg }) => fg.toUpperCase() === roles["accent"]?.replace(/^#/u, ""),
    ),
  );
  assert(containsAccent, terminal.text());
  if (screen.columns === 80) {
    const selectedRow = screen.display.findIndex(
      (line) => line.includes(`${selection} `) && line.includes(`${running} Studio`),
    );
    assert(selectedRow !== -1, terminal.text());
    assert.equal(
      screen.cell(selectedRow, screen.columns - 4).bg.toUpperCase(),
      theme["userMessageBg"]?.replace(/^#/u, ""),
    );
  }

  await capture(terminal, "tasks");
  if (screen.columns === wide.columns) {
    await terminal.contains("Enter inspect");
  }

  await terminal.send("j\r");
  await waitAll(terminal, "Brief & acceptance", "Execution evidence");
  assert(
    !terminal.text().includes("Preserve drafts") && !terminal.text().includes("daily-1"),
    terminal.text(),
  );
  await capture(terminal, "task-inspector");
  for (let index = 0; index < 8; index++) {
    await terminal.send("\t");
    if (terminal.text().includes("› ▸ Brief & acceptance")) {
      break;
    }
  }
  await terminal.send("\r");
  await terminal.pump(300);
  await scrollTo(terminal, "Preserve drafts", 12);
  await capture(terminal, "task-brief");
  const focus = () =>
    screen.display.some(
      (line) => line.includes(`${selection} `) && line.includes("Idle compaction"),
    );
  await terminal.send(left);
  await terminal.wait(focus, "Task inspector did not restore selection");
  await terminal.send("r");
  await terminal.pump(400);
  assert(focus(), terminal.text());
  await terminal.send(escapeKey);

  await terminal.send("/archives\r");
  await waitAll(terminal, "Search archives", "Damaged entry");
  await terminal.keys("Archive run");
  await terminal.wait(
    () => terminal.text().includes("→ Archive run") && !terminal.text().includes("Damaged entry"),
    "Archive search did not filter the damaged entry",
  );
  await capture(terminal, "archives");
  await terminal.send("\r");
  await terminal.contains("Preserved dialogue");
  await capture(terminal, "archive-preview");
  await terminal.send(escapeKey);
  await terminal.contains("→ Archive run");
  await terminal.send(escapeKey);
  await terminal.wait(
    () => !terminal.text().includes("→ Archive run"),
    "Archive search did not close",
  );
  await terminal.send("/archives Damaged\r");
  await terminal.contains("→ Damaged entry");
  await terminal.send("\r");
  await terminal.contains("corrupt");
  await terminal.send(escapeKey);
  await terminal.contains("→ Damaged entry");
  await terminal.send(escapeKey);
  await terminal.wait(
    () => !terminal.text().includes("→ Damaged entry"),
    "Damaged archive search did not close",
  );
  assert.deepEqual(await readFile(archive), originalArchive);

  await terminal.send("!echo remember-cobalt\r");
  await terminal.contains("remember-cobalt");
  await terminal.send("/cd ../../design\r");
  const footer = () =>
    screen.display.some((line) => line.includes("~/design") && line.includes("tiny"));
  await terminal.wait(footer, "Working directory did not change");
  await restoreTranscript(terminal);
  await terminal.contains("remember-cobalt");
  await capture(terminal, "directory");
  await terminal.send("/cd missing-directory\r");
  await terminal.contains("ENOENT");
  assert(footer(), terminal.text());
  await terminal.send("unfinished instruction");
  await terminal.contains("unfinished instruction");
}

const home = await temporary("st-terminal-");
try {
  await mkdir(output, { recursive: true });
  const design = join(home, "design");
  const workspace = join(home, "beads");
  await mkdir(design);
  await mkdir(join(workspace, ".beads"), { recursive: true });
  await writeJson(join(workspace, ".beads/metadata.json"), {
    dolt_mode: "server",
    dolt_database: "fixture",
  });

  const boundary = join(home, "bd");
  const cli = join(home, "beads-fixture.ts");
  await writeFile(boundary, `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${cli}" "$@"\n`, {
    mode: 0o755,
  });
  await writeFile(
    cli,
    `
const args = process.argv.slice(2);
const items = ${JSON.stringify(dailyTasks)};
if (!args.includes("--readonly")) process.exit(31);
if (args.includes("sql")) console.log(JSON.stringify([{branch:"main"}]));
else if (args.includes("list")) console.log(JSON.stringify(items));
else if (args.includes("show")) console.log(JSON.stringify(items.filter(({id}) => id === args.at(-1))));
`,
  );
  const projectName = reviewMode ? "src/studio" : "development/dotfiles";
  await mkdir(dirname(join(home, projectName)), { recursive: true });
  const config = reviewMode
    ? {
        beadsService: {
          projectId: "11e82880-80f1-4f5a-8939-c29914929522",
          url: "http://127.0.0.1:1",
        },
        keybindings: { lead: { openTasks: "ctrl+," }, tasks: { refresh: "z" } },
      }
    : {
        beads: { workspace, database: "fixture", branch: "main", executable: boundary },
        ...(remapWorkspace ? { keybindings: { workspace: { toggle: "alt+w" } } } : {}),
      };
  const { agent, project, state, env } = await fixtureHome(home, {
    projectName,
    port,
    config: { ...config, integrations: { conversationApi: { enabled: false } } },
  });
  for (const kind of ["CACHE", "CONFIG", "DATA", "STATE"]) {
    env[`XDG_${kind}_HOME`] = join(home, `xdg-${kind.toLowerCase()}`);
  }
  const settingsPath = join(agent, "settings.json");
  const settings = z.looseObject({}).parse(await readJson(settingsPath));
  await writeJson(settingsPath, {
    ...settings,
    retry: { enabled: false, maxRetries: 0 },
  });
  if (!reviewMode) {
    await writeJson(join(agent, "keybindings.json"), {
      "tui.editor.cursorLineStart": ["home", "ctrl+a", "ctrl+space"],
    });
  }

  const archive = join(agent, "session-archive.db");
  const db = new Database(archive);
  try {
    db.run(
      "CREATE TABLE sessions(id TEXT PRIMARY KEY, name TEXT, cwd TEXT, first_message TEXT, archived_at INTEGER)",
    );
    db.run("CREATE TABLE session_data(session_id TEXT PRIMARY KEY, jsonl_gzip BLOB)");
    const session = db.query("INSERT INTO sessions VALUES (?,?,?,?,?)");
    session.run("first", "Archive run", "/fixture", "Preserved dialogue", 2);
    session.run("second", "Damaged entry", "/fixture", "Failed to open", 1);
    const insert = db.query("INSERT INTO session_data VALUES (?,?)");
    insert.run(
      "first",
      Bun.gzipSync(
        Buffer.from(
          JSON.stringify({
            type: "message",
            message: { role: "user", content: "Preserved dialogue" },
          }),
        ),
      ),
    );
    insert.run("second", Buffer.from("corrupt"));
  } finally {
    db.close();
  }
  const originalArchive = await readFile(archive);
  const git = (...args: string[]) => run("git", args, { cwd: project, env, timeout: 15_000 });
  const tracked = join(project, "tracked.txt");
  await writeFile(tracked, "old\nkeep\n");
  await git("add", "tracked.txt");
  await git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-m",
    "fixture",
  );
  await writeFile(tracked, "new\nkeep\n");
  await git("add", "tracked.txt");
  await writeFile(tracked, "new\nkeep\nextra\n");
  await writeFile(join(project, "untracked.txt"), "");

  const task = panelTasks[0];
  assert(task !== undefined);
  await taskPanelSession(project, env, source, task.id);
  const store = new Discoveries(state);
  try {
    const seeded = seedDiscovery(store, project, workspace);
    if (reviewMode) {
      seedReviews(state);
    }

    const scenarios = [
      { ...wide, project },
      { ...narrow, project },
    ];
    if (!reviewMode) {
      scenarios.unshift({ ...wide, project: design });
    }

    for (const scenario of scenarios) {
      const terminal = new PiTerminal({
        ...scenario,
        env: { ...env, PI_IMAGE_PROTOCOL: "none" },
        output,
      });
      try {
        await checkLeadStartup(terminal);
        if (reviewMode) {
          await exerciseReview(terminal);
        } else if (scenario.project === design) {
          await exerciseTitles(terminal, store, design, seeded.discovery);
        } else {
          await exerciseDiscovery(terminal, store, seeded);
          if (!discoveryOnly) {
            await exerciseTasksAndArchives(terminal, archive, originalArchive);
          }
        }
      } catch (error) {
        if (providerFailure !== undefined) {
          throw new AggregateError(
            [error, providerFailure],
            "Native Pi and the loopback fixture failed",
          );
        }

        throw error;
      } finally {
        try {
          await terminal.close();
        } finally {
          terminal.screen.dispose();
        }
      }
    }
  } finally {
    store.close();
  }
  console.log(
    reviewMode
      ? "Native task review, focus restore, refresh, delivery evidence, and outage recovery passed at 80 and 60 columns."
      : `Native discovery title entry, cancellation, saved-answer resume, and breakdown review passed at ${String(wide.columns)} and 60 columns.`,
  );
  if (!reviewMode && !discoveryOnly) {
    console.log(
      "Native task selection, archive browsing, directory switching, and draft entry passed.",
    );
  }
} finally {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
