import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import sage from "../resources/sage-midnight.json" with { type: "json" };
import { z } from "zod";
import {
  fixtureHome,
  flat,
  messageText,
  PiTerminal,
  readJson,
  root,
  temporary,
  terminalColor,
  writeJson,
} from "./pi-terminal-fixture.ts";
import {
  csvStart,
  harmonyGap,
  initialPrompt,
  riskGap,
  scopeGap,
  seedPublication,
  seedSocrates,
  verificationGap,
} from "./socrates-status-fixture.ts";
import {
  breakdownPrompt,
  linkedSentence,
  ownershipAnswer,
  ownershipCriterion,
  ownershipPrompt,
  ownershipQuestion,
  resolvePrompt,
  resumeSentence,
  reviewReady,
  reviewSentence,
  socratesProvider,
  type SocratesProvider,
} from "./socrates-status-provider.ts";
import { checkCsvWorkflow } from "./socrates-status-csv.ts";
import { checkWorkerSidebar } from "./worker_sidebar.ts";
import { requireProducer } from "../integrations/producer.ts";
import { fixtureProducerApi } from "./producer-source.ts";

const wideColumns = 128;
const wideRows = 34;
const toggleStatus = "\x1b[46;5u";
const properties = z
  .object({
    id: z.string(),
    specification: z
      .object({
        status: z.string(),
        draft: z
          .object({
            blockingQuestions: z.array(z.string()),
            requirements: z.array(z.object({ acceptance: z.string() }).loose()),
            decisions: z.array(z.object({ evidence: z.string() }).loose()),
            coverage: z
              .object({
                assessments: z.array(
                  z
                    .object({ propertyId: z.string(), status: z.string(), reason: z.string() })
                    .loose(),
                ),
              })
              .loose(),
          })
          .loose(),
        exchange: z
          .object({
            prompt: z.object({ question: z.string() }).loose(),
            answer: z.object({ text: z.string() }).optional(),
          })
          .optional(),
      })
      .loose(),
  })
  .loose();

function saved(state: string, query: string, value: string) {
  using database = new Database(join(state, "discoveries.sqlite"), { readonly: true });
  const row = database.query<{ record: string }, [string]>(query).get(value);
  assert(row !== null, `Missing saved discovery ${value}`);
  return properties.parse(JSON.parse(row.record));
}

function assertMark(
  terminal: PiTerminal,
  label: string,
  mark: string,
  tone: string,
  rail = false,
): void {
  const start = rail ? terminal.railStart() : 0;
  assert(start !== undefined, terminal.text());
  for (let row = 0; row < terminal.screen.rows; row++) {
    const labelAt = terminal.screen.findText(row, label, start)[0]?.[0];
    if (labelAt === undefined) {
      continue;
    }

    const x = terminal.screen.findText(row, mark, start, labelAt + 1).at(-1)?.[0];
    if (x === undefined) {
      continue;
    }

    if (terminal.screen.cell(row, x).fg.toLowerCase() === terminalColor(tone)) {
      return;
    }
  }
  assert.fail(`Missing ${tone} ${mark} before ${label}\n${terminal.text()}`);
}

async function checkGraph(terminal: PiTerminal): Promise<void> {
  const path = [
    "Record property evidence",
    "├─╮",
    "Keep the lead available",
    "Keep assessment history",
    "├─╯",
    "Review changes in the dock",
  ];
  const plan = () => terminal.railText().split("Implementation")[1] ?? "";
  await terminal.wait(() => {
    const text = plan();
    let cursor = 0;
    for (const part of path) {
      const next = text.indexOf(part, cursor);
      if (next < 0) {
        return false;
      }

      cursor = next + part.length;
    }
    return true;
  }, "The Implementation sidebar did not draw the complete fork and join");
  assert(!/Wave [12]/u.test(plan()), plan());
}

async function checkProperties(terminal: PiTerminal): Promise<void> {
  await terminal.waitForRail();
  const content = () => flat(terminal.railText().split("Implementation")[0] ?? "");
  await terminal.wait(
    () => content().includes(verificationGap) && content().includes("Harmony"),
    "The rail omitted the verification gap before the plan was ready",
  );
  if (terminal.screen.columns === wideColumns) {
    await terminal.wait(
      () => [scopeGap, riskGap, harmonyGap].every((gap) => content().includes(gap)),
      "The wide rail did not render each property rationale",
    );
    assertMark(terminal, "Scope", "○", "status.error", true);
    assertMark(terminal, "Verification", "◐", "status.warning", true);
    terminal.assertStyledText("Satisfied 9", { fg: "status.success" });
    terminal.assertStyledText("Question and resume are", { fg: "text.muted" });
  }

  assert(terminal.railText().includes("Not planned"), terminal.railText());
  terminal.assertStyledText("Specification", { bg: "surface.raised" });
  terminal.assertStyledText("Verification", { bg: "surface.raised" });
}

