import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  addExtension,
  fixtureHome,
  flat,
  outputArgument,
  PiTerminal,
  readJson,
  root,
  seedSession,
  temporary,
} from "./pi-terminal-fixture.ts";

const proposal = {
  summary: "Ship the event exporter and guide independently.",
  pullRequestMerge: "manual",
  tasks: [
    {
      key: "event-schema",
      title: "Define the event schema",
      description: "Define the fields shared by the exporter and guide.",
      acceptance: "The schema defines the event ID, type, and timestamp.",
      requirements: ["R1"],
      owns: ["schema/events.json"],
      check: ["bun", "test", "schema"],
      delivery: "local",
    },
    {
      key: "operator-notes",
      title: "Record exploratory notes",
      description: "Keep exploratory observations in the local project.",
      acceptance: "The operator can inspect the notes locally.",
      requirements: ["R1"],
      owns: ["notes/export.md"],
      hold: true,
      delivery: "local",
    },
    {
      key: "json-export",
      title: "Export events as JSON",
      description: "Write the exporter against the reviewed schema.",
      acceptance: "The exporter emits valid schema-compatible JSON.",
      requirements: ["R1"],
      owns: ["exporter"],
      blockedBy: ["event-schema"],
      check: ["bun", "test", "exporter"],
      delivery: "pull-request",
    },
    {
      key: "export-guide",
      title: "Document the event export",
      description: "Show a complete exporter example in the guide.",
      acceptance: "The guide example passes the documented check.",
      requirements: ["R1"],
      owns: ["guide"],
      blockedBy: ["event-schema"],
      delivery: "pull-request",
    },
  ],
};
const output = outputArgument();
const home = await temporary("st-review-");
try {
  const { project, agent, env, state } = await fixtureHome(home, { projectName: "event-export" });
  const receipt = join(home, "approval.json");
  const fixture = join(home, "review.ts");
  await writeFile(
    fixture,
    `
import { writeFileSync } from 'node:fs';
import { reviewPlan } from ${JSON.stringify(join(root, "planning/approval.ts"))};
import { draftSchema } from ${JSON.stringify(join(root, "planning/plan.ts"))};
export default function(pi) {
  pi.registerCommand('review-plan', {description:'Review isolated acceptance plan', async handler(_,ctx) {
    const accepted = await reviewPlan(ctx, 'Approve Event export and guide', {
      draft: draftSchema.parse(${JSON.stringify(proposal)}),
      context: [
        {label:'Execution',value:'background'},
        {label:'Project',value:${JSON.stringify(project)}},
        {label:'Beads',value:'a937016c-0f84-46a8-b579-333cbf926866'},
      ],
      publications: [
        {label:'PR from json-export',value:'Includes event-schema, json-export'},
        {label:'PR from export-guide',value:'Includes event-schema, export-guide'},
      ],
      specification: 'Objective · Make event export reusable\\n\\nR1 · Export events and document their use.\\nAcceptance · The examples produce schema-compatible JSON.\\n\\nDecision D1 · Publish the exporter and guide independently. Merge manually. Keep exploratory notes local.',
    }, 'create tasks and implement');
    writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({accepted}));
    ctx.ui.notify(accepted ? 'Fixture approved; execution disabled' : 'Fixture cancelled', 'info');
  }});
}
`,
  );
  await addExtension(agent, fixture);
  const session = (
    await seedSession(
      `
import {SessionManager} from '@earendil-works/pi-coding-agent';
const session=SessionManager.create(process.argv[1]);
session.appendMessage({role:'user',content:'Review the event exporter and guide before creating tasks.',timestamp:Date.now()});
console.log(session.getSessionFile());
`,
      env,
      [project],
    )
  ).trim();
  const terminal = new PiTerminal({ project, env, output, session });
  try {
    await terminal.contains("Review the event exporter and guide");
    await terminal.send("/review-plan\r");
    for (const text of [
      "Approve Event export and guide",
      "Define the event schema",
      "Export events as JSON",
      "Task details",
      "Acceptance",
    ]) {
      await terminal.contains(text);
    }
    const column = (text: string) =>
      terminal.screen.display.find((line) => line.includes(text))?.indexOf(text) ?? -1;
    const graphColumn = column("Task dependencies");
    const detailColumn = column("Task details");
    assert(graphColumn >= 0 && graphColumn < detailColumn && detailColumn > 30, terminal.text());
    await terminal.wait(() => {
      const lines = terminal.screen.display;

      return Boolean(
        lines[0]?.startsWith("╭─ Approve Event export") === true &&
          lines.at(-1)?.startsWith("╰") === true &&
          lines.at(-2)?.includes("Esc cancel"),
      );
    }, "The framed approval did not use the terminal height");
    await terminal.capture("plan-review-graph");
    const colors = new Set<string>();
    for (const [row, line] of terminal.screen.display.entries()) {
      for (let index = 0; index < line.length; index++) {
        const cell = terminal.screen.cell(row, index);
        if ("│├┤┬┴┼╭╮╰╯●".includes(cell.data) && cell.data.length > 0) {
          colors.add(cell.fg);
        }
      }
    }
    assert(colors.size > 1, terminal.text());
    await terminal.resize(60, 24);
    await terminal.contains("Approve Event export and guide");
    await terminal.contains("Define the event schema");
    await terminal.capture("plan-review-graph");
    await terminal.send("\r");
    assert(!existsSync(receipt), "Enter approved before the review reached the end");
    await terminal.send("\x1b");
    await terminal.contains("Fixture cancelled");
    assert.deepEqual(await readJson(receipt), { accepted: false });
    await unlink(receipt);
    await terminal.resize(100, 32);
    await terminal.send("/review-plan\r");
    await terminal.contains("Approve Event export and guide");
    const reviewText = () => {
      const lines = terminal.screen.display.slice(1, -1).map((line) => line.slice(1, -1));
      let divider = 0;
      let greatest = 0;
      for (let column = 0; column < terminal.screen.columns - 2; column++) {
        const count = lines.filter((line) => line[column] === "│").length;
        if (count > greatest) {
          divider = column;
          greatest = count;
        }
      }

      return greatest >= terminal.screen.rows - 4
        ? flat(lines.map((line) => line.slice(0, divider)).join(" ")) +
            "\n" +
            flat(lines.map((line) => line.slice(divider + 1)).join(" "))
        : flat(lines.join(" "));
    };
    let seen = reviewText();
    let details = false;
    const action = "Enter create tasks and implement";
    for (let row = 0; row < 800 && !terminal.text().includes(action); row++) {
      await terminal.send("j");
      seen += `\n${reviewText()}`;
      if (
        !details &&
        ["Acceptance", "Requirements", "Owns", "Verification"].every((field) =>
          terminal.text().includes(field),
        )
      ) {
        await terminal.capture("plan-review-details");
        details = true;
      }
    }
    assert(terminal.text().includes(action), terminal.text());
    for (const field of [
      "Execution",
      "background",
      "Project",
      "Beads",
      "a937016c",
      "Includes event-schema, json-export",
      "Acceptance",
      "Requirements",
      "Owns",
      "Admission",
      "on hold",
      "Delivery",
      "Verification",
      "schema/events.json",
      "Blocked by",
      "R1",
      "Merge manually",
    ]) {
      assert(seen.includes(field), `Review lost ${JSON.stringify(field)}`);
    }
    assert(seen.replace(/\s/gu, "").includes(project), `Review lost project path ${project}`);
    assert(!existsSync(receipt), "Scrolling submitted the plan");
    await terminal.capture("plan-review-end");
    await terminal.send("\r");
    await terminal.contains("Fixture approved; execution disabled");
    assert.deepEqual(await readJson(receipt), { accepted: true });
    assert(!existsSync(join(state, "runtime.sqlite")), "Fixture started runtime execution");
  } finally {
    await terminal.close();
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
console.log(
  "Native plan review preserved its colored graph, narrow layout, complete approval context, cancellation and scroll-before-approval gate.",
);
