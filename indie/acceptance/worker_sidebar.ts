import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { z } from "zod";
import { flat, seedSession, writeJson, type PiTerminal } from "./pi-terminal-fixture.ts";

const question = "If the selected bead disappears on refresh, should focus move to its parent?";
const draft = "Keep the graph visible while I inspect the worker.";
export const workerPrompt = "Walk me through the focus change before I answer the worker.";
export const workerReply = `The lead keeps your draft and cursor while you inspect an assignment. You can return to the same sentence after answering the worker.

### Graph navigation

\`worker-restore\` keeps the selected bead in place when the task list refreshes. The open question is what to select if that bead disappears.

The parent preserves the workstream. When the parent is gone too, the first remaining bead gives the worker a deterministic fallback.

Answering resumes the same assignment. The reviewer can then check that the agreed fallback works on the updated graph.

The resize and draft-preservation assignments can continue independently while you decide.`;

const seed = `
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { Discoveries } from './discovery/store.ts';
import { draftSchema, planDigest } from './planning/plan.ts';
import { runtimeProjectSchema } from './config.ts';
import { coverageToken } from './socrates/assessment.ts';
import { ExecutionStore, executionSchema } from './execution/store.ts';
const [project, sourceJson, question, draftJson] = process.argv.slice(1);
const authority = JSON.parse(sourceJson);
const session = SessionManager.create(project);
const discoveries = new Discoveries();
const runtime = new ExecutionStore();
const record = discoveries.create(project, session.getSessionId(), 'Lead focus and graph navigation');
const titles = {
  base: 'Record the graph selection',
  restore: 'Restore the selected graph node',
  resize: 'Keep the graph visible on resize',
  review: 'Preserve the draft when focus changes',
  keys: 'Document graph navigation keys',
  focus: 'Capture the focused bead',
  empty: 'Explain an empty selection',
  search: 'Find a bead by title',
  edges: 'Describe linked dependencies',
  filter: 'Filter finished assignments',
  resume: 'Resume the selected assignment',
  audit: 'Verify navigation after reload',
};
const parents = {empty:'restore', search:'focus', edges:'search', filter:'edges', resume:'review', audit:'resume'};
const closed = new Set(['base', 'keys', 'focus']);
const phases = {restore:'awaiting-decision',resize:'running',review:'reviewing'};
const tasks = Object.entries(titles).map(([key,title]) => ({
  key,title, description:title, acceptance: 'Keep the lead usable through refresh.',
  blockedBy: key === 'base' ? [] : [parents[key] ?? 'base'], owns:[key+'.ts'], requirements:['R1'],
}));
const graph = draftSchema.parse({summary:'Preserve the lead draft across graph navigation.', tasks});
const target = runtimeProjectSchema.parse({root:project, source:authority, base:'main', beadsWorkspace:project, beadsDatabase:'fixture'});
const linked = discoveries.change(record.id, row => {
  row.specification = {status:'frozen',version:1,acceptedRevision:row.revision,draft:JSON.parse(draftJson)};
  row.specification.coverageRevision = coverageToken(row.specification);
  row.leadPlan.draft = graph;
  row.approved = planDigest(graph);
  row.graph = Object.fromEntries(tasks.map(task => [task.key, 'worker-'+task.key]));
  row.graph.root = 'worker-root';
  row.handoff = {operation:crypto.randomUUID(), revision:row.revision, digest:row.approved, phase:'complete',target:{...target,id:authority.projectId}};
});
const beads = {};
for (const task of tasks) {
  const id = crypto.randomUUID();
  const phase = phases[task.key];
  const status = phase ? 'in_progress' : closed.has(task.key) ? 'closed' : 'open';
  const bead = {id:linked.graph[task.key],title:task.title,status,
    assignee:phase?'pi:'+id:'', revision:'fixture-revision', acceptance_criteria:task.acceptance,
    metadata:{'studio.graph':linked.revision,'studio.approval':linked.approved,'studio.task':task}};
  beads[bead.id] = bead;
  if(!phase) continue;
  const launchToken = crypto.randomUUID();
  runtime.saveAttempt(executionSchema.parse({id,project:authority.projectId,bead,revision:bead.revision,profile:'personal',
    phase,launchToken, launchSettled:task.key==='restore', message:'',
    operatorDecisions:task.key==='restore'?[{id:crypto.randomUUID(),at:new Date().toISOString(),question,
      binding:{project:authority.projectId,bead:bead.id,revision:bead.revision,launchToken,contract:'a'.repeat(64)}}]:undefined}));
}
session.appendMessage({role:'user',content:'Keep the lead usable while workers implement graph navigation.',timestamp:Date.now()});
session.appendMessage({role:'assistant',content:[{type:'text',text:'The approved graph has twelve beads. Three are finished, and three workers are on their current assignments.\\n\\nThe implementation graph shows their dependencies. Each worker below it is linked to the bead it owns.'}],
  api:'openai-completions',provider:'fixture',model:'tiny',stopReason:'stop',timestamp:Date.now(),
  usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
session.appendCustomEntry('studio:discovery',{id:linked.id,project});
console.log(JSON.stringify({beads,target,session:session.getSessionFile()}));
runtime.close();
discoveries.close();
`;

