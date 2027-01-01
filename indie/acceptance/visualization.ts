import assert from "node:assert/strict";
import { copyFile, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  complete,
  completionSchema,
  fixtureHome,
  kittyPngs,
  messageText,
  outputArgument,
  PiTerminal,
  temporary,
  tool,
} from "./pi-terminal-fixture.ts";
import { verifyVisualization } from "../diagram/html-artifact.ts";

const prompts = ["Plot weekly signups.", "Compare with last year."];
const answers = ["Week three was the peak.", "The peak was eight higher this year."];
function example(compare: boolean) {
  const series = (values: number[], color: string, year: string) => {
    const points = values.map((value, i) => `${String(70 + i * 150)},${String(256 - value * 6)}`);
    return (
      `<polyline points="${points.join(" ")}" fill="none" stroke="${color}" stroke-width="4"/>` +
      values
        .map(
          (value, i) =>
            `<circle cx="${String(70 + i * 150)}" cy="${String(256 - value * 6)}" r="6" fill="${color}"><title>${year} W${String(i + 1)}: ${String(value)}</title></circle>`,
        )
        .join("")
    );
  };
  return {
    title: "Weekly signups",
    summary: compare ? "Sample W3: 26 this year, 18 last year." : "Sample W3: 26 signups.",
    html: `<!doctype html><style>body{margin:0;background:#0d1513;color:#d7dfd9;font:16px system-ui}svg{width:100%;max-width:720px;display:block}button{margin:12px}</style>
<svg width="640" height="310" viewBox="0 0 640 310" xmlns="http://www.w3.org/2000/svg" fill="#d7dfd9" font-family="sans-serif" font-size="16">
<rect width="640" height="310" fill="#0d1513"/>
<text x="32" y="38" font-size="22">Weekly signups</text>
<text x="360" y="38" fill="#a6cd82">This year</text>${compare ? '<text x="480" y="38" fill="#95b5d3">Last year</text>' : ""}
${[0, 10, 20, 30].map((n) => `<path d="M70 ${String(256 - n * 6)}h490" stroke="#30433d"/><text x="32" y="${String(262 - n * 6)}">${String(n)}</text>`).join("")}
${[1, 2, 3, 4].map((n) => `<text x="${String(58 + (n - 1) * 150)}" y="284">W${String(n)}</text>`).join("")}
${series([12, 18, 26, 14], "#a6cd82", "This year")}
${compare ? series([14, 10, 18, 11], "#95b5d3", "Last year") : ""}
</svg><button>Inspect W3</button><output></output>
<script>document.querySelector('button').onclick=()=>document.querySelector('output').textContent=Array.from(document.querySelectorAll('circle:nth-of-type(4n+3) title'),t=>t.textContent).join(' / ')</script>`,
  };
}
const home = await temporary("indie-visualization-");
const output = outputArgument();
const followup = "What was the peak?";
const draftReady = Promise.withResolvers<undefined>();
let requests = 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(http) {
    requests++;
    const req = completionSchema.parse(await http.json());
    const last = req.messages.at(-1);
    assert(last);
    if (last.role === "user") {
      if (messageText(last) === followup) {
        assert.deepEqual(req.messages.filter((message) => message.role === "user").map(messageText), [
          ...prompts,
          followup,
        ]);
        return complete({ role: "assistant", content: "The peak was 26." }, req.model);
      }
      const i = prompts.indexOf(messageText(last));
      assert(i >= 0);
      assert.equal(
        req.tools?.some((t) => t.function.name === "render_html"),
        true,
      );
      if (i === 1) await draftReady.promise;
      return complete(tool("render_html", example(i === 1), `plot${String(i)}`), req.model, "tool_calls");
    }
    assert.match(messageText(last), /Visualization: .*\.html/u);
    return complete({ role: "assistant", content: answers[last.tool_call_id === "plot0" ? 0 : 1] }, req.model);
  },
});
const result = z.object({
  role: z.literal("toolResult"),
  toolName: z.literal("render_html"),
  details: z.object({ revision: z.string() }),
  content: z.array(z.object({ type: z.string(), data: z.string().optional() })),
});
try {
  assert(server.port !== undefined);
  const { project, env, state } = await fixtureHome(home, { port: server.port });
  const session = join(home, "session.jsonl");
  delete env["TMUX"];
  delete env["ZELLIJ"];
  delete env["ZELLIJ_PANE_ID"];
  delete env["PI_IMAGE_PROTOCOL"];
  env["TERM_PROGRAM"] = "kitty";
  const settings = { project, env, session, output, columns: 114, rows: 44 };
  const terminal = new PiTerminal(settings);
  const images: Buffer[] = [];
  try {
    await terminal.contains("~/project");
    for (const [i, prompt] of prompts.entries()) {
      await terminal.send(`${prompt}\r`);
      if (i === 1) {
        await terminal.send("Keep my draft");
        await terminal.contains("Keep my draft");
        draftReady.resolve(undefined);
      }
      await terminal.contains(answers[i] ?? "missing");
      const receipts = (await readFile(session, "utf8"))
        .trim()
        .split("\n")
        .flatMap((line) => {
          const parsed = z.object({ message: result }).safeParse(JSON.parse(line));
          return parsed.success ? [parsed.data.message] : [];
        });
      assert.equal(receipts.length, i + 1);
      const saved = receipts.at(-1);
      assert(saved);
      const file = await verifyVisualization(join(state, "artifacts", "visualizations"), saved.details.revision);
      const data = saved.content.find((part) => part.type === "image")?.data;
      assert(data !== undefined);
      const png = Buffer.from(data, "base64");
      images.push(png);
      await terminal.wait(
        () => [...kittyPngs(terminal.raw)].some((image) => image.equals(png)),
        "Missing inline visualization in Kitty transport",
      );
      assert(!terminal.text().includes("<svg"));
      await terminal.capture(`visualization-${String(i)}`);
      if (output !== undefined) {
        await copyFile(file, join(output, `plot-${String(i)}.html`));
        await writeFile(join(output, `plot-${String(i)}.png`), png);
      }
    }
    assert.notDeepEqual(images[0], images[1]);
    await terminal.send(" here");
    await terminal.contains("Keep my draft here");
  } finally {
    draftReady.resolve(undefined);
    await terminal.close();
  }
  const restored = new PiTerminal(settings);
  try {
    await restored.contains(answers[1] ?? "missing");
    const offset = restored.raw.length;
    await restored.send("/visualization\r");
    await restored.wait(
      () => [...kittyPngs(restored.raw.subarray(offset))].some((image) => image.equals(images[1] ?? Buffer.alloc(0))),
      "Missing comparison after replay",
    );
    await restored.contains("Sample W3: 26 this year, 18 last year.");
    await restored.capture("visualization-reopened");
    await restored.send("/visualization unknown\r");
    await restored.contains("No matching visualization on this conversation branch.");
    assert.equal(requests, 4);
    await restored.send(`${followup}\r`);
    await restored.contains("The peak was 26.");
    assert.equal(requests, 5);
  } finally {
    await restored.close();
  }
  const plain = new PiTerminal({
    ...settings,
    env: { ...env, TERM_PROGRAM: "", PI_IMAGE_PROTOCOL: "none" },
    columns: 80,
    rows: 24,
  });
  try {
    await plain.contains("Sample W3: 26 this year, 18 last year.");
    await plain.contains("The peak was eight higher this year.");
    assert.equal([...kittyPngs(plain.raw)].length, 0);
    await plain.capture("visualization-text");
  } finally {
    await plain.close();
  }
  console.log("Verified both inline HTML previews and local replay after restarting Indie.");
} finally {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
