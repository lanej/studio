import { parseArgs } from "node:util";
import assert from "node:assert/strict";
import { join } from "node:path";
import { z } from "zod";
import { flat, PiTerminal, readJson, writeJson } from "./pi-terminal-fixture.ts";
import { taskPanelSession } from "./task_panel_session.ts";

const {
  values: { input, output },
} = parseArgs({ options: { input: { type: "string" }, output: { type: "string" } } });
assert(input !== undefined && output !== undefined, "--input and --output are required");
const fixture = z
  .object({
    project: z.string(),
    env: z.record(z.string(), z.string()),
    source: z.unknown(),
    task: z.string(),
    question: z.string(),
    answer: z.string(),
  })
  .parse(await readJson(input));
const session = await taskPanelSession(
  fixture.project,
  fixture.env,
  fixture.source,
  fixture.task,
  "operator-decision-fixture-ready",
);
const terminal = new PiTerminal({
  project: fixture.project,
  env: { ...fixture.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
  output,
  session,
  columns: 100,
  rows: 36,
});
try {
  await terminal.contains("operator-decision-fixture-ready");
  await terminal.send(`/tasks ${fixture.task}\r`);
  await terminal.contains("Operator decision evidence");
  await terminal.selectInspectorAction("↗ Answer operator decision");
  await terminal.wait(
    () =>
      flat(
        terminal
          .inspectorLines()
          .map((row) => row.slice(row.lastIndexOf("│") + 1))
          .join(" "),
      ).includes(fixture.question),
    "The inspector did not show the full operator question",
  );
  await terminal.capture("operator-question");
  await terminal.resize(60, 36);
  await terminal.contains("Operator decision evidence");
  await terminal.capture("operator-question");
  await terminal.send("\r");
  await terminal.contains("Esc cancel");
  terminal.answerDrawer(fixture.question);
  await terminal.capture("operator-answer-question");
  await terminal.resize(100, 36);
  terminal.answerDrawer(fixture.question);
  await terminal.capture("operator-answer-question");
  await terminal.send(`${fixture.answer}\r`);
  await terminal.contains("Answer recorded");
  terminal.attachedInspector("Tasks ·");
  await terminal.capture("operator-answer-recorded");
} finally {
  await terminal.close();
  await writeJson(join(output, "ui-cleanup.json"), {
    pid: terminal.process.pid,
    exited: terminal.process.exitCode !== null || terminal.process.signalCode !== null,
  });
}
