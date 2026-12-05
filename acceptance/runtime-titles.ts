import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join, parse } from "node:path";
import { z } from "zod";
import { run } from "../process.ts";
import sage from "../resources/sage-midnight.json" with { type: "json" };
import { TerminalScreen } from "./terminal-screen.ts";
import { ZellijPty } from "./zellij-pty.ts";

const [session, attempt, paneId, row, title, capture, stage, config, detail] = z
  .tuple([
    z.string().min(1),
    z.string().min(1),
    z.coerce.number().int().nonnegative(),
    z.coerce.number().int().nonnegative(),
    z.string().min(1),
    z.string(),
    z.enum(["goal", "worker", "review", "retained"]),
    z.enum(["standard", "dotfiles"]),
    z.string().optional(),
  ])
  .parse(process.argv.slice(2));
const goal =
  stage === "goal"
    ? z
        .object({ leadSession: z.string().min(1), goalTitle: z.string().min(1), leadReady: z.string().min(1) })
        .parse(JSON.parse(z.string().parse(detail)))
    : undefined;
const binary = Bun.which("zellij");
assert.ok(binary !== null, "Install the Studio-compatible Zellij binary");
const columns = 160;
const terminal = new ZellijPty(binary, process.env, goal?.leadSession ?? session, columns, { attachOnly: true });
const screen = new TerminalScreen(columns, 32);
let screenOffset = 0;
const display = async () => {
  const output = terminal.output;
  await screen.feed(output.subarray(screenOffset));
  screenOffset = output.length;
  return screen.display;
};
const shows = async (text: string) => (await display()).some((line) => line.includes(text));
const panesSchema = z.array(
  z.object({
    id: z.number(),
    title: z.string(),
    is_plugin: z.boolean(),
    is_focused: z.boolean(),
    pane_x: z.number(),
    pane_y: z.number(),
    exited: z.boolean(),
  }),
);
const panes = async (name = session) =>
  panesSchema.parse(
    JSON.parse(await run(binary, ["--session", name, "action", "list-panes", "--json"], { timeout: 5000 })),
  );
const paneFocused = async (id: number, name = session) =>
  (await panes(name)).some((pane) => pane.id === id && pane.is_focused && !pane.is_plugin && !pane.exited);

const escapeCode = "\x1b";
const bell = "\x07";
const titles = new RegExp(`${escapeCode}\\]0;([^${bell}${escapeCode}]*)(?:${bell}|${escapeCode}\\\\)`, "gu");
const windowTitle = () => [...terminal.output.toString().matchAll(titles)].at(-1)?.[1] ?? "";
const dashboardTitle = `${session} | Runtime Status`;
const currentOutput = (marker: string, offset = 0) => terminal.output.subarray(offset).includes(marker);
const send = (value: string) => terminal.send(value);
async function save(suffix?: string): Promise<void> {
  if (capture.length === 0) return;
  const { dir, name } = parse(capture);
  const path = suffix === undefined ? capture : join(dir, `${name}.${suffix}.ansi`);
  await writeFile(path, terminal.output);
}

async function checkGoal(input: NonNullable<typeof goal>): Promise<void> {
  await terminal.until("real lead restored its fixture conversation", () => shows(input.leadReady));
  const lead = (await panes(input.leadSession)).find((pane) => pane.is_focused && !pane.is_plugin && !pane.exited);
  assert.ok(lead, "The isolated lead must have client focus before the jump");
  const command = async (name: string) => {
    await send(`${escapeCode}[200~${name}${escapeCode}[201~`);
    await terminal.until(`lead entered ${name}`, () => shows(name));
    await send("\r");
  };
  await command("/discoveries");
  await terminal.until("fixture discovery available in the lead", async () => {
    const lines = (await display()).join("\n");
    return lines.includes("Select a saved discovery") && lines.includes(input.goalTitle);
  });
  await send("\r");
  await terminal.until("discovery selection closed", async () => !(await shows("Select a saved discovery")));
  const openGoal = async () => {
    await command("/goal");
    await terminal.until("selected goal and its live action rendered", async () => {
      const lines = (await display()).join("\n");
      return ["Supervision goal", input.goalTitle, "o worker pane"].every((label) => lines.includes(label));
    });
  };
  await openGoal();
  await send(escapeCode);
  await terminal.until("goal dismissed back to the lead", async () => !(await shows("Supervision goal")));
  assert(await paneFocused(lead.id, input.leadSession), "Dismissing /goal must not switch panes");
  await openGoal();
  await save();
  if (capture.length > 0) {
    const { dir, name } = parse(capture);
    const png = await screen.png({ foreground: sage.colors.text, background: sage.export.pageBg });
    await writeFile(join(dir, `${name}.png`), png);
  }
  await send("o");
  await terminal.until(
    `/goal switched to ${title}`,
    async () => windowTitle() === `${session} | ${title}` && (await paneFocused(paneId)),
  );
  await terminal.until("worker view focused", () => currentOutput("Esc close view"));
  await save("focus");
  console.log(`/goal focused ${session} pane ${String(paneId)} (${title}) for attempt ${attempt}.`);
}

