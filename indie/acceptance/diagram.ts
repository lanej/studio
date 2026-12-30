import { PhotonImage } from "@silvia-odwyer/photon-node";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { scopedAccess } from "../tests/fixtures/diagram.ts";
import sage from "../resources/sage-midnight.json" with { type: "json" };
import {
  complete,
  completionSchema,
  fixtureHome,
  flat,
  messageText,
  PiTerminal,
  readJson,
  root,
  temporary,
  tool,
  writeJson,
} from "./pi-terminal-fixture.ts";
import { initialPrompt, seedSocrates } from "./socrates-status-fixture.ts";

const architecture = {
  title: "Parcel tracking",
  systemId: "visibility",
  nodes: [
    { id: "merchant", kind: "person", label: "Merchant", detail: "Checks shipment status." },
    { id: "visibility", kind: "system", label: "Parcel visibility", detail: "Tracks a parcel across carriers." },
    { id: "carrier", kind: "system", label: "Carrier network", detail: "Publishes parcel scans." },
    { id: "api", kind: "container", label: "Tracking API", technology: "Go", detail: "Serves tracking history." },
    {
      id: "processor",
      kind: "container",
      label: "Event processor",
      technology: "Rust",
      detail: "Normalizes carrier scans.",
    },
    {
      id: "store",
      kind: "container",
      label: "Scan store",
      technology: "PostgreSQL",
      detail: "Stores each parcel's scan history.",
    },
  ],
  edges: [
    { from: "merchant", to: "visibility", label: "Looks up shipments", technology: "HTTPS" },
    { from: "visibility", to: "carrier", label: "Fetches scans", technology: "HTTPS" },
    { from: "merchant", to: "api", label: "Looks up shipments", technology: "HTTPS" },
    { from: "processor", to: "carrier", label: "Fetches scans", technology: "HTTPS" },
    { from: "api", to: "store", label: "Reads history", technology: "SQL" },
    { from: "processor", to: "store", label: "Appends scans", technology: "SQL" },
  ],
};
const overview = "Show me the architecture of a parcel tracking system.";
const question = "Which element should we inspect?";
const mermaidPrompt = "Render a sequence diagram of webhook redelivery.";
const mermaidSource = join(root, "docs/assets/webhook-redelivery.mmd");
const responseText = {
  scoped: "The client calls the service through the identity proxy.",
  overview: "The merchant can follow one parcel across carriers.",
  choose: "The event processor normalizes carrier scans.",
  dismiss: "We can leave that decision open.",
  webhook: "The webhook sequence is ready.",
};
const artifactSchema = z.object({
  status: z.string(),
  sourcePath: z.string(),
  svgPath: z.string(),
  pngPath: z.string(),
});
const messageSchema = z.object({
  role: z.string(),
  content: z
    .union([
      z.string(),
      z.array(
        z.object({
          type: z.string(),
          id: z.string().optional(),
          name: z.string().optional(),
          data: z.string().optional(),
        }),
      ),
    ])
    .optional(),
  toolCallId: z.string().optional(),
  details: z.unknown().optional(),
  isError: z.boolean().optional(),
});
async function readMessages(session: string) {
  return (await readFile(session, "utf8"))
    .trim()
    .split("\n")
    .flatMap((line) => {
      const item = z.object({ message: messageSchema.optional() }).parse(JSON.parse(line));
      return item.message === undefined ? [] : [item.message];
    });
}

function waitForTurn(terminal: PiTerminal, text: string): Promise<void> {
  return terminal.wait(() => flat(terminal.text()).includes(text), `Missing ${JSON.stringify(text)}`, 30_000);
}

async function submit(terminal: PiTerminal, text: string): Promise<void> {
  await terminal.send(text);
  await terminal.contains(text);
  await terminal.send("\r");
}