type TerminalFactory = (session: string, options?: { env?: NodeJS.ProcessEnv }) => PiTerminal;

type ServedBeads = Record<string, { status: string; assignee?: string | undefined }>;

export async function checkWorkerSidebar(
  create: TerminalFactory,
  project: string,
  env: NodeJS.ProcessEnv,
  authority: { url: string; projectId: string; reviewOnly: boolean },
  served: ServedBeads,
  readyDraft: unknown,
): Promise<void> {
  const fixture = z
    .object({
      session: z.string(),
      target: z.unknown(),
      beads: z.record(
        z.string(),
        z.object({ status: z.string(), assignee: z.string().optional() }).loose(),
      ),
    })
    .parse(
      JSON.parse(
        await seedSession(seed, env, [
          project,
          JSON.stringify(authority),
          question,
          JSON.stringify(readyDraft),
        ]),
      ),
    );
  Object.assign(served, fixture.beads);
  const config = join(dirname(project), "worker-config.json");
  const runtime = { enabled: false, projects: [fixture.target] };
  const keybindings = {
    lead: { openPicker: "ctrl+;", openWorkers: "ctrl+," },
    picker: { workers: "x", tasks: [] },
  };
  await writeJson(config, { runtime, keybindings });
  const ui = create(fixture.session, { env: { ...env, STUDIO_CONFIG: config } });
  const roster = () => ui.railText().split("Workers")[1] ?? "";
  try {
    await ui.wait(
      () => ["Needs input", "Implementing", "Reviewing"].every((label) => roster().includes(label)),
      "Current workers and reviewer did not appear below the graph",
    );
    const beadCells = () => {
      const list = ui.railText().split("\n");
      const row = list.findIndex((line) => line.startsWith("Beads  "));
      return row < 0 ? [] : [(list[row] ?? "").slice(5).trim(), (list[row + 1] ?? "").trim()];
    };
    await ui.wait(
      () => beadCells().length === 2 && !beadCells().join("").includes("?"),
      "The linked Beads status cells did not finish loading",
    );
    assert.deepEqual(
      beadCells().map((row) => row.length),
      [10, 2],
    );
    const statuses = beadCells().join("");
    assert.deepEqual(
      ["●", "◐", "○"].map((glyph) => statuses.split(glyph).length - 1),
      [3, 3, 6],
    );
    const graph = (ui.railText().split("Implementation")[1] ?? "").split("Workers")[0] ?? "";
    for (const title of ["Restore the selected graph node", "Keep the graph visible on resize"]) {
      assert(
        graph.split("\n").some((line) => line.includes("◐") && line.trimEnd().endsWith(title)),
        graph,
      );
    }
    assert(
      flat(roster()).includes(question) && roster().includes("2 active · 1 needs you"),
      roster(),
    );
    await ui.send(`${workerPrompt}\r`);
    await ui.wait(
      () => ui.text().includes("while you decide."),
      "The lead did not finish its reply",
    );
    for (const retired of ["\x1bw", "\x1bt", "\x1bs"]) {
      await ui.send(retired);
      assert(ui.railStart() !== undefined && !ui.text().includes("Enter inspect"), ui.text());
    }
    await ui.send("\x15");
    await ui.send(draft);
    await ui.contains(draft);

    const passiveRoster = () => {
      const rail = ui.railText();
      assert(!/› |Enter inspect|Space fold/u.test(rail), rail);
      return rail;
    };
    const workerDock = () => {
      const { rows, header, footer } = ui.workerFrame("Workers");
      assert(
        rows[header - 1]?.includes("Beads") === true &&
          rows[header]?.includes("1 needs you") === true,
        ui.text(),
      );
      assert(
        footer === header + 2 && rows[header + 1]?.includes(question.slice(0, 42)) === true,
        ui.text(),
      );
      return footer;
    };
    const openPicker = async () => {
      await ui.send("\x1b[59;5u");
      await ui.contains("Studio panes");
    };
    const checkWorkerPane = async () => {
      await ui.contains("Enter inspect");
      await ui.wait(
        () =>
          ui.screen.display
            .slice(1, -1)
            .some((_, row) =>
              ui.screen.rowText(row + 1, 0, Math.floor(ui.screen.columns / 2)).includes("› "),
            ),
        "The worker picker did not open in the command area",
      );
      assert(ui.findAttachedFrame("Workers") !== undefined, ui.text());
    };
    const openWorkers = async () => {
      await openPicker();
      await ui.send("x");
      await checkWorkerPane();
    };
    const checkQuestionPreview = () => {
      const frame = ui.findAttachedFrame("Workers");
      assert(frame !== undefined, ui.text());
      const [top, bottom, left, right] = frame;
      const lines = Array.from({ length: bottom - top - 1 }, (_, row) =>
        ui.screen.rowText(top + 1 + row, left + 1, right),
      );
      const preview = flat(lines.map((line) => line.slice(line.lastIndexOf("│") + 1)).join(" "));
      assert(preview.includes(question), preview);
    };
    const selectFirst = async () => {
      await ui.keys(["k", "k", "k"]);
      await ui.contains("worker-restore");
    };
    const dismissWorkers = async () => {
      await ui.send("\x1b");
      await ui.wait(
        () => !ui.text().includes("Enter inspect"),
        "Escape did not close the worker pane",
      );
      await ui.contains(draft);
    };

    const before = passiveRoster();
    ui.assertStyledText("Graph navigation", { fg: "mdHeading", bold: true });
    ui.assertStyledText("worker-restore", { fg: "mdCode" });
    ui.assertStyledText("Needs input", { fg: "status.warning", bg: "surface.raised" });
    ui.assertStyledText("Reviewing", { fg: "focus", bg: "surface.raised" });
    ui.assertStyledText("●", { fg: "status.success", bg: "surface.raised" });
    assert(!ui.text().includes("at processTicksAndRejections"), ui.text());
    await ui.capture("worker-sidebar");
    await ui.send("\x1b[D");
    await openPicker();
    const picker = ui.findAttachedFrame("Studio panes");
    assert(picker !== undefined, ui.text());
    const [pickerTop, pickerBottom, pickerLeft, pickerRight] = picker;
    const labels = Array.from({ length: pickerBottom - pickerTop - 1 }, (_, row) =>
      flat(
        ui.screen
          .rowText(pickerTop + 1 + row, pickerLeft + 1, pickerRight)
          .trim()
          .replace(/^[→› ]+/u, ""),
      ),
    );
    assert.deepEqual(labels, ["x Workers", "Tasks", "s Toggle status"]);
    assert(ui.screen.display[pickerBottom]?.includes("Esc close") === true, ui.text());
    for (const old of ["w", "t"]) {
      await ui.send(old);
      await ui.contains("Studio panes");
    }
    await ui.capture("studio-pane-picker");
    await ui.send("\x1b");
    await ui.wait(() => !ui.text().includes("Studio panes"), "Escape did not dismiss the picker");
    await ui.send("?");
    await ui.contains(`${draft.slice(0, -1)}?.`);
    await ui.send("\x7f");
    await ui.send("\x1b[44;5u");
    await checkWorkerPane();
    await ui.contains("worker-restore");
    checkQuestionPreview();
    await ui.capture("worker-browser");
    await ui.send("\x1bw");
    const workerFrame = ui.findAttachedFrame("Workers");
    assert(workerFrame !== undefined, ui.text());
    const [top, bottom, left, right] = workerFrame;
    const transcript = () => [
      ...ui.screen.display.slice(0, top),
      ...ui.screen.display.slice(bottom + 1),
    ];
    const transcriptBefore = transcript();
    await ui.send(
      `\x1b[<64;${String(Math.floor((left + right) / 2) + 1)};${String(Math.floor((top + bottom) / 2) + 1)}M`,
    );
    assert.deepEqual(transcript(), transcriptBefore);
    await ui.send("j");
    await ui.contains("worker-resize");
    await dismissWorkers();
    assert.equal(passiveRoster(), before);
    await ui.send("!");
    await ui.contains(`${draft.slice(0, -1)}!.`);
    await ui.send("\x7f");
    await ui.contains(draft);

    await openWorkers();
    await selectFirst();
    await ui.send("j");
    await ui.contains("worker-resize");
    await ui.send("\r");
    await ui.contains("Brief & acceptance");
    await ui.inspectorContains("Keep the graph visible on resize");
    ui.attachedInspector("Tasks ·");
    await ui.capture("worker-task");
    await ui.send("\x1b");
    await ui.wait(
      () => !ui.text().includes("Brief & acceptance"),
      "Escape did not leave the task inspector",
    );
    await ui.contains(draft);
    assert.equal(passiveRoster(), before);
    await ui.resize(60, 24);
    await ui.contains("1 needs you");
    await ui.contains(draft);
    assert(!ui.text().includes("Enter inspect"), ui.text());
    assert(
      ui.screen.display
        .find((line) => line.trim().startsWith("Beads  "))
        ?.trim()
        .endsWith(" +2") === true,
      ui.text(),
    );
    workerDock();
    await ui.capture("worker-dock");
    await openWorkers();
    await selectFirst();
    checkQuestionPreview();
    await ui.capture("worker-browser");
    await dismissWorkers();

    await ui.resize(128, 34);
    await ui.waitForRail();
    await openWorkers();
    await selectFirst();
    await ui.send("j");
    await ui.contains("worker-resize");
    const resize = served["worker-resize"];
    assert(resize !== undefined);
    resize.assignee = "pi:replacement";
    await ui.wait(
      () => ui.text().includes("Assignment changed"),
      "The worker pane retained a stale Beads assignment",
      12_000,
    );
    await ui.send("\r");
    await ui.send("\x1b[C");
    assert(
      ui.text().includes("Assignment changed") && !ui.text().includes("Brief & acceptance"),
      ui.text(),
    );
    await ui.send("j");
    await ui.wait(
      () => !ui.text().includes("Assignment changed") && ui.text().includes("Enter inspect"),
      "An explicit move did not select a current assignment",
    );
    await dismissWorkers();
    await ui.wait(
      () => !roster().includes("Implementing") && roster().includes("1 active"),
      "The status panel retained a stale worker count",
    );
    passiveRoster();
    await ui.send("\x1b[C");
    await ui.send(" Still here.");
    await ui.contains(`${draft} Still here.`);
    await ui.send("\x1b[D");

    await openWorkers();
    await selectFirst();
    await ui.send("\r");
    await ui.contains("Operator decision evidence");
    await ui.resize(100, 32);
    await ui.selectInspectorAction("↗ Answer operator decision");
    ui.assertStyledText("› ↗ Answer operator decision", { bg: "selection.bg" });
    ui.assertStyledText("Operator decision evidence", { bg: "surface.raised" });
    await ui.capture("operator-question");
    for (const [columns, rows] of [
      [128, 34],
      [60, 32],
    ] as const) {
      await ui.resize(columns, rows);
      await ui.contains("› ↗ Answer operator decision");
      await ui.capture("operator-question");
    }
    await ui.send("\r");
    await ui.contains("Esc cancel");
    const preserved = `${draft} Still here.`;
    const first = "Use the parent when it is still visible.";
    const second = "Otherwise select the first remaining bead.";
    await ui.keys([first, "\x1b[13;5u", second]);
    let replyRow = -1;
    let drawerBottom = -1;
    for (const [columns, rows] of [
      [60, 32],
      [100, 32],
      [128, 34],
    ] as const) {
      if (ui.screen.columns !== columns) {
        await ui.resize(columns, rows);
      }

      await ui.contains(second);
      ui.answerDrawer(question, preserved);
      const { header, footer } = ui.workerFrame("Worker question");
      drawerBottom = footer;
      if (ui.railStart() === undefined) {
        assert.equal(workerDock() + 1, header, ui.text());
      }

      ui.assertStyledText("Restore the selected graph node", {
        bg: "surface.raised",
        lines: [header],
      });
      const scoped = Array.from({ length: footer - header }, (_, offset) => header + offset);
      ui.assertStyledText("›", { fg: "accent", bg: "surface.raised", lines: scoped });
      for (const text of [first, second]) {
        ui.assertStyledText(text, { bg: "surface.raised", lines: scoped });
      }
      replyRow = ui.screen.display.findIndex(
        (line, row) => row >= header && row < footer && line.includes(second),
      );
      assert(replyRow >= 0, ui.text());
      const cursor = ui.screen.findText(replyRow, second)[0]?.[1];
      assert(cursor !== undefined, ui.text());
      assert(ui.screen.cell(replyRow, cursor).reverse, ui.text());
      for (let y = footer + 1; y < ui.screen.rows - 1; y++) {
        for (let x = 0; x < (ui.railStart() ?? ui.screen.columns); x++) {
          assert(!ui.screen.cell(y, x).reverse, ui.text());
        }
      }
      await ui.capture("worker-answer-drawer");
    }
    const leadRow = ui.screen.display.findIndex(
      (line, row) => row >= drawerBottom && line.includes(draft),
    );
    assert(leadRow >= 0 && replyRow >= 0, ui.text());
    const click = (x: number, y: number) =>
      ui.send(
        `\x1b[<0;${String(x + 1)};${String(y + 1)}M\x1b[<0;${String(x + 1)};${String(y + 1)}m`,
      );
    const leadEnd = ui.screen.findText(leadRow, preserved)[0]?.[1];
    const selection = ui.screen.findText(replyRow, "select")[0]?.[0];
    assert(leadEnd !== undefined && selection !== undefined, ui.text());
    await click(leadEnd - 1, leadRow);
    await click(selection, replyRow);
    await ui.send("X");
    await ui.contains(second.replace("select", "Xselect"));
    await ui.send("\x1b");
    await ui.contains("Answer cancelled");
    await ui.contains("Operator decision evidence");
    await ui.send("\x1b");
    await ui.wait(
      () => !ui.text().includes("Operator decision evidence"),
      "Escape did not return to the lead",
    );
    await ui.contains(preserved);
    await ui.send("!");
    await ui.contains(`${preserved.slice(0, -1)}!.`);
    await ui.send("\x1b[C");
    await ui.contains("1 needs you");

    await ui.resize(128, 34);
    await ui.waitForRail();
    await ui.send("\x15");
    await ui.send("/morris-status min\r");
    await ui.wait(
      () => ui.railStart() === undefined,
      "The status command did not hide the status column",
    );
    await ui.send("/workers\r");
    await ui.contains("Enter inspect");
    assert(ui.findAttachedFrame("Workers") !== undefined, ui.text());
    await ui.send("\x1b");
    await ui.wait(
      () => !ui.text().includes("Enter inspect"),
      "Escape did not close the command-opened pane",
    );
    await ui.send("Back in the lead.");
    await ui.contains("Back in the lead.");
    assert.equal(ui.railStart(), undefined);
    await writeJson(config, {
      runtime,
      keybindings: {
        lead: { openPicker: "ctrl+.", openWorkers: [] },
        picker: { ...keybindings.picker, workers: "v" },
      },
    });
    const offset = ui.raw.length;
    await ui.send("\x15/reload\r");
    await ui.wait(
      () => ui.raw.subarray(offset).includes("Reloaded keybindings"),
      "Pi did not finish reloading",
      15_000,
    );
    for (const previous of ["\x1b[59;5u", "\x1b[44;5u"]) {
      await ui.send(previous);
      assert(!/Studio panes|Enter inspect/u.test(ui.text()), ui.text());
    }
    await ui.send("\x1b[46;5u");
    await ui.contains("Studio panes");
    await ui.contains("v Workers");
    await ui.send("x");
    await ui.contains("Studio panes");
    await ui.send("v");
    await checkWorkerPane();
  } finally {
    await ui.close();
  }
}