async function checkLeadWrap(terminal: PiTerminal, sentence: string): Promise<void> {
  await terminal.wait(
    () => {
      const x = terminal.railStart();

      return (
        x !== undefined &&
        flat(
          terminal.screen.display
            .map((_, row) => terminal.screen.rowText(row, 0, x).replace(/[ │┃]+$/u, ""))
            .join(" "),
        ).includes(sentence)
      );
    },
    `The lead clipped or covered part of ${JSON.stringify(sentence)}`,
  );
  const x = terminal.railStart();
  assert(
    x !== undefined &&
      !terminal.screen.display.some((_, row) =>
        terminal.screen.rowText(row, 0, x).includes(sentence),
      ),
    terminal.text(),
  );
}

async function resumeDiscovery(terminal: PiTerminal, title: string, offset: number): Promise<void> {
  await terminal.send("/discoveries\r");
  await terminal.contains("Select a saved discovery");
  for (let step = 0; step < offset; step++) {
    await terminal.send("\x1b[B");
  }
  await terminal.wait(
    () =>
      terminal.screen.display.some(
        (line) => line.trimStart().startsWith("→ #") && line.includes(title),
      ),
    `Picker did not highlight ${title}`,
  );
  await terminal.send("\r");
  await terminal.wait(
    () => !terminal.text().includes("Select a saved discovery"),
    "Picker did not close",
  );
  await terminal.send("/morris\r");
}

type TerminalFactory = (
  session: string,
  settings?: {
    mode?: string;
    columns?: number;
    rows?: number;
    model?: string;
    env?: NodeJS.ProcessEnv;
    args?: string[];
  },
) => PiTerminal;

type Records = Awaited<ReturnType<typeof seedSocrates>>;