async function checkRetained(dashboard: number, bead: string): Promise<void> {
  await terminal.until(
    "settled worker pane is gone",
    async () => !(await panes()).some((pane) => pane.id === paneId && !pane.is_plugin && !pane.exited),
  );
  await send("r");
  await terminal.until("dashboard has completed attempts", () => shows("▸ Completed"));
  await send(`${escapeCode}[H`);
  for (let step = 0; step < 16 && !(await shows("› ▸ Completed")); step++) await send("j");
  assert(await shows("› ▸ Completed"), "Could not select the completed attempts group");
  await send("\r");
  await terminal.until("completed group expanded", () => shows("› ▾ Completed"));
  await send("j".repeat(row + 1));
  await send("\r");
  await terminal.until("completed bead selected by exact ID", () => shows(bead));
  await send(escapeCode);
  await terminal.until("retained transcript action available without a jump", async () => {
    const lines = (await display()).join("\n");
    return lines.includes("v worker view") && !lines.includes("o worker pane");
  });
  await send("v");
  await terminal.until("retained transcript opens with verification and review", async () => {
    const lines = (await display()).join("\n");
    return ["Retained transcript", "Verification · Passed", "Independent review", "Esc back"].every((label) =>
      lines.includes(label),
    );
  });
  assert(await paneFocused(dashboard), "The retained transcript must stay in the dashboard pane");
  await save();
  console.log(`Dashboard opened retained output for ${bead} after pane ${String(paneId)} closed.`);
}

async function focusDashboard(): Promise<number> {
  await terminal.until("native client attached", () => currentOutput("Studio Runtime"));
  const dashboard = (await panes()).find(({ title, is_plugin }) => title === "Runtime Status" && !is_plugin);
  assert.ok(dashboard);
  if (config === "dotfiles") {
    let lastOffset = 0;
    for (let count = 0; count < 12; count += 1) {
      const current = windowTitle();
      if (current === dashboardTitle) break;
      const offset = terminal.output.length;
      if (
        currentOutput("(y/n)", lastOffset) &&
        ["copy-hop", "command-prompt", "pane-navigation"].some((name) => current.includes(name))
      )
        await send("n");
      else await send("\x06\t");
      await terminal.pty.pump(250);
      lastOffset = offset;
    }
  } else if (windowTitle() !== dashboardTitle) {
    const coordinate = `${String(dashboard.pane_x + 2)};${String(dashboard.pane_y + 1)}`;
    await send(`${escapeCode}[<0;${coordinate}M${escapeCode}[<0;${coordinate}m`);
  }
  await terminal.until("runtime dashboard focused", () => windowTitle() === dashboardTitle);
  return dashboard.id;
}

async function checkDashboardJump(): Promise<void> {
  await send("r");
  const phase = title.startsWith("Review ") ? "Reviewing" : "Running";
  await terminal.until(
    "exact attempt link and phase rendered",
    () => currentOutput(`studio-pane://attempt/${attempt}/`) && currentOutput(phase),
  );
  await send(`${escapeCode}[H${"j".repeat(row)}`);
  await send("v");
  await terminal.until("live transcript opens", () => currentOutput("Esc back") && currentOutput("Live"));
  if (stage === "review") {
    await terminal.until(
      "dashboard shows the Sage Midnight Pi tool card",
      () => currentOutput("more lines") && currentOutput(`${escapeCode}[48;2;18;29;24m`),
    );
    await terminal.until("worker guidance accepted before review", () => currentOutput("Accepted by Pi"));
  }
  await save("view");
  let offset = terminal.output.length;
  await send(escapeCode);
  await terminal.until("dashboard restored", () => shows("o worker pane"));
  await send("o");
  await terminal.until(
    `dashboard jumped to ${title}`,
    async () => windowTitle() === `${session} | ${title}` && (await paneFocused(paneId)),
  );
  await terminal.until("pane shows the same Pi transcript controls", () => currentOutput("Esc close view"));
  if (stage === "worker") {
    await terminal.until("worker initialized as unattended", () => currentOutput("Unattended"));
    await send("a");
    await terminal.until("attendance switched", () => currentOutput("Attended"));
    await send("s");
    await terminal.until("Pi guidance editor opened", () => currentOutput("Enter send"));
    const guidance = "fixture guidance: keep existing checks";
    await send(guidance);
    await terminal.until("guidance typed in the pane", () => currentOutput(guidance));
    await save("editor");
    offset = terminal.output.length;
    await send("\r");
    await terminal.until(
      "guidance acknowledged as queued",
      () => currentOutput("Guidance", offset) && currentOutput("Queued", offset),
    );
  } else {
    await terminal.until("worker pane shows the Pi write card", () => currentOutput("more lines"));
    offset = terminal.output.length;
    await send("\x0f");
    await terminal.until("Pi's expansion key reveals the rest of the write", () =>
      currentOutput("Unfolded write content", offset),
    );
    offset = terminal.output.length;
    await send("a");
    await terminal.until("attendance switched back", () => currentOutput("Unattended", offset));
    offset = terminal.output.length;
    await send(`${escapeCode}[5~`);
    await terminal.until("Page Up reveals the beginning of the write card", () =>
      currentOutput("unrelated verified progress", offset),
    );
  }
  await save();
  if (stage === "review") {
    await send(escapeCode);
    await terminal.until(
      "review pane closed without aborting the in-flight review",
      async () => !(await panes()).some(({ id, is_plugin, exited }) => id === paneId && !is_plugin && !exited),
    );
  }
}

let failure: unknown;
try {
  if (goal !== undefined) await checkGoal(goal);
  else {
    const dashboard = await focusDashboard();
    if (stage === "retained") await checkRetained(dashboard, z.string().min(1).parse(detail));
    else await checkDashboardJump();
  }
} catch (error) {
  failure = error;
  await save("partial").catch((captureError: unknown) => {
    console.error("Could not retain runtime title failure capture", captureError);
  });
}
try {
  await terminal.terminate();
} catch (error) {
  if (failure === undefined) failure = error;
  else console.error("Could not settle the attached fixture client", error);
}
if (failure !== undefined)
  throw failure instanceof Error ? failure : new Error("Native runtime title acceptance failed", { cause: failure });
