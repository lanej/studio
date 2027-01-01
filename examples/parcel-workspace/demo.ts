import assert from "node:assert/strict";
import { join } from "node:path";
import { rm, writeFile, mkdir } from "node:fs/promises";
import {
  PiTerminal,
  fixtureHome,
  temporary,
  complete,
  tool,
  completionSchema,
  messageText,
  kittyPngs,
} from "../../indie/acceptance/pi-terminal-fixture.ts";
import { dashboard } from "./dashboard.ts";
import {
  change,
  initial,
  describe,
} from "../../indie/visual-workspace/workspace.ts";
const original = initial("total");
const moved = change(
  original,
  { op: "new_tab", metric: "per_prospect" },
  original.revision,
);
assert.throws(
  () => change(moved, { op: "split" }, original.revision),
  /Workspace changed/,
);
assert.equal(describe(moved).selectedBuffer, "per_prospect");
const split = change(original, { op: "split", metric: "per_prospect" }, 0);
const swapped = change(split, { op: "move", direction: "top" }, split.revision);
const upper = change(swapped, { op: "above" }, swapped.revision);
assert.equal(describe(upper).selectedBuffer, "per_prospect");
assert.equal(
  describe(change(upper, { op: "below" }, upper.revision)).selectedBuffer,
  "total",
);
const home = await temporary("parcel-demo-");
const output = process.argv[2] ?? join(home, "demo");
const prompts = [
  "How do the parcel cohorts compare on routing contribution?",
  "What does that look like per prospect?",
];
const replies = [
  "The 100 higher-volume prospects contribute $2,472. The 900 lower-volume prospects lose $8,864 before launch costs.",
  "Higher volume earns $24.72 per prospect. Lower volume loses $9.85. Same modeled cohorts, now on a common basis.",
];
const metrics = ["total", "per_prospect"] as const;
let turn = 0;
let waiting = false;
const release = Promise.withResolvers<void>();
const title = "Illustrative volume";
const chart = {
  op: "put",
  title,
  summary: "Modeled monthly labels",
  svg: '<svg width="300" height="100"><rect width="180" height="60" class="fill1"/></svg>',
};
const updates = [
  {
    name: "workspace",
    args: {
      ...chart,
      svg: '<svg><image href="file:///private/example"/></svg>',
    },
    result: /simple inline SVG/,
    reply: "Invalid replacement rejected.",
  },
  {
    name: "parcel_dashboard",
    args: { metric: "total" },
    result: /Workspace changed.*selected per_prospect/,
    reply: "Selection change respected.",
  },
  {
    name: "workspace",
    args: { ...chart, id: "labels" },
    result: /"selectedBuffer":"labels"/,
    reply: "Opened label volume.",
  },
  {
    name: "workspace",
    args: { op: "dismiss" },
    result: /"hidden":true/,
    reply: "Dismissed label volume.",
  },
  {
    name: "workspace",
    args: {
      ...chart,
      title: "Adjusted volume",
      svg: chart.svg.replace("180", "220"),
    },
    result:
      /"hidden":true.*"selectedBuffer":"labels".*"title":"Adjusted volume"/,
    reply: "Updated while hidden.",
  },
  {
    name: "workspace",
    args: { op: "inspect" },
    result: /"buffers":\[\]/,
    reply: "New session is empty.",
  },
];
let step = 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const req = completionSchema.parse(await request.json());
    const last = req.messages.at(-1)!;
    if (turn === 4) {
      if (
        last.role === "user" &&
        messageText(last) === "Begin Morris discovery."
      ) {
        return complete(
          { role: "assistant", content: "Review the planning assumptions." },
          req.model,
        );
      }
      const action = updates[step];
      assert(action);
      if (last.role === "user") {
        if (action.name === "parcel_dashboard") {
          waiting = true;
          await release.promise;
        }
        if (
          "id" in action.args ||
          ("op" in action.args && action.args.op === "inspect")
        ) {
          assert(
            !req.messages.some((m) =>
              messageText(m).includes("Visual workspace at submission"),
            ),
          );
        }
        return complete(
          tool(action.name, action.args, "update" + step),
          req.model,
          "tool_calls",
        );
      }
      assert.match(messageText(last), action.result);
      step++;
      return complete({ role: "assistant", content: action.reply }, req.model);
    }
    if (turn === 3) {
      if (last.role === "user") {
        return complete(
          tool(
            "workspace",
            { op: "arrange", chat: "bottom", chartPercent: 75 },
            "arrange",
          ),
          req.model,
          "tool_calls",
        );
      }
      assert.match(
        messageText(last),
        /"axis":"rows","firstPercent":75,"first":\{"axis":"columns".*"second":"conversation"/,
      );
      turn++;
      return complete(
        { role: "assistant", content: "Charts above the conversation." },
        req.model,
      );
    }
    if (turn === 2) {
      if (last.role === "user") {
        const snapshot = req.messages
          .map(messageText)
          .find((text) => text.includes("Visual workspace at submission"));
        assert.match(
          snapshot ?? "",
          /"activeTab":2,"selectedBuffer":"per_prospect"/,
        );
        return complete(
          tool("workspace", { op: "split" }, "split"),
          req.model,
          "tool_calls",
        );
      }
      assert.match(
        messageText(last),
        /"metric":"per_prospect".*"metric":"total".*"selected":2/,
      );
      turn++;
      return complete(
        { role: "assistant", content: "Totals are below your selection." },
        req.model,
      );
    }
    if (last.role === "user") {
      assert.equal(messageText(last), prompts[turn]);
      assert(req.tools?.some((t) => t.function.name === "parcel_dashboard"));
      return complete(
        tool("parcel_dashboard", { metric: metrics[turn] }, "metric" + turn),
        req.model,
        "tool_calls",
      );
    }
    assert.match(messageText(last), turn === 0 ? /2,472/ : /24\.72/);
    return complete(
      { role: "assistant", content: replies[turn++]! },
      req.model,
    );
  },
});
try {
  const { project, env } = await fixtureHome(home, { port: server.port! });
  delete env["ZELLIJ"];
  delete env["TMUX"];
  delete env["PI_IMAGE_PROTOCOL"];
  env["TERM_PROGRAM"] = "kitty";
  const terminal = new PiTerminal({
    project,
    env,
    output,
    columns: 136,
    rows: 36,
    args: [
      "--indie-pane-navigation",
      "--extension",
      join(import.meta.dir, "extension.ts"),
      "--extension",
      join(import.meta.dir, "fixture.ts"),
    ],
  });
  try {
    await terminal.contains("~/project");
    for (const [index, metric] of metrics.entries()) {
      const view = await dashboard(metric);
      await mkdir(output, { recursive: true });
      await writeFile(join(output, metric + ".png"), view.png);
      const offset = terminal.raw.length;
      await terminal.send(prompts[index] + "\r");
      if (index === 1) await terminal.send("Keep this draft");
      await terminal.contains(
        index === 0 ? "before launch costs." : "common basis.",
      );
      await terminal.pump(300);
      await terminal.contains("Parcel study / " + view.title);
      if (index === 1) {
        await terminal.contains("Keep this draft");
        await terminal.contains("before launch costs.");
        await terminal.send("\x15");
      }
      await terminal.capture(metric);
      assert(
        [...kittyPngs(terminal.raw.subarray(offset))].some((bytes) =>
          bytes.equals(view.png),
        ),
        "Missing dashboard graphic",
      );
    }
    await terminal.send("/parcel\r");
    await terminal.pump(300);
    assert(!terminal.text().includes("Parcel study"));
    await terminal.send("/parcel\r");
    await terminal.contains("Parcel study / Per prospect");
    await terminal.send("/workspace navigate\r");
    await terminal.contains("NAV");
    await terminal.keys(",bb1tc,bi");
    await terminal.contains("1 Totals [2 Per prospect]");
    await terminal.send("i");
    const splitStart = terminal.raw.length;
    await terminal.send("Put the other measure below it.\r");
    await terminal.contains("Totals are below your selection.");
    await terminal.contains("› Parcel study / Total contribution");
    const graphics = [...kittyPngs(terminal.raw.subarray(splitStart))];
    for (const metric of metrics) {
      const view = await dashboard(metric);
      assert(
        graphics.some((bytes) => bytes.equals(view.short)),
        "Missing split graphic for " + metric,
      );
    }
    await terminal.send(
      "Put chat below both charts. Give charts 75 percent.\r",
    );
    await terminal.send("Unsent draft");
    await terminal.contains("Charts above the conversation.");
    await terminal.contains("Unsent draft");
    const titles = terminal.screen.rowText(1);
    assert(
      titles.indexOf("Per prospect") >= 0 &&
        titles.indexOf("Per prospect") < 68,
    );
    assert(titles.indexOf("Total contribution") >= 68);
    assert(
      terminal.screen.display.findIndex((line) =>
        line.includes("Unsent draft"),
      ) >= 27,
    );
    await terminal.capture("compare");
    await terminal.send("\x15");
    await terminal.send("/workspace s\r");
    await terminal.contains("Already split");
    await terminal.send("Unsent draft");
    await terminal.send("\x0b");
    await terminal.contains("NAV");
    await terminal.send("\x08");
    await terminal.contains("› Parcel study / Per prospect");
    await terminal.keys(["\x17", "x"]);
    await terminal.pump(150);
    assert.equal(terminal.screen.rowText(1).indexOf("› Parcel study"), 68);
    await terminal.keys(["\x06", "H"]);
    await terminal.keys(["\x06", "L"]);
    await terminal.pump(150);
    assert(terminal.screen.rowText(1).indexOf("› Parcel study") === 68);
    assert(terminal.screen.rowText(1).indexOf("Total contribution") < 68);
    await terminal.keys(["\x06", "H"]);
    await terminal.send("\x0a");
    await terminal.send(" retained");
    await terminal.contains("Unsent draft retained");
    await terminal.keys(["\x06", "K"]);
    await terminal.pump(200);
    await terminal.contains("Unsent draft retained");
    assert(
      terminal.screen.display.findIndex((line) =>
        line.includes("Unsent draft retained"),
      ) < 27,
    );
    assert(
      terminal.screen.display.some(
        (row) => row.startsWith("─") && !row.endsWith("─"),
      ),
    );
    await terminal.keys(["\x06", "J"]);
    await terminal.pump(200);
    assert(
      terminal.screen.display.findIndex((line) =>
        line.includes("Unsent draft retained"),
      ) >= 27,
    );
    await terminal.send("\x15");
    await terminal.keys(["\x06", "k"]);
    await terminal.contains("NAV");
    await terminal.keys("z");
    await terminal.contains("Per prospect (zoom)");
    await terminal.keys("t1");
    await terminal.contains("[1 Totals] 2 Both");
    await terminal.keys("tnzlqi");
    await terminal.contains("1 Totals [2 Per prospect]");
    await terminal.resize(85, 30);
    await terminal.contains(
      "Parcel study / Per prospect Lower volume −$9.85 / Higher volume +$24.72",
    );
    await terminal.send("Try a malformed update.\r");
    await terminal.contains("Invalid replacement rejected.");
    await terminal.send("/workspace hide\r");
    await terminal.wait(
      () => !terminal.text().includes("› Parcel study"),
      "Panel did not hide",
    );
    const redraw = terminal.raw.length;
    await terminal.resize(136, 36);
    await terminal.send("/workspace show\r");
    await terminal.contains("› Parcel study / Per prospect");
    const previous = await dashboard("per_prospect");
    await terminal.capture("last-good");
    await terminal.wait(
      () =>
        [...kittyPngs(terminal.raw.subarray(redraw))].some((png) =>
          png.equals(previous.png),
        ),
      "Missing last good PNG",
    );

    await terminal.send("/workspace t1\r");
    await terminal.contains("[1 Totals]");
    await terminal.send("Update this measure.\r");
    await terminal.wait(() => waiting, "Waiting for stale edit");
    await terminal.send("\x0c");
    await terminal.contains("NAV");
    await terminal.keys("t2i");
    await terminal.contains("1 Totals [2 Per prospect]");
    release.resolve();
    await terminal.contains("Selection change respected.");
    await terminal.contains("› Parcel study / Per prospect");

    await terminal.send("/fixture-branch fresh\r");
    await terminal.contains("Visited fresh");
    assert(!terminal.text().includes("› Parcel study"));
    await terminal.send("Open a volume chart.\r");
    await terminal.contains("Opened label volume.");
    await terminal.contains("› " + title);
    await terminal.send("Dismiss that chart.\r");
    await terminal.contains("Dismissed label volume.");
    assert(!terminal.text().includes("› " + title));
    await terminal.send("Update the selected chart.\r");
    await terminal.contains("Updated while hidden.");
    assert(!terminal.text().includes("› Adjusted volume"));
    await terminal.send("/workspace show\r");
    await terminal.contains("› Adjusted volume");
    await terminal.capture("updated-buffer");
    await terminal.send("/fixture-branch return\r");
    await terminal.contains("Visited return");
    await terminal.contains("1 Totals [2 Per prospect]");
    assert(!terminal.text().includes("› Adjusted volume"));

    await terminal.send("/morris --markdown Parcel planning\r");
    await terminal.waitForRail();
    await terminal.contains("Review the planning assumptions.");
    await terminal.contains("Lower volume −$9.85 / Higher volume +$24.72");
    assert(terminal.railText().includes("Problem First"));
    await terminal.capture("morris-compact");
    const wide = terminal.raw.length;
    await terminal.resize(196, 36);
    await terminal.waitForRail();
    await terminal.contains("› Parcel study / Per prospect");
    await terminal.wait(
      () =>
        [...kittyPngs(terminal.raw.subarray(wide))].some((png) =>
          png.equals(previous.png),
        ),
      "Missing chart beside Morris",
    );
    await terminal.capture("morris-wide");
    await terminal.send("/morris-status inspect\r");
    await terminal.contains("Alt+M hide to conversation");
    assert(!terminal.text().includes("› Parcel study"));
    await terminal.send("\x1bm");
    await terminal.contains("› Parcel study / Per prospect");
    await terminal.send("Review draft");
    await terminal.send("\x1bm");
    await terminal.contains("Alt+M hide to conversation");
    await terminal.send("\x1b");
    await terminal.contains("› Parcel study / Per prospect");
    await terminal.waitForRail();
    await terminal.contains("Review draft");
    await terminal.send("\x15");
    await terminal.send("/workspace hide\r");
    await terminal.wait(
      () => !terminal.text().includes("› Parcel study"),
      "Panel did not hide",
    );
    await terminal.waitForRail();
    await terminal.send("/workspace show\r");
    await terminal.contains("› Parcel study / Per prospect");
    await terminal.send("/new\r");
    await terminal.contains("New session started");
    assert(!terminal.text().includes("Parcel study"));
    await terminal.send("Inspect the workspace.\r");
    await terminal.contains("New session is empty.");
    assert.equal(step, updates.length);
    console.log(
      "Verified native graphics, draft, navigation, stale and failed updates, branch restoration, hidden updates, Morris, compact layout and conversation isolation.",
    );
  } finally {
    release.resolve();
    await terminal.close();
  }
} finally {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