async function checkStatus(
  create: TerminalFactory,
  records: Records,
  state: string,
  provider: SocratesProvider,
  output: string | undefined,
): Promise<void> {
  const terminal = create(records.session);
  const captureRail = async (name: string, file: string) => {
    await terminal.capture(name);
    if (output === undefined) {
      return;
    }

    const start = terminal.railStart();
    assert(start !== undefined, terminal.text());
    const divider = terminal.screen.findText(0, "│", 0, start).at(-1)?.[0];
    assert(divider !== undefined, terminal.text());
    await terminal.screen.writePng(join(output, file), { firstColumn: divider });
  };
  try {
    await terminal.wait(
      () =>
        terminal.screen.display.some(
          (line) => line.includes("✦ ~/project") && line.includes("tiny"),
        ),
      "Studio's native session did not finish initialization",
    );
    await terminal.contains(initialPrompt);
    await checkProperties(terminal);
    await terminal.send("/morris-status min\r");
    await terminal.wait(
      () => terminal.railStart() === undefined,
      "The status command did not collapse the sidebar",
    );
    await terminal.send("/morris\r");
    await checkProperties(terminal);
    await checkLeadWrap(terminal, resumeSentence);
    assert.deepEqual(provider.reads, []);
    assertMark(terminal, "Verification", "◐", "status.warning");
    const draft =
      "Explain which properties remain open and what evidence would settle them after late specification changes.";
    await terminal.send(draft);
    await checkLeadWrap(terminal, draft);
    await terminal.send("\x1b[D");
    await terminal.send("\x1b[D");
    await terminal.send(toggleStatus);
    await terminal.wait(
      () =>
        terminal.railStart() === undefined &&
        terminal.screen.display.some((line) => line.includes(draft)),
      "Collapsing the sidebar did not restore the full editor width",
    );
    await terminal.send(toggleStatus);
    await checkLeadWrap(terminal, draft);
    await terminal.send(" request");
    await terminal.send("\r");
    const submitted = `${draft.slice(0, -2)} requests.`;
    await terminal.wait(
      () =>
        provider.requests.some((request) =>
          request.messages.some(
            (message) => message.role === "user" && messageText(message).includes(submitted),
          ),
        ),
      "The submitted prompt lost its contents or cursor position",
    );
    await terminal.wait(
      () => provider.reassessment.reached,
      "Studio did not deliver the operator's guidance",
    );
    await terminal.wait(
      () => terminal.railText().includes("Reviewing new input"),
      "The sidebar did not show that the operator's input is under review",
    );
    await checkProperties(terminal);
    assert(!terminal.railText().includes("↺"), terminal.railText());
    await captureRail("socrates-input-review", "socrates-input-review.png");
    provider.reassessment.release();
    await checkLeadWrap(terminal, reviewSentence);
    await checkProperties(terminal);
    assertMark(terminal, "Morris · Draft specification", "◉", "accent");
    await captureRail("socrates-sidebar-properties", "socrates-property-sidebar.png");
    await terminal.resize(104, 26);
    await checkProperties(terminal);
    await terminal.capture("socrates-sidebar-properties");
    await terminal.resize(wideColumns, wideRows);
    await terminal.waitForRail();
    await terminal.send("What evidence still needs a decision?");
    await terminal.resize(60, 24);
    await terminal.wait(
      () =>
        terminal.railStart() === undefined &&
        ["Specification", "Implementation"].every((name) => terminal.text().includes(name)),
      "The narrow console did not restore the status dock",
    );
    await terminal.contains("What evidence still needs a decision?");
    const compactDock = () =>
      terminal.screen.display.findIndex(
        (line) => line.includes("Specification") && line.includes("2 open"),
      );
    await terminal.wait(
      () => compactDock() >= 0,
      "The compact dock did not show the specification counts",
    );
    const row = compactDock() + 1;
    await terminal.send(`\x1b[<0;3;${String(row)}M\x1b[<0;3;${String(row)}m`);
    await terminal.send("!");
    await terminal.contains("What evidence still needs a decision?!");
    assert(compactDock() >= 0, terminal.text());
    await terminal.send("\x7f");
    terminal.assertStyledText("2 open", { fg: "status.error" });
    terminal.assertStyledText("2 partial", { fg: "status.warning" });
    await terminal.capture("status-narrow-dock");
    await terminal.send(toggleStatus);
    await terminal.contains("share a draft");
    await terminal.contains("What evidence still needs a decision?");
    assert(
      flat(
        terminal.text().split("Specification").at(-1)?.split("Implementation")[0] ?? "",
      ).includes("share a draft"),
      terminal.text(),
    );
    assertMark(terminal, "Scope", "○", "status.error");
    await terminal.capture("status-narrow-properties");
    await terminal.send(toggleStatus);
    await terminal.wait(
      () => compactDock() >= 0,
      "The configured status shortcut did not collapse the dock",
    );
    await terminal.send("\x15");
    await terminal.send("/morris\r");
    await terminal.contains("share a draft");
    assert.equal(terminal.railStart(), undefined);
    await terminal.send("What would cover the handoff?");
    await terminal.resize(wideColumns, wideRows);
    await terminal.waitForRail();
    await terminal.contains("What would cover the handoff?");
    await terminal.send("\x15");
    await terminal.send(`${breakdownPrompt}\r`);
    await terminal.contains("The draft breakdown is ready.");
    await checkGraph(terminal);
    assert(!terminal.railText().includes("Specification"), terminal.railText());
    await terminal.send("/morris-status inspect\r");
    await terminal.contains("Needs attention");
    terminal.attachedInspector("Status inspection");
    await terminal.contains("▸ Satisfied 9");
    await terminal.contains("Wave 2");
    await terminal.wait(
      () =>
        terminal.screen.display.some(
          (line) => line.includes("Specification") && line.includes("Implementation"),
        ),
      "Wide inspector did not show parallel columns",
    );
    assert(!terminal.text().includes("Problem First"), terminal.text());
    for (const [label, tone] of [
      ["2 open", "status.error"],
      ["2 partial", "status.warning"],
      ["9 satisfied", "status.success"],
    ] as const) {
      terminal.assertStyledText(label, { fg: tone });
    }
    await terminal.selectRow("Satisfied 9");
    await terminal.send("\r");
    await terminal.contains("Problem First");
    assertMark(terminal, "Problem First", "●", "status.success");
    await terminal.send("\r");
    await terminal.contains("▸ Satisfied 9");
    await terminal.selectRow("Verification");
    assertMark(terminal, "Verification", "◐", "status.warning");
    assertMark(terminal, "Harmony", "○", "status.error");
    await terminal.send("\r");
    await terminal.inspectorContains("Question and resume are covered.");
    terminal.assertStyledText("◐ Partial", { fg: "status.warning" });
    await terminal.closeDetail();
    await terminal.send("\t");
    await terminal.selectRow("Keep the lead available");
    terminal.assertStyledText("Keep the lead available", { bg: "selection.bg" });
    await terminal.capture("status-board-wide");
    await terminal.resize(60, 24);
    await terminal.contains("Implementation");
    await terminal.contains("Specification");
    await terminal.send("\r");
    await terminal.inspectorContains("Toggling the sidebar preserves the complete unsent prompt.");
    await terminal.contains("Proposed requirements · R1");
    await terminal.contains("Depends on · assess");
    await terminal.capture("status-board-task-detail");
    await terminal.closeDetail();
    await terminal.send("\t");
    await terminal.waitForSelection("Verification");
    await terminal.send("\r");
    await terminal.inspectorContains("Question and resume are covered.");
    await terminal.capture("status-board-property-detail");
    await terminal.closeDetail();
    await terminal.resize(wideColumns, wideRows);
    await terminal.send("?");
    await terminal.contains("Enter");
    await terminal.send("?");
    await terminal.send("\x1b");

    await terminal.waitForRail();
    await terminal.send(`${resolvePrompt}\r`);
    await terminal.contains("Freeze specification for Status inspection");
    await terminal.send("\x1b");
    await checkLeadWrap(terminal, reviewReady);
    await checkGraph(terminal);
    assert(!/Proposed beads|Verification/u.test(terminal.railText()), terminal.railText());
    assert.deepEqual(provider.reads, []);
    await terminal.capture("socrates-sidebar-graph");

    await resumeDiscovery(terminal, "Question in progress", 3);
    await terminal.contains("Which verification boundary should we use?");
    await terminal.send("\x1b");
    await terminal.contains("Waiting for your answer");
    await terminal.capture("status-dock-question");
    const savedQuestion = () =>
      saved(state, "SELECT record FROM discoveries WHERE id=?", records.question);
    const pending = savedQuestion();
    assert.equal(pending.specification.exchange?.answer, undefined);
    await terminal.send("/morris\r");
    await terminal.contains("Focused native check");
    await terminal.send("\r");
    await terminal.wait(
      () => provider.answer.reached,
      "Native lead did not resume the recorded answer",
    );
    await terminal.contains("Updating the draft");
    await terminal.capture("status-dock-working");
    provider.answer.release();
    await terminal.contains("Awaiting incorporation");
    await terminal.send("/morris-status inspect\r");
    await terminal.inspectorContains("9 satisfied");
    terminal.assertStyledText("2 open", { fg: "status.error" });
    terminal.assertStyledText("2 partial", { fg: "status.warning" });
    assert(!terminal.inspectorLines().join(" ").toLowerCase().includes("recheck"), terminal.text());
    await terminal.selectRow("Verification");
    await terminal.send("\r");
    await terminal.inspectorContains("Question and resume are covered.");
    terminal.assertStyledText("◐ Partial", { fg: "status.warning" });
    await terminal.capture("status-board-answer-evidence");
    await terminal.closeDetail();
    await terminal.send("\x1b");
    await terminal.waitForRail();
    const answered = savedQuestion();
    assert.equal(answered.specification.exchange?.answer?.text, "Focused native check");
    assert.deepEqual(answered.specification.draft.coverage, pending.specification.draft.coverage);
    assert.equal(answered.specification.status, "interrogating");
    assert(!("graph" in answered) && !("approved" in answered), JSON.stringify(answered));

    const beforeResume = provider.requests.length;
    await resumeDiscovery(terminal, "Legacy discovery", 2);
    await terminal.wait(
      () =>
        provider.requests
          .slice(beforeResume)
          .some((request) =>
            request.messages.some((message) =>
              messageText(message).includes("Resume Morris discovery"),
            ),
          ),
      "Legacy open properties did not resume discovery",
    );
    await terminal.contains("Problem First");
    await terminal.send("/morris-status inspect\r");
    await terminal.contains("13 open");
    await terminal.selectRow("Problem First");
    assertMark(terminal, "Problem First", "○", "status.error");
    await terminal.capture("status-board-legacy-open");
    await terminal.send("\x1b");
    await resumeDiscovery(terminal, "Specification and linked work", 0);
    await terminal.waitForRail();
    await terminal.wait(
      () =>
        terminal
          .railText()
          .split("\n")
          .some((line) => line.includes("×") && line.includes("Verify the handoff")),
      "The linked Beads statuses did not load",
    );
    assert(!terminal.railText().includes("Specification"), terminal.railText());
    await terminal.send("Explain the progress of the linked work.\r");
    await checkLeadWrap(terminal, linkedSentence);
    const states = [
      ["Verify the handoff", "×", "status.error", "Blocked"],
      ["Keep the lead available", "◐", "accent", "In progress"],
      ["Record property evidence", "●", "status.success", "Closed"],
    ] as const;
    for (const [label, mark, tone] of states) {
      assertMark(terminal, label, mark, tone, true);
    }
    await terminal.send("What would unblock verification?");
    await terminal.capture("status-sidebar-linked");
    await terminal.send(toggleStatus);
    await terminal.wait(
      () =>
        terminal.railStart() === undefined &&
        terminal.screen.display.some((line) => line.includes(linkedSentence)),
      "Hiding the sidebar did not restore the transcript to its full width",
    );
    await terminal.contains("What would unblock verification?");
    await terminal.capture("status-sidebar-hidden");
    await terminal.send("\x15");
    await terminal.send("/morris-status inspect\r");
    await terminal.contains("Wave 3");
    for (const [label, mark, tone, status] of states) {
      assertMark(terminal, label, mark, tone);
      assert(
        terminal
          .inspectorLines()
          .some((line) => line.includes(label) && line.trimEnd().endsWith(status)),
        terminal.text(),
      );
    }
    await terminal.capture("status-board-linked");
    await terminal.send("\x1b");
    await terminal.wait(
      () => !terminal.inspectorLines().some((line) => line.trim() === "? keys"),
      "The evidence board did not close",
    );
    await terminal.send("/plan\r");
    await terminal.contains("Enter details");
    const selectedTask = (title: string) =>
      terminal.wait(
        () =>
          terminal.inspectorLines().some((line) => {
            const divider = line.lastIndexOf(" │ ");
            const graph = divider < 0 ? line : line.slice(0, divider);

            return (
              graph.trimStart().startsWith("› ") &&
              (graph.trimEnd().endsWith(`  ${title}`) || graph.includes(`  ${title} · `))
            );
          }),
        `The plan graph did not select ${title}`,
      );
    await selectedTask("Record property evidence");
    for (const title of ["Keep the lead available", "Verify the handoff"]) {
      await terminal.send("j");
      await selectedTask(title);
    }
    assertMark(terminal, "Verify the handoff", "×", "status.error");
    await terminal.inspectorContains("The selected bead matches the reviewed work.");
    await terminal.inspectorContains("§ Requirements");
    await terminal.inspectorContains("R1 · Show property assessments");
    await terminal.inspectorContains(
      "Acceptance · Inspect evidence while preserving question state",
    );
    await terminal.capture("morris-breakdown-with-details");
    const verify = provider.linked["bd-verify"];
    assert(verify !== undefined);
    verify.status = "open";
    await terminal.wait(
      () => terminal.inspectorLines().some((line) => line.includes("1 open")),
      "The open count in the plan inspector did not refresh",
      15_000,
    );
    await terminal.send("\r");
    await terminal.inspectorContains("The selected bead matches the reviewed work.");
    assert.deepEqual(
      new Set(provider.reads),
      new Set([
        "/v0/beads/context",
        ...Object.keys(provider.linked).map((key) => `/v0/beads/issues/${key}`),
      ]),
    );
    assert.deepEqual(provider.errors, []);
  } finally {
    provider.reassessment.release();
    provider.answer.release();
    await terminal.close();
  }
}

