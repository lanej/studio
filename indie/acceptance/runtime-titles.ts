import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join, parse } from "node:path";
import { z } from "zod";
import { run } from "../process.ts";
import { ZellijPty } from "./zellij-pty.ts";

const [session, attempt, paneId, row, title, capture, stage, config] = z
  .tuple([
    z.string().min(1),
    z.string().min(1),
    z.coerce.number().int().nonnegative(),
    z.coerce.number().int().nonnegative(),
    z.string().min(1),
    z.string(),
    z.enum(["worker", "review"]),
    z.enum(["standard", "dotfiles"]),
  ])
  .parse(process.argv.slice(2));
const binary = Bun.which("zellij");
assert.ok(binary !== null, "Install the Studio-compatible Zellij binary");
const terminal = new ZellijPty(binary, process.env, session, 160, { attachOnly: true });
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
const panes = async () =>
  panesSchema.parse(
    JSON.parse(
      await run(binary, ["--session", session, "action", "list-panes", "--json"], {
        timeout: 5000,
      }),
    ),
  );

const escapeCode = "\x1b";
const bell = "\x07";
const titles = new RegExp(
  `${escapeCode}\\]0;([^${bell}${escapeCode}]*)(?:${bell}|${escapeCode}\\\\)`,
  "gu",
);
const windowTitle = () => [...terminal.output.toString().matchAll(titles)].at(-1)?.[1] ?? "";
const dashboardTitle = `${session} | Runtime Status`;
const currentOutput = (marker: string, offset = 0) =>
  terminal.output.subarray(offset).includes(marker);
const send = (value: string) => terminal.send(value);

async function save(suffix?: string): Promise<void> {
  if (capture.length === 0) {
    return;
  }

  const { dir, name } = parse(capture);
  const path = suffix === undefined ? capture : join(dir, `${name}.${suffix}.ansi`);
  await writeFile(path, terminal.output);
}

let failure: unknown;
try {
  await terminal.until("native client attached", () => currentOutput("Studio Runtime"));
  const dashboard = (await panes()).find(
    ({ title, is_plugin }) => title === "Runtime Status" && !is_plugin,
  );
  assert.ok(dashboard);
  if (config === "dotfiles") {
    let lastOffset = 0;
    for (let count = 0; count < 12; count += 1) {
      const current = windowTitle();
      if (current === dashboardTitle) {
        break;
      }

      const offset = terminal.output.length;
      if (
        currentOutput("(y/n)", lastOffset) &&
        ["copy-hop", "command-prompt", "pane-navigation"].some((name) => current.includes(name))
      ) {
        await send("n");
      } else {
        await send("\x06\t");
      }

      await terminal.pty.pump(250);
      lastOffset = offset;
    }
  } else if (windowTitle() !== dashboardTitle) {
    const coordinate = `${String(dashboard.pane_x + 2)};${String(dashboard.pane_y + 1)}`;
    await send(`${escapeCode}[<0;${coordinate}M${escapeCode}[<0;${coordinate}m`);
  }

  await terminal.until(
    "runtime dashboard focused before jump",
    () => windowTitle() === dashboardTitle,
  );
  await send("r");
  const phase = title.startsWith("Review ") ? "Reviewing" : "Running";
  await terminal.until(
    "exact attempt link and phase rendered",
    () => currentOutput(`studio-pane://attempt/${attempt}/`) && currentOutput(phase),
  );
  await send(`${escapeCode}[H${"j".repeat(row)}`);
  await send("v");
  await terminal.until(
    "live transcript opens",
    () => currentOutput("Esc back") && currentOutput("Live"),
  );
  if (stage === "review") {
    await terminal.until(
      "dashboard shows the Sage Midnight Pi tool card",
      () => currentOutput("more lines") && currentOutput(`${escapeCode}[48;2;18;29;24m`),
    );
    await terminal.until("worker guidance accepted before review", () =>
      currentOutput("Accepted by Pi"),
    );
  }

  await save("view");
  let offset = terminal.output.length;
  await send(escapeCode);
  await terminal.until("dashboard restored", () => currentOutput("o pane", offset));
  await send("o");
  await terminal.until(
    `dashboard jumped to ${title}`,
    () => windowTitle() === `${session} | ${title}`,
  );
  assert.ok(
    (await panes()).some(
      ({ id, is_focused, is_plugin }) => id === paneId && is_focused && !is_plugin,
    ),
  );
  await terminal.until("pane shows the same Pi transcript controls", () =>
    currentOutput("Esc close view"),
  );
  if (stage === "worker") {
    await terminal.until("worker initialized as unattended", () => currentOutput("○ Unattended"));
    const beforeAttendance = terminal.output.length;
    await send("a");
    await terminal.until("attendance switched", () =>
      currentOutput("● Attended", beforeAttendance),
    );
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
      async () =>
        !(await panes()).some(
          ({ id, is_plugin, exited }) => id === paneId && !is_plugin && !exited,
        ),
    );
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
  if (failure === undefined) {
    failure = error;
  } else {
    console.error("Could not settle the attached fixture client", error);
  }
}
if (failure !== undefined) {
  throw failure instanceof Error
    ? failure
    : new Error("Native runtime title acceptance failed", { cause: failure });
}
