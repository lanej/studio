import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { z } from "zod";
import { flat, messageText, type PiTerminal } from "./pi-terminal-fixture.ts";
import {
  csvAcceptance,
  csvAction,
  csvAlternative,
  csvBrief,
  csvComplete,
  csvContext,
  csvDiagram,
  csvFinished,
  csvQuestion,
  csvRationale,
  csvRationaleMarkdown,
  type SocratesProvider,
} from "./socrates-status-provider.ts";

const csvRecord = z
  .object({
    specification: z.object({
      status: z.string(),
      draft: z.object({ requirements: z.array(z.object({ acceptance: z.string() }).loose()) }),
      exchange: z
        .object({
          prompt: z.object({
            question: z.string(),
            options: z.array(
              z.object({ tradeoffs: z.object({ condition: z.string().optional() }).optional() }),
            ),
            recommendation: z.object({ option: z.string(), rationale: z.string() }).optional(),
          }),
          answer: z.unknown().optional(),
        })
        .optional(),
    }),
    leadPlan: z.object({ draft: z.unknown().optional() }),
  })
  .loose();

export async function checkCsvWorkflow(
  terminal: PiTerminal,
  state: string,
  provider: SocratesProvider,
  assertMark: (terminal: PiTerminal, label: string, mark: string, tone: string) => void,
): Promise<void> {
  const decisionRows = () => {
    for (let y = 0; y < terminal.screen.rows; y++) {
      const left = terminal.screen.findText(y, "╭─ Decision")[0]?.[0];
      if (left === undefined) {
        continue;
      }

      const right = terminal.screen.findText(y, "╮", left)[0]?.[0];
      if (right === undefined) {
        continue;
      }

      return Array.from({ length: terminal.screen.rows - y - 1 }, (_, row) => y + 1 + row)
        .filter((row) => terminal.screen.cell(row, left).data === "│")
        .map((row) => terminal.screen.rowText(row, left + 1, right));
    }
    return [];
  };
  const content = () => flat(decisionRows().join(" ").replaceAll("▎", ""));
  const previewRows = () => {
    const rows = decisionRows();
    return rows.slice(rows.findIndex((row) => row.trim().startsWith("────")) + 1);
  };
  const saved = (kind: "guided" | "complete") => {
    using database = new Database(join(state, "discoveries.sqlite"), { readonly: true });
    const row = database
      .query<
        { record: string },
        [string]
      >("SELECT record FROM discoveries WHERE json_extract(record, '$.title') = ?")
      .get(`CSV ${kind}`);
    assert(row !== null, kind);
    return csvRecord.parse(JSON.parse(row.record));
  };
  await terminal.send("/morris --markdown CSV guided\r");
  await terminal.waitForRail();
  await terminal.send(`${csvBrief}\r`);
  await terminal.contains(csvDiagram);
  await terminal.contains("Gets row diagnostics");
  const rail = flat(terminal.railText());
  assert(rail.includes(`○ Scope ◆ · ◐ Risk: ${csvAction}`), rail);
  assert(rail.includes("◐ Verification · ◐ Harmony: Check identical row errors."), rail);
  terminal.assertStyledText("Risk:", { bold: true });
  assert(terminal.screen.display.some((row) => row.includes("Risk: Choose")));
  assert.equal(rail.split(csvAction).length - 1, 1);
  await terminal.capture("workflow-properties");
  provider.csvDiagramPainted.release();
  await terminal.contains(csvQuestion);
  await terminal.contains(csvContext);
  await terminal.wait(
    () => decisionRows().some((row) => row.includes(`${csvQuestion} ${csvContext}`)),
    "The question and its context should share a wrapped line",
  );
  await terminal.wait(
    () =>
      decisionRows().some((row) =>
        ["Shared validator", csvAlternative, "Type an answer"].every((name) => row.includes(name)),
      ),
    "Fitting options did not share a single row",
  );
  for (const label of ["Use one validation rule set.", "↑↑↑ Same row errors."]) {
    await terminal.wait(
      () => previewRows().some((row) => row.includes(label)),
      `Preview lost ${label}`,
    );
  }
  assert(
    previewRows().every((row) => !row.includes("│")),
    decisionRows().join("\n"),
  );
  const top = terminal.screen.display.findIndex((row) => row.startsWith("╭─ Decision"));
  const bottom = terminal.screen.display.findIndex(
    (row, index) => index > top && row.startsWith("╰"),
  );
  assert(
    terminal.screen.display[top]?.endsWith("╮") === true && bottom - top >= 7,
    terminal.text(),
  );
  assert(!terminal.text().includes("Waiting for your answer"), terminal.text());
  for (const text of [
    "↑↑↑ Same row errors.",
    "↑↑ One fixture set.",
    "↓ Shared release timing.",
    "↓↓ Coupled fixes.",
    "◇ Rules align.",
  ]) {
    await terminal.contains(text);
  }
  const lines = Array.from({ length: bottom - top - 1 }, (_, i) => top + 1 + i);
  for (const [glyph, tone] of [
    ["↑", "status.success"],
    ["↓", "status.error"],
    ["◇", "status.warning"],
  ] as const) {
    terminal.assertStyledText(glyph, { fg: tone, lines });
  }
  const prompt = saved("guided").specification.exchange?.prompt;
  assert.equal(prompt?.question, csvQuestion);
  assert.equal(prompt.options[0]?.tradeoffs?.condition, "Rules align.");
  assert.deepEqual(prompt.recommendation, {
    option: csvAlternative,
    rationale: csvRationaleMarkdown,
  });
  await terminal.contains("★ Separate validators");
  await terminal.contains("→ Shared validator");
  assert(!content().includes(csvRationale), terminal.text());
  await terminal.capture("workflow-question");
  await terminal.send(";");
  await terminal.wait(
    () =>
      decisionRows().some((row) =>
        ["a Shared validator", "s ★ Separate validators", "d Type an answer"].every((text) =>
          row.includes(text),
        ),
      ),
    "Hints changed the geometry of the option row",
  );
  await terminal.capture("workflow-question-hints");
  await terminal.send("\x1b");
  await terminal.contains("→ Shared validator");
  await terminal.send("\x1b[C");
  for (const text of [
    "↓↓↓ Rules may drift.",
    "as each path evolves.",
    `Model recommendation ${csvRationale}`,
  ]) {
    await terminal.wait(() => content().includes(text), `Wide preview omitted ${text}`);
  }
  await terminal.contains("→ ★ Separate validators");
  await terminal.contains("▎ ★ Model recommendation");
  terminal.assertStyledText("▎", { fg: "accent" });
  terminal.assertStyledText("Model recommendation", { fg: "accent", bold: true });
  for (const text of ["read-only", "Give each path its own policy.", "Preview", "Apply"]) {
    terminal.assertStyledText(text, { bold: true });
  }
  await terminal.capture("workflow-question-alternative");
  await terminal.send("l");
  await terminal.wait(
    () =>
      content().includes(
        "Preview and Apply can change their rules independently as each path evolves.",
      ),
    "The full trade-off was not visible in details",
  );
  await terminal.wait(
    () => decisionRows().some((row) => row.includes("▎ ★ Model recommendation")),
    "The details view omitted the recommendation",
  );
  await terminal.send("h");
  await terminal.wait(
    () => content().includes("↓↓↓ Rules may drift."),
    "Details did not return to the chosen option",
  );
  assert.equal(saved("guided").specification.exchange?.answer, undefined);
  await terminal.send("\x1b[D");
  await terminal.contains("↓↓ Coupled fixes.");
  await terminal.send("\x1b");
  await terminal.contains("The CSV question is still open.");
  await terminal.waitForRail();
  assert.equal(saved("guided").specification.exchange?.answer, undefined);
  await terminal.resize(60, 24);
  await terminal.send("/morris\r");
  for (const text of [
    csvContext,
    "→ Shared validator",
    "Trade-offs",
    "↑↑↑ Same row errors.",
    "↓↓ Coupled fixes.",
    "◇ Rules align.",
  ]) {
    await terminal.contains(text);
  }
  await terminal.wait(
    () =>
      terminal.screen.display.some(
        (row) => row.startsWith("╰─") && row.includes("Esc ") && !row.includes("…"),
      ),
    "The narrow decision footer hid a keyboard control",
  );
  await terminal.capture("workflow-question");
  await terminal.resize(54, 18);
  await terminal.contains("→ Shared validator");
  await terminal.wait(
    () => content().replaceAll("╰ ", "").replaceAll("╎ ", "").includes(csvAlternative),
    "The narrow layout dropped part of an option label",
  );
  await terminal.send("j");
  await terminal.wait(
    () => ["Ctrl+U/Ctrl+D", "Give each path"].every((text) => terminal.text().includes(text)),
    "The long answer should advertise scrolling",
  );
  await terminal.send("\x1b[6~");
  await terminal.pump(150);
  assert(terminal.text().includes("→ ★ Separate"), terminal.text());
  await terminal.keys(["\x04", "\x04", "\x04"]);
  await terminal.contains("↓↓↓ Rules may drift.");
  await terminal.wait(
    () => content().includes(csvRationale),
    "The model rationale was not reachable in the narrow decision",
  );
  assert(content().includes(`Selected · ${csvAlternative}`), terminal.text());
  assert(decisionRows().filter((row) => row.includes("▎")).length >= 3, terminal.text());
  await terminal.contains("Enter show choice");
  await terminal.capture("workflow-question-scrolled-tradeoffs");
  await terminal.send("\x15");
  await terminal.contains("Give each path");
  await terminal.send("\x04");
  await terminal.contains("Enter show choice");
  await terminal.send("\r");
  await terminal.contains("→ ★ Separate");
  assert(!content().includes("Selected · "), terminal.text());
  assert.equal(saved("guided").specification.exchange?.answer, undefined);
  await terminal.send("k");
  await terminal.resize(60, 24);
  await terminal.contains("→ Shared validator");
  await terminal.send("\r");
  await terminal.contains("Decision D1 · Use one shared validator");
  await terminal.contains(`R1 acceptance · ${csvAcceptance}`);
  await terminal.capture("workflow-answer-recap");
  provider.csvRecap.release();
  await terminal.contains("Freeze specification for CSV guided");
  assert.equal(saved("guided").specification.status, "interrogating");
  await terminal.send("\x1b");
  await terminal.wait(
    () => !terminal.text().includes("Freeze specification for CSV guided"),
    "Dismissed freeze reopened",
  );
  const guided = saved("guided");
  assert.equal(guided.specification.exchange, undefined);
  assert.equal(guided.specification.draft.requirements[0]?.acceptance, csvAcceptance);

  await terminal.resize(128, 34);
  await terminal.send("/morris --markdown CSV complete\r");
  await terminal.waitForRail();
  const start = provider.requests.length;
  await terminal.send(`${csvComplete}\r`);
  await terminal.contains("Freeze specification for CSV complete");
  const complete = saved("complete");
  assert.equal(complete.specification.exchange, undefined);
  for (const { messages } of provider.requests.slice(start)) {
    const brief = messages.findIndex((message) => messageText(message) === csvComplete);
    if (brief !== -1) {
      assert(
        !messages
          .slice(brief + 1)
          .some(
            (message) => message.tool_calls?.some((call) => call.id === "csv-question") === true,
          ),
      );
    }
  }
  assert.deepEqual(
    complete.specification.draft.requirements,
    guided.specification.draft.requirements,
  );
  assert.deepEqual(complete.leadPlan.draft, guided.leadPlan.draft);
  await terminal.contains("Tab property evidence");
  await terminal.contains("Acceptance");
  assert(
    terminal.screen.display.some(
      (line) => line.includes("Requirements") && line.includes("Decisions"),
    ),
    terminal.text(),
  );
  assertMark(terminal, "Acceptance", "◎", "accent");
  assertMark(terminal, "D1", "●", "status.success");
  assert(!terminal.text().toLowerCase().includes("· resolved"), terminal.text());
  await terminal.capture("workflow-freeze-summary");
  await terminal.send("\t");
  await terminal.contains("Property assessments");
  await terminal.contains("Tab summary");
  const rationale = "The brief and R1 define read-only preview and guarded apply.";
  const evidence = () =>
    flat(terminal.screen.display.map((line) => line.trim().replace(/^│|│$/gu, "")).join(" "));
  await terminal.wait(
    () => evidence().includes(rationale),
    "The Markdown evidence omitted its rationale",
  );
  assertMark(terminal, "Problem First", "●", "status.success");
  assert(!evidence().includes("· Satisfied"));
  assert.equal(evidence().split(rationale).length - 1, 1);
  assert(
    !terminal.text().includes("**read-only preview**") && !terminal.text().includes("`R1`"),
    terminal.text(),
  );
  await terminal.send("\r");
  assert.equal(saved("complete").specification.status, "interrogating");
  await terminal.capture("workflow-freeze-evidence");
  await terminal.send("\x1b");
  assert.equal(saved("complete").specification.status, "interrogating");
  assert(!terminal.text().includes("studio:"), terminal.text());
  await terminal.send("\x0f");
  await terminal.contains("studio:");
  await terminal.send("\x0f");
  await terminal.wait(
    () => !terminal.text().includes("studio:"),
    "Document output did not collapse",
  );
  await terminal.resize(60, 24);
  await terminal.send("/spec-freeze\r");
  await terminal.contains("Tab property evidence");
  await terminal.capture("workflow-freeze-summary");
  for (let page = 0; page < 8 && !terminal.text().includes("Enter freeze spec"); page++) {
    await terminal.send("\r");
  }
  await terminal.contains("Enter freeze spec");
  assert.equal(saved("complete").specification.status, "interrogating");
  await terminal.send("\r");
  await terminal.contains(csvFinished);
  const frozen = saved("complete");
  assert.equal(frozen.specification.status, "frozen");
  assert(!("approved" in frozen) && !("handoff" in frozen));
  await terminal.send("/morris-status spec\r");
  await terminal.contains("Morris v1");
  assertMark(terminal, "Morris v1", "◉", "accent");
  await terminal.contains("Requirements");
  await terminal.capture("workflow-specification");
  await terminal.send("\x1b");
  await terminal.send("/morris-end\r");
  await terminal.contains("Direct coding. Resume a saved discovery with /discoveries.");
  assert.deepEqual(saved("complete"), frozen);
}