async function checkRegular(
  create: TerminalFactory,
  records: Records,
  state: string,
  provider: SocratesProvider,
): Promise<void> {
  const terminal = create(records.planOnlySession, { mode: "regular" });
  try {
    await terminal.waitForRail();
    await terminal.contains("Local plan");
    await checkGraph(terminal);
    const transcript = () => {
      const end = terminal.railStart();

      return terminal.screen.display
        .map((_, row) => terminal.screen.rowText(row, 0, end))
        .join("\n");
    };
    await terminal.wait(
      () =>
        ["4 tasks", "Keep assessment history", "Review changes in the dock"].every((text) =>
          transcript().includes(text),
        ),
      "The lead did not show the replayed dependency graph",
    );
    assert(!/Wave [12]/u.test(transcript()), transcript());
    await terminal.send("\x0f");
    await terminal.contains("Both versions can be reviewed in the dock.");
    await terminal.send("\x0f");
    const draft =
      "Confirm that reviewing a standalone task and its requirements preserves my unsent message in regular mode.";
    await terminal.send(draft);
    await checkLeadWrap(terminal, draft);
    await terminal.send(toggleStatus);
    await terminal.wait(
      () =>
        terminal.railStart() === undefined &&
        terminal.screen.display.some((line) => line.includes(draft)),
      "Regular mode did not restore the full editor width",
    );
    await terminal.send(toggleStatus);
    await terminal.waitForRail();
    await terminal.send("\x15");
    await terminal.send("/plan\r");
    await terminal.contains("Enter details");
    await terminal.contains("Record property evidence");
    assert(
      !/No Morris specification|Wave 1/u.test(
        terminal.attachedInspector("Standalone work breakdown", "Enter details").join("\n"),
      ),
      terminal.text(),
    );
    await terminal.resize(60, 24);
    await terminal.contains("Review changes in the dock");
    await terminal.capture("status-board-plan-only");
    await terminal.send("\r");
    await terminal.inspectorContains("Old assessments remain inspectable after a revision.");
    await terminal.send("\x1b");
    await terminal.contains("Enter details");
    await terminal.send("\x1b");
    await terminal.resize(wideColumns, wideRows);
    await terminal.waitForRail();
    await terminal.send("/morris-status min\r");
    await terminal.wait(
      () => terminal.railStart() === undefined,
      "The old plan's sidebar did not close",
    );
    await terminal.send("/morris --markdown Fresh discovery\r");
    await terminal.waitForRail();
    await terminal.contains("Not planned");
    await terminal.contains("Problem First");
    assertMark(terminal, "Problem First", "○", "status.error");
    assert(!terminal.railText().includes("Review changes in the dock"), terminal.railText());
    await terminal.send(`${ownershipPrompt}\r`);
    await terminal.contains("Assessment ownership");
    await terminal.contains("Discovery store");
    await terminal.waitForRail();
    await terminal.capture("socrates-draft-diagram");
    provider.ownershipDiagram.release();
    await terminal.contains(ownershipQuestion);
    await terminal.contains(ownershipAnswer);
    const fresh = () =>
      saved(
        state,
        "SELECT record FROM discoveries WHERE json_extract(record, '$.title') = ?",
        "Fresh discovery",
      ).specification;
    const pending = fresh();
    assert.equal(pending.exchange?.prompt.question, ownershipQuestion);
    assert.equal(pending.exchange.answer, undefined);
    assert.deepEqual(pending.draft.blockingQuestions, [ownershipQuestion]);
    await terminal.send("\r");
    await terminal.contains("The ownership decision is recorded.");
    const revised = fresh();
    assert.equal(revised.exchange, undefined);
    assert.deepEqual(revised.draft.blockingQuestions, []);
    assert.equal(revised.draft.decisions[0]?.evidence, ownershipAnswer);
    assert.equal(revised.draft.requirements[0]?.acceptance, ownershipCriterion);
    const before = new Map(
      pending.draft.coverage.assessments.map((item) => [item.propertyId, item]),
    );
    const after = new Map(
      revised.draft.coverage.assessments.map((item) => [item.propertyId, item]),
    );
    assert.deepEqual(new Set(after.keys()), new Set(before.keys()));
    assert.deepEqual(
      new Set(
        [...after.keys()].filter(
          (key) => JSON.stringify(before.get(key)) !== JSON.stringify(after.get(key)),
        ),
      ),
      new Set(["scope", "verification"]),
    );
    assert.equal(after.get("scope")?.status, "satisfied");
    assert.equal(after.get("scope")?.reason, ownershipAnswer);
    assert.equal(after.get("verification")?.status, "partial");
    assert(after.get("verification")?.reason.includes("R1") === true);
    await terminal.contains("Checked the saved discovery for remaining gaps.");
  } finally {
    provider.ownershipDiagram.release();
    await terminal.close();
  }
}

