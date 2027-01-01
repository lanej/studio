import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { flat, PiTerminal, readJson, root, temporary, writeJson } from "./pi-terminal-fixture.ts";
import { taskPanelSession } from "./task_panel_session.ts";

async function select(terminal: PiTerminal, label: string): Promise<void> {
  for (let step = 0; step < 16; step++) {
    await terminal.send("\t");
    await terminal.pump(100);
    if (
      terminal.screen.display.some((line) =>
        ["↗", "▸", "▾"].some((mark) => line.includes(`› ${mark} ${label}`)),
      )
    ) {
      return;
    }
  }
  await terminal.capture("action-selection-failure");
  assert.fail(`Could not select ${label}\n${terminal.text()}`);
}

async function reveal(terminal: PiTerminal, text: string): Promise<void> {
  for (let step = 0; step < 80; step++) {
    if (flat(terminal.text()).includes(text)) {
      return;
    }

    await terminal.send("j");
  }
  await terminal.contains(text);
}

const {
  values: { input, output },
} = parseArgs({ options: { input: { type: "string" }, output: { type: "string" } } });
assert(input !== undefined && output !== undefined, "--input and --output are required");
const fixture = z
  .object({
    project: z.string(),
    env: z.object({ STUDIO_CONFIG: z.string() }).catchall(z.string()),
    task: z.string(),
  })
  .parse(await readJson(input));
const home = await temporary("st-rec-ui-");
try {
  const config = z
    .object({ runtime: z.record(z.string(), z.unknown()), beadsService: z.unknown() })
    .loose()
    .parse(await readJson(fixture.env.STUDIO_CONFIG));
  const unavailable = join(home, "unavailable.json");
  await writeJson(unavailable, {
    ...config,
    runtime: { ...config.runtime, enabled: false, projects: [] },
  });
  for (const mode of ["retained", "unavailable", "missing"]) {
    const env = {
      ...fixture.env,
      ...(mode === "retained" ? {} : { STUDIO_CONFIG: unavailable }),
      ...(mode === "missing" ? { STUDIO_STATE_DIR: join(home, "missing-state") } : {}),
    };
    const session = await taskPanelSession(
      fixture.project,
      env,
      config.beadsService,
      fixture.task,
      "recovery-fixture-ready",
    );
    for (const columns of [100, 60]) {
      const terminal = new PiTerminal({
        project: fixture.project,
        env,
        output,
        session,
        columns,
        rows: 34,
        args: [
          "--theme",
          join(root, "resources/sage-midnight.json"),
          "--use-theme",
          "sage-midnight",
        ],
      });
      try {
        await terminal.contains("recovery-fixture-ready");
        await terminal.send(`/tasks ${fixture.task}\r`);
        await terminal.contains("Deliberate verifier rejection");
        if (mode === "retained") {
          await terminal.contains("Verification failed");
          await terminal.capture("failed-check");
          await select(terminal, "Open retained diff");
          await terminal.send("\r");
          await reveal(terminal, "+verified prerequisite");
          await terminal.capture("retained-diff");
          await select(terminal, "Retry attempt");
          await terminal.capture("guarded-retry");
        } else if (mode === "unavailable") {
          await reveal(terminal, "Retry unavailable");
          await terminal.capture("recovery-unavailable");
        }

        await select(terminal, "Execution evidence");
        await terminal.send("\r");
        if (mode === "missing") {
          for (let step = 0; step < 10; step++) {
            await terminal.send("j");
          }
          await terminal.contains("No local execution receipts");
        } else {
          await reveal(terminal, "EXPECTED_REJECTION");
        }

        await terminal.capture(`${mode}-execution-evidence`);
      } finally {
        await terminal.close();
      }
    }
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
console.log(
  "Native wide/narrow failed-check, retained diff/output, guarded retry notice, unavailable recovery and missing evidence passed.",
);