async function focusProcessor(terminal: PiTerminal): Promise<void> {
  await terminal.send("\x1b[H");
  for (let step = 0; step < architecture.nodes.length; step++) {
    await terminal.send("l");
    await terminal.contains("↑↓ scroll");
    if (flat(terminal.text()).includes("Event processor Container · Rust")) {
      await terminal.contains("Normalizes carrier scans.");
      return;
    }
    await terminal.send("\x1b");
    await terminal.contains("↑↓ browse");
    await terminal.send("j");
  }
  assert.fail(`Could not focus the event processor\n${terminal.text()}`);
}

function* kittyPngs(raw: Buffer): Generator<Buffer> {
  let parts: string[] = [];
  for (const command of raw.toString("latin1").split("\x1b_G").slice(1)) {
    const terminator = command.indexOf("\x1b\\");
    const separator = command.indexOf(";");
    if (separator === -1 || terminator < separator) continue;
    const controls = command.slice(0, separator).split(",");
    const payload = command.slice(separator + 1, terminator);
    if (!/^[A-Za-z0-9+/=]+$/u.test(payload)) continue;
    if (controls.includes("f=100")) parts = [payload];
    else if (parts.length > 0) parts.push(payload);
    if (parts.length > 0 && !controls.includes("m=1")) {
      yield Buffer.from(parts.join(""), "base64");
      parts = [];
    }
  }
}