async function checkPublication(
  create: TerminalFactory,
  project: string,
  agent: string,
  state: string,
  env: NodeJS.ProcessEnv,
  sourceUrl: string,
  beadsProject: string,
  provider: SocratesProvider,
): Promise<void> {
  const config = join(dirname(state), "handoff-config.json");
  const model = { provider: "openai-codex", model: "local-review", reasoning: "off" };
  await writeJson(join(agent, "models.json"), {
    providers: {
      fixture: {
        baseUrl: `${sourceUrl}/v1`,
        api: "openai-completions",
        apiKey: "fixture",
        models: [{ id: "tiny" }],
      },
      "openai-codex": {
        baseUrl: `${sourceUrl}/v1`,
        api: "openai-completions",
        apiKey: "fixture",
        models: [{ id: "local-review" }],
      },
    },
  });
  await writeJson(config, {
    profile: Object.fromEntries(
      ["lead", "worker", "reviewer", "explorer"].map((role) => [role, model]),
    ),
    runtime: {
      enabled: true,
      projects: [
        {
          root: project,
          source: { url: sourceUrl, projectId: beadsProject },
          base: "origin/main",
          beadsWorkspace: project,
          beadsDatabase: "fixture",
        },
      ],
    },
    integrations: {
      worktrees: { enabled: true, executable: "/usr/bin/false" },
      publisher: { enabled: true, executable: "/usr/bin/false" },
    },
  });
  const configured = { ...env, STUDIO_CONFIG: config };
  const record = await seedPublication(project, configured);
  const terminal = create(record.session, {
    env: configured,
    columns: 132,
    rows: 36,
    model: "openai-codex/local-review",
    args: ["--use-theme", "sage-midnight"],
  });
  const before = [...provider.reads];
  const title = "Approve Event export and guide";
  const frame = () => {
    const geometry = terminal.findAttachedFrame(title);
    if (geometry === undefined) {
      return [];
    }

    const [top, bottom, left, right] = geometry;

    return Array.from({ length: bottom - top - 1 }, (_, row) =>
      terminal.screen.rowText(top + 1 + row, left + 2, right - 1),
    );
  };
  const open = async () => {
    await terminal.send("/plan-approve\r");
    await terminal.wait(
      () => frame().some((line) => line.includes("▸ Overview")),
      "Approval did not open its overview",
    );
  };
  const cancel = async () => {
    await terminal.send("\x1b");
    await terminal.wait(() => frame().length === 0, "Escape did not dismiss the approval");
  };
  const leadTranscript = "The specification and the five beads are ready for handoff review.";
  const assertModal = () => {
    const { rows, columns } = terminal.screen;
    assert.deepEqual(
      terminal.findAttachedFrame(title),
      [0, rows - 2, 0, columns - 1],
      terminal.text(),
    );
    assert(
      terminal.screen.rowText(rows - 1).includes("Alt+M hide to conversation"),
      terminal.text(),
    );
    assert(!terminal.text().includes(leadTranscript));
    terminal.assertStyledText(title, { fg: sage.colors.borderAccent, bold: true, lines: [0] });
    const bounds = terminal.screen.findText(0, title)[0];
    assert(bounds !== undefined);
    const [start, end] = bounds;
    for (let column = 0; column < columns; column++) {
      assert.equal(
        terminal.screen.cell(0, column).reverse,
        column >= start && column < end,
        terminal.text(),
      );
    }
  };
  const assertAction = (label: string, fg: string) => {
    const footer = terminal.screen.rows - 1;
    const lines = [footer - 3, footer - 2, footer - 1];
    terminal.assertStyledText(label, { fg, bold: true, lines });
    assert(
      lines.some((row) =>
        terminal.screen
          .findText(row, label)
          .some(([start, end]) =>
            Array.from({ length: end - start + 2 }, (_, i) =>
              terminal.screen.cell(row, start - 1 + i),
            ).every((cell) => cell.reverse),
          ),
      ),
      terminal.text(),
    );
  };
  try {
    await terminal.contains(leadTranscript);
    await terminal.waitForRail();
    await terminal.contains("local-review");
    await terminal.send("/plan\r");
    await terminal.contains("Enter details");
    await terminal.send("j\r");
    await terminal.contains("Esc back");
    await terminal.send("\x1bm");
    await terminal.contains("Alt+M reopen");
    await open();
    assertModal();
    assertAction("Enter to review specification", sage.colors.success);
    assertAction("Esc to cancel", sage.colors.error);
    const first = frame();
    await terminal.capture("socrates-handoff");
    assert(
      first.some((line) => line.includes("Implementation") && line.includes("Delivery")),
      first.join("\n"),
    );
    const wide = flat(first.join(" "));
    for (const field of [
      "◇ Draft · v1",
      "● 13 satisfied",
      "After Define the event schema",
      "R1 Export events using a documented JSON schema",
      "No prerequisites",
    ]) {
      assert(wide.includes(field), wide);
    }
    const deliveryFrame = terminal.findAttachedFrame(title);
    assert(deliveryFrame !== undefined, terminal.text());
    const [top, bottom, left, right] = deliveryFrame;
    const rows = Array.from({ length: bottom - top - 1 }, (_, row) => top + 1 + row);
    const column = rows.flatMap((row) =>
      terminal.screen.findText(row, "Delivery", left + 2, right - 1),
    )[0]?.[0];
    assert(column !== undefined);
    const delivery = rows
      .filter((row) => terminal.screen.cell(row, column - 2).data === "│")
      .map((row) => terminal.screen.rowText(row, column, right - 1).trim())
      .filter(Boolean)
      .join(" ");
    assert.equal(
      delivery,
      "Delivery  2 PRs Implement the JSON exporter Also includes Define the event schema Document the export Also includes Define the event schema, Prepare a guide example Stays local Record exploratory notes Merge · Manual approval",
      first.join("\n"),
    );
    terminal.assertStyledText("● 13 satisfied", { fg: sage.colors.success });
    terminal.assertStyledText("R1", { fg: sage.colors.accent });
    await terminal.send("\r");
    await terminal.wait(
      () => frame().some((line) => line.includes("▸ Specification")),
      "Handoff did not advance",
    );
    const specification = frame();
    await terminal.send("\x1b[109;3:1u\x1b[109;3:3u");
    await terminal.contains(leadTranscript);
    assert.equal(frame().length, 0);
    await terminal.send("\x1b[109;3:1u\x1b[109;3:2u");
    await terminal.wait(
      () => frame().some((line) => line.includes("▸ Specification")),
      "Handoff did not resume",
    );
    assert.deepEqual(frame(), specification);
    await cancel();
    await terminal.contains("Alt+M reopen");
    await terminal.send("\x1bm");
    await terminal.contains("Esc back");
    await terminal.send("\x1b");
    await terminal.contains("Enter details");
    await terminal.send("\x1b");
    await terminal.wait(
      () => !terminal.text().includes("Alt+M hide to conversation"),
      "Breakdown did not close",
    );
    await terminal.waitForRail();
    await terminal.contains(leadTranscript);
    await terminal.resize(60, 24);
    await open();
    assertModal();
    assertAction("Enter for more", sage.colors.success);
    assert(
      ["Implementation", "Enter for more"].every((text) => frame().join(" ").includes(text)),
      frame().join("\n"),
    );
    assert(
      !frame().some((line) => line.includes("Implementation") && line.includes("Delivery")),
      frame().join("\n"),
    );
    await terminal.capture("socrates-handoff");
    const pages: string[] = [];
    const rulesIn = new Set<string>();
    const finalAction = "Enter to approve and queue work";
    for (let page = 0; page < 60; page++) {
      const visible = frame();
      const current = visible.join("\n");
      const content = flat(current);
      pages.push(content);
      if (visible.some((row) => row === "─".repeat(terminal.screen.columns - 4))) {
        for (const tab of ["Specification", "Bead details"]) {
          if (content.includes(`▸ ${tab}`)) {
            rulesIn.add(tab);
          }
        }
      }

      if (["▸ Specification", "Scope", "Requirements"].every((text) => content.includes(text))) {
        await terminal.capture("socrates-reviewed-specification");
      }

      if (["standard", "off reasoning", "Owns"].every((text) => content.includes(text))) {
        await terminal.capture("socrates-worker-assignment");
      }

      if (content.includes(finalAction)) {
        break;
      }

      await terminal.send("\r");
      await terminal.wait(
        () => frame().length > 0 && frame().join("\n") !== current,
        "Enter did not advance the displayed review",
      );
    }
    assert(pages.at(-1)?.includes(finalAction) === true, pages.join("\n"));
    assert(pages.at(-1)?.includes("▸ Bead details") === true, pages.at(-1));
    assert.deepEqual(rulesIn, new Set(["Specification", "Bead details"]));
    assertModal();
    assertAction(finalAction, sage.colors.success);
    assertAction("Esc to cancel", sage.colors.error);
    await terminal.capture("socrates-handoff-confirm");
    const evidence = pages.join(" ");
    for (const field of [
      "Delivery 2 PRs",
      "Also includes Define the event schema, Prepare a guide example",
      "Merge · Manual approval",
      "▸ Specification",
      "R1",
      "▸ Bead details",
      "schema/events.json",
      "notes/export.md",
      "src/export.ts",
      "examples/event.json",
      "docs/export.md",
      "• R1 Export events using a documented JSON schema",
      "standard off reasoning",
      "openai-codex/local-review",
    ]) {
      assert(evidence.includes(field), evidence);
    }
    assert(
      !/The guide reproduces the example output\.|Controller check|Worker standard/u.test(evidence),
      evidence,
    );
    await cancel();
    await terminal.contains("Implementation");
    assert.deepEqual(provider.reads, before);
    const current = saved(state, "SELECT record FROM discoveries WHERE id=?", record.id);
    assert(!("handoff" in current) && !("approved" in current));
    assert.equal(current.specification.status, "interrogating");
  } finally {
    await terminal.close();
  }
}

