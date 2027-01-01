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
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const req = completionSchema.parse(await request.json());
    const last = req.messages.at(-1)!;
    if (last.role === "user") {
      assert.equal(messageText(last), prompts[turn]);
      assert(req.tools?.some((t) => t.function.name === "parcel_dashboard"));
      return complete(tool("parcel_dashboard", { metric: metrics[turn] }, "metric" + turn), req.model, "tool_calls");
    }
    assert.match(messageText(last), turn === 0 ? /2,472/ : /24\.72/);
    return complete({ role: "assistant", content: replies[turn++]! }, req.model);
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
    args: ["--extension", join(import.meta.dir, "extension.ts")],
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
      await terminal.contains(index === 0 ? "before launch costs." : "common basis.");
      await terminal.pump(300);
      await terminal.contains("Parcel study / " + view.title);
      if (index === 1) {
        await terminal.contains("Keep this draft");
        await terminal.contains("before launch costs.");
        await terminal.send("\x15");
      }
      await terminal.capture(metric);
      assert(
        [...kittyPngs(terminal.raw.subarray(offset))].some((bytes) => bytes.equals(view.png)),
        "Missing dashboard graphic",
      );
    }
    await terminal.send("/parcel\r");
    await terminal.pump(300);
    assert(!terminal.text().includes("Parcel study"));
    await terminal.send("/parcel\r");
    await terminal.contains("Parcel study / Per prospect");
    await terminal.resize(85, 30);
    await terminal.contains("Parcel study / Per prospect Lower volume −$9.85 / Higher volume +$24.72");
    console.log("Verified two visual states, dismissal, restore and compact layout.");
  } finally {
    await terminal.close();
  }
} finally {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