async function verifyMermaid(
  terminal: PiTerminal,
  session: string,
  state: string,
  output: string | undefined,
): Promise<void> {
  await submit(terminal, mermaidPrompt);
  await terminal.wait(
    () => existsSync(session) && readFileSync(session, "utf8").includes(responseText.webhook),
    "The native Mermaid turn did not finish",
    90_000,
  );
  const result = (await readMessages(session)).find((message) => message.toolCallId === "webhook");
  assert(result !== undefined && result.isError === false, JSON.stringify(result));
  const receipt = artifactSchema.parse(result.details);
  assert.equal(receipt.status, "rendered");
  const { sourcePath, svgPath, pngPath } = receipt;
  const paths = [sourcePath, svgPath, pngPath];
  const directory = await realpath(join(state, "artifacts/mermaid"));
  for (const path of paths) {
    const location = relative(directory, await realpath(path));
    assert(location !== "" && !location.startsWith(".."), path);
  }
  assert.deepEqual(await readFile(sourcePath), await readFile(mermaidSource));
  const svg = await readFile(svgPath, "utf8");
  assert(
    /<svg[\s>]/u.test(svg) && ["Merchant webhook", "Already processed"].every((label) => svg.includes(label)),
    svg.slice(0, 500),
  );
  const image = await readFile(pngPath);
  assert.deepEqual(image.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const { PhotonImage } = await import("@silvia-odwyer/photon-node");
  const picture = PhotonImage.new_from_byteslice(image);
  try {
    const pixels = picture.get_raw_pixels();
    assert.deepEqual(Array.from(pixels.subarray(0, 3)), [13, 21, 19], "Mermaid canvas must use Sage Midnight");
    const roles = [0x17231e, 0xeef1ee, 0xa3b1a7];
    const counts = new Map<number, number>();
    for (let index = 0; index < pixels.length; index += 4) {
      const packed = ((pixels[index] ?? 0) << 16) + ((pixels[index + 1] ?? 0) << 8) + (pixels[index + 2] ?? 0);
      if (roles.includes(packed)) counts.set(packed, (counts.get(packed) ?? 0) + 1);
    }
    for (const color of roles)
      assert((counts.get(color) ?? 0) > 20, `Missing readable Sage diagram role: #${color.toString(16)}`);
  } finally {
    picture.free();
  }
  assert(!svg.includes("drop-shadow( 1px 2px 2px rgba(185,185,185,1))"), "Keep diagram surfaces flat");
  const inline = Array.isArray(result.content) ? result.content.find((part) => part.type === "image")?.data : undefined;
  assert(inline !== undefined);
  assert.deepEqual(Buffer.from(inline, "base64"), image);
  await terminal.wait(
    () => [...kittyPngs(terminal.raw)].some((received) => received.equals(image)),
    "Native TUI did not transmit the exported PNG over the Kitty graphics protocol",
  );
  if (output !== undefined) {
    await mkdir(output, { recursive: true });
    await writeFile(join(output, "mermaid-kitty.ansi"), terminal.raw);
    for (const path of paths) await copyFile(path, join(output, `webhook-redelivery${extname(path)}`));
  }
  console.log(
    `Verified SVG, editable source, and ${String(image.length)} PNG bytes in the session and Kitty PTY transport.`,
  );
}

const {
  values: { output, mermaid },
} = parseArgs({ options: { output: { type: "string" }, mermaid: { type: "boolean" } } });
const home = await temporary("studio-diagram-");
let requests = 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(http) {
    requests++;
    const request = completionSchema.parse(await http.json());
    const last = request.messages.at(-1);
    assert(last !== undefined);
    if (request.messages.some((message) => message.tool_call_id === "webhook"))
      return complete({ role: "assistant", content: responseText.webhook }, request.model);
    const names = new Set(request.tools?.map((item) => item.function.name));
    if (last.role === "user") {
      const prompt = messageText(last);
      if (prompt === mermaidPrompt) {
        const name = request.model === "claude-sonnet-4-6" ? "RenderMermaid" : "render_mermaid";
        assert.deepEqual(
          [...names].filter((item) => item.toLowerCase().replace("_", "") === "rendermermaid"),
          [name],
        );
        return complete(
          tool(name, { title: "Webhook redelivery", source: await readFile(mermaidSource, "utf8") }, "webhook"),
          request.model,
          "tool_calls",
        );
      }
      const name = request.model === "claude-sonnet-4-6" ? "ShowDiagram" : "show_diagram";
      assert.deepEqual(
        [...names].filter((item) => item.toLowerCase().replace("_", "") === "showdiagram"),
        [name],
      );
      if (prompt === scopedAccess.title) {
        return complete(tool(name, scopedAccess, "scoped"), request.model, "tool_calls");
      }
      const call = prompt === overview ? "overview" : prompt === "Let me choose an element." ? "choose" : "dismiss";
      assert([overview, "Let me choose an element.", "Ask me again."].includes(prompt), prompt);
      return complete(
        tool(
          name,
          call === "overview"
            ? architecture
            : { ...architecture, view: call === "dismiss" ? "container" : "context", question },
          call,
        ),
        request.model,
        "tool_calls",
      );
    }
    const call = z.enum(["scoped", "overview", "choose", "dismiss"]).parse(last.tool_call_id);
    assert.equal(last.role, "tool");
    const result = messageText(last);
    if (call === "choose") assert(result.includes("Event processor") && result.includes("node ID: processor"), result);
    return complete({ role: "assistant", content: responseText[call] }, request.model);
  },
});
try {
  assert(server.port !== undefined);
  const { project, env, state, agent } = await fixtureHome(home, {
    port: server.port,
    models: [{ id: "tiny" }, { id: "claude-sonnet-4-6" }],
  });
  const config = join(home, "config.toml");
  const directDiagram = "[lead.tools]\ntool_search_routes = []\n";
  await writeFile(config, directDiagram);
  env["STUDIO_CONFIG"] = config;
  const delayed = join(agent, "delayed-resource.ts");
  await writeFile(
    delayed,
    'export default (pi) => { pi.on("resources_discover", async () => { await Bun.sleep(60); }); };\n',
  );
  const settings = join(agent, "settings.json");
  await writeJson(settings, {
    ...z.record(z.string(), z.unknown()).parse(await readJson(settings)),
    theme: sage.name,
    extensions: [delayed],
  });
  const terminalOptions = {
    project,
    env,
    output,
  };
  const session = join(home, "conversation.jsonl");
  if (mermaid === true) {
    const mmdc = Bun.which("mmdc");
    assert(mmdc !== null, "--mermaid requires Mermaid CLI (mmdc) on PATH and a working Chromium installation");
    const executable = join(home, "fixture-mermaid-renderer");
    const receipt = join(home, "renderer-receipt");
    await writeFile(
      executable,
      [
        `#!${process.execPath}`,
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(receipt)}, "rendered\\n");`,
        `const child = Bun.spawn([${JSON.stringify(mmdc)}, ...Bun.argv.slice(2)], { stdio: ["inherit", "inherit", "inherit"] });`,
        "process.exitCode = await child.exited;",
      ].join("\n"),
      { mode: 0o700 },
    );
    await writeFile(
      config,
      `${directDiagram}\n[display.mermaid]\nexecutable = ${JSON.stringify(executable)}\ntimeout_ms = 90000\n`,
    );
    delete env["TMUX"];
    delete env["ZELLIJ"];
    delete env["ZELLIJ_PANE_ID"];
    delete env["PI_IMAGE_PROTOCOL"];
    env["TERM_PROGRAM"] = "kitty";
    const { session: sidebarSession } = await seedSocrates(
      project,
      env,
      `http://127.0.0.1:${String(server.port)}`,
      crypto.randomUUID(),
    );
    const sidebar = new PiTerminal({ ...terminalOptions, session: sidebarSession, columns: 128, rows: 38 });
    try {
      await sidebar.contains(initialPrompt);
      await sidebar.waitForRail();
      await verifyMermaid(sidebar, sidebarSession, state, undefined);
      assert.match(await readFile(receipt, "utf8"), /^rendered$/mu, "Studio did not invoke the configured renderer");
      await sidebar.wait(
        () =>
          sidebar.screen.display.some((line) =>
            line.slice(Math.floor(sidebar.screen.columns / 2)).includes("Implementation"),
          ),
        "Morris sidebar disappeared while the lead displayed an image",
      );
    } finally {
      await sidebar.close();
    }
  }

  const terminal = new PiTerminal({ ...terminalOptions, session, columns: 100, rows: mermaid === true ? 36 : 20 });
  try {
    await terminal.wait(
      () => terminal.screen.display.some((line) => line.includes("~/project") && line.includes("tiny")),
      "Studio lead did not initialize",
      30_000,
    );
    if (mermaid === true) {
      await terminal.send("/model fixture/claude-sonnet-4-6\r");
      await waitForTurn(terminal, "Model: claude-sonnet-4-6");
      await verifyMermaid(terminal, session, state, output);
    } else {
      await terminal.resize(160, 40);
      await submit(terminal, scopedAccess.title);
      await waitForTurn(terminal, responseText.scoped);
      await terminal.send("/diagram\r");
      await terminal.inspectorContains("▸ System context");
      for (const [columns, rows] of [
        [160, 40],
        [200, 50],
        [80, 24],
      ] as const) {
        await terminal.resize(columns, rows);
        for (const view of ["System context", "Containers"]) {
          await terminal.inspectorContains(`▸ ${view}`);
          const graph = terminal.inspectorLines().join("\n");
          assert.match(graph, /▶│ Identity proxy ├─+▶/u);
          assert.match(graph, /▲/u);
          if (view === "Containers") {
            assert.match(graph, /┌ Status service ─/u);
            assert.match(graph, /│┃\s+Status API and\s+┃│/u);
          } else {
            assert.match(graph, /▶┃ Status service ┃/u);
          }
          const frame = terminal.findAttachedFrame(scopedAccess.title);
          assert(frame);
          await terminal.capture(view === "Containers" ? "scoped-containers" : "scoped-context", {
            firstRow: frame[0],
            lastRow: frame[1] + 1,
          });
          await terminal.send("\t");
        }
        await terminal.inspectorContains("▸ System context");
      }
      await terminal.send("\t");
      await terminal.inspectorContains("▸ Containers");
      await terminal.send("v");
      await terminal.inspectorContains("v graph");
      await terminal.inspectorContains("▸ Status API and application policy");
      await terminal.send("v");
      await terminal.inspectorContains("v list");
      await terminal.send("\r");
      await terminal.inspectorContains("← Provisioner · Configures grants · Service configuration provider");
      await terminal.inspectorContains(
        "← Identity proxy · Supplies the signed identity used to check application grants · Signed identity assertion",
      );
      await terminal.send("\x1b");
      await terminal.inspectorContains("v list");
      await terminal.send("\x1b");
      await terminal.wait(() => !terminal.text().includes("Tab zoom"), "Inspector did not close");
      await terminal.resize(100, 20);
      await submit(terminal, overview);
      await waitForTurn(terminal, responseText.overview);
      for (const text of [
        "System context",
        "Merchant",
        "Parcel visibility",
        "Carrier network",
        "Looks up shipments",
        "Fetches scans",
      ])
        await terminal.contains(text);
      assert(!terminal.text().includes("PostgreSQL") && !terminal.text().includes("HTTPS"), terminal.text());
      await terminal.capture("diagram-context");
      await terminal.resize(110, 34);
      await terminal.send("/diagram\r");
      await terminal.contains("Enter details");
      await terminal.contains("▸ System context");
      await terminal.send("\t");
      await terminal.contains("▸ Containers");
      await focusProcessor(terminal);
      await terminal.contains("→ Carrier network · Fetches scans · HTTPS");
      await terminal.contains("→ Scan store · Appends scans · SQL");
      await terminal.send("\x1b");
      await terminal.contains("↑↓ browse");
      await terminal.send("\t");
      await terminal.contains("▸ System context");
      await terminal.send("\x1b");
      await terminal.wait(() => !terminal.text().includes("Tab zoom"), "Inspector did not close");
      assert.equal(requests, 4);

      await submit(terminal, "Let me choose an element.");
      await waitForTurn(terminal, question);
      await terminal.contains("Enter choose");
      await terminal.send("\t");
      await terminal.contains("▸ Containers");
      await focusProcessor(terminal);
      await terminal.contains("Appends scans");
      await terminal.send("\x1b");
      await terminal.contains("↑↓ browse");
      await terminal.capture("diagram-containers");
      await terminal.send("l");
      await terminal.contains("↑↓ scroll");
      await terminal.send("\r");
      await waitForTurn(terminal, responseText.choose);
      await terminal.send("/model fixture/claude-sonnet-4-6\r");
      await waitForTurn(terminal, "Model: claude-sonnet-4-6");
      await submit(terminal, "Ask me again.");
      await waitForTurn(terminal, question);
      await terminal.contains("Enter choose");
      await terminal.contains("▸ Containers");
      await terminal.send("\x1b");
      await waitForTurn(terminal, responseText.dismiss);
    }
  } finally {
    await terminal.close();
  }

  if (!(mermaid === true)) {
    const messages = await readMessages(session);
    const calls = new Map(
      messages.flatMap((message) =>
        message.role === "assistant" && Array.isArray(message.content)
          ? message.content.filter((item) => item.type === "toolCall").map((item) => [item.id, item.name] as const)
          : [],
      ),
    );
    assert.equal(calls.get("overview"), "show_diagram");
    assert.equal(calls.get("dismiss"), "ShowDiagram");
    const receipts = new Map(
      messages
        .filter((message) => message.role === "toolResult")
        .map(
          (message) =>
            [
              message.toolCallId,
              z.object({ status: z.string(), nodeId: z.string().optional() }).parse(message.details),
            ] as const,
        ),
    );
    assert.equal(receipts.get("overview")?.status, "displayed");
    assert.deepEqual(receipts.get("choose"), { status: "selected", nodeId: "processor" });
    assert.deepEqual(receipts.get("dismiss"), { status: "dismissed" });
    const restored = new PiTerminal({ ...terminalOptions, session, columns: 60, rows: 30 });
    const reload = async () => {
      const offset = restored.raw.length;
      await restored.send("/reload\r");
      await restored.wait(() => {
        const screen = flat(restored.text());
        return (
          restored.raw.subarray(offset).includes("Reloading keybindings") &&
          !screen.includes("Reloading keybindings") &&
          screen.includes("Reloaded keybindings")
        );
      }, "Pi did not finish reloading keybindings");
    };
    let generated: string;
    try {
      await waitForTurn(restored, responseText.dismiss);
      await restored.send("/diagram\r");
      for (const text of ["Enter details", "▸ Containers", "Tracking API", "Scan store"]) await restored.contains(text);
      await restored.send("\t");
      await restored.contains("▸ System context");
      await restored.send("\t");
      await restored.contains("▸ Containers");
      await restored.send("\x1b");
      await restored.wait(() => !restored.text().includes("Tab zoom"), "Inspector did not close");
      await waitForTurn(restored, responseText.dismiss);
      assert.equal(requests, 8);
      await writeFile(
        config,
        `${directDiagram}\n[display.theme.colors]\nborderAccent = "#91C4F7"\n[display.theme.export]\npageBg = "#10243A"\n[display.theme.vars]\nfooterBg = "#29415D"\n[keybindings.diagram]\nzoom = "z"\nlist = "r"\n`,
      );
      await reload();
      await restored.wait(
        () => restored.raw.includes("48;2;41;65;93m"),
        "The Sage footer did not use the configured TOML background",
      );
      const offset = restored.raw.length;
      await restored.send("/diagram\r");
      await restored.contains("z zoom");
      await restored.inspectorContains("r list");
      await restored.send("r");
      await restored.inspectorContains("r graph");
      await restored.send("r");
      await restored.inspectorContains("r list");
      await restored.wait(
        () => restored.raw.subarray(offset).includes("38;2;145;196;247m"),
        "TOML theme color did not reach the inspector",
      );
      await restored.send("z");
      await restored.contains("▸ System context");
      const themeFile = (await readdir(join(agent, "themes"))).find((name) =>
        name.startsWith("studio-toml-sage-midnight-"),
      );
      assert(themeFile !== undefined, "The fixture did not produce a Pi theme to select");
      generated = themeFile.replace(/\.json$/u, "");
      await restored.capture("diagram-toml-theme");
      await restored.send("\x1b");
      await restored.wait(() => !restored.text().includes("z zoom"), "Remapped inspector did not close");
      await writeFile(config, directDiagram);
      await reload();
      const restoredOffset = restored.raw.length;
      await restored.send("/diagram\r");
      await restored.contains("Tab zoom");
      await restored.wait(
        () => restored.raw.subarray(restoredOffset).includes("38;2;196;178;217m"),
        "Sage Midnight was not restored",
      );
    } finally {
      await restored.close();
    }
    await writeJson(settings, {
      ...z.record(z.string(), z.unknown()).parse(await readJson(settings)),
      theme: generated,
    });
    const saved = new PiTerminal({ ...terminalOptions, session, columns: 100, rows: 25 });
    try {
      await saved.wait(
        () => saved.raw.includes("48;2;41;65;93m"),
        "A new Pi process lost the saved generated theme's footer variable",
      );
      const { screen } = saved;
      assert.equal(screen.captureTheme().source, "terminal-emulator");
      assert(saved.raw.includes("\x1b]11;?"), "Native Pi must query the terminal background");
      const column = screen.columns - 1;
      const row = screen.display.findIndex((_, index) => {
        const cell = screen.cell(index, column);
        return cell.data === " " && cell.bg === "default" && !cell.reverse;
      });
      assert(row >= 0, "Expected a blank cell with the terminal’s default background");
      const png = await screen.png({ firstRow: row, lastRow: row + 1, firstColumn: column, lastColumn: column + 1 });
      const image = PhotonImage.new_from_byteslice(png);
      try {
        assert.deepEqual(
          [...image.get_raw_pixels().slice(0, 4)],
          [13, 21, 19, 255],
          "The captured blank cell must use the emulator background despite Pi’s different export canvas",
        );
      } finally {
        image.free();
      }
      await saved.capture("diagram-saved-toml-theme");
    } finally {
      await saved.close();
    }
    console.log("Native C4 context and container views, local zoom, selection, dismissal, and replay passed.");
  }
} finally {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