const {
  values: { output, studio },
} = parseArgs({ options: { output: { type: "string" }, studio: { type: "string" } } });
const launcher = resolve(studio ?? join(root, "scripts/indie"));
const packageRoot = dirname(dirname(await realpath(launcher)));
const beadsProject = crypto.randomUUID();
const provider = socratesProvider(
  beadsProject,
  await readFile(join(root, "resources/socrates/references/data-change-planning.md"), "utf8"),
);
const home = await temporary("st-ui-");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 30,
  fetch: (request) => provider.fetch(request),
});
try {
  assert(server.port !== undefined);
  const { agent, project, env, state } = await fixtureHome(home, {
    port: server.port,
    packageRoot,
  });
  env["STUDIO_CONFIG"] = join(home, "config.toml");
  const sourceUrl = `http://127.0.0.1:${String(server.port)}`;
  const source = { url: sourceUrl, projectId: beadsProject, reviewOnly: true };
  await writeFile(
    env["STUDIO_CONFIG"],
    `[keybindings.lead]\ntoggleStatus = "ctrl+."\n\n[beadsService]\nurl = ${JSON.stringify(source.url)}\nprojectId = ${JSON.stringify(source.projectId)}\nreviewOnly = true\n`,
  );
  await using api = await fixtureProducerApi(await requireProducer(), env);
  env["STUDIO_PRODUCER_SOCKET"] = api.socket;
  const settingsPath = join(agent, "settings.json");
  const settings = z.record(z.string(), z.unknown()).parse(await readJson(settingsPath));
  await writeJson(settingsPath, { ...settings, retry: { enabled: false, maxRetries: 0 } });
  const records = await seedSocrates(project, env, sourceUrl, beadsProject);
  provider.seed(records);
  const create: TerminalFactory = (session, options) =>
    new PiTerminal({ project, env, output, launcher, session, ...options });
  await checkStatus(create, records, state, provider, output);
  await checkWorkerSidebar(create, project, env, source, provider.linked, records.readyDraft);
  await checkRegular(create, records, state, provider);
  const csv = create(records.csvSession);
  try {
    await csv.contains(csvStart);
    await checkCsvWorkflow(csv, state, provider, assertMark);
  } finally {
    provider.csvDiagramPainted.release();
    provider.csvRecap.release();
    await csv.close();
  }
  await checkPublication(create, project, agent, state, env, sourceUrl, beadsProject, provider);
  assert.deepEqual(provider.errors, []);
} finally {
  provider.releaseAll();
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
console.log(
  "Native property-first planning, design diagrams and decisions, reviewed graph expansion, palette surfaces, and fullscreen, regular and narrow terminal interactions passed.",
);
