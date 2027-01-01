import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  createReadTool,
  createReadToolDefinition,
  defineTool,
  initTheme,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import {
  deleteKittyImage,
  getCapabilities,
  getCellDimensions,
  getPngDimensions,
  ProcessTerminal,
  setCapabilities,
  setCellDimensions,
  stripTerminalSequences,
  TuiMainScreen,
} from "@earendil-works/pi-tui";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import { readRenderers } from "../model-tools/read-renderer.ts";
import { run } from "../process.ts";

async function readCard(
  cwd: string,
  path: string,
  renderer = readRenderers(defineTool(createReadToolDefinition(cwd))),
) {
  const args = { path };
  const result = { ...(await createReadTool(cwd).execute("read", args)), isError: false };
  const ui = new (class extends TuiMainScreen {
    override requestRender(): void {}
  })(new ProcessTerminal());
  const card = new ToolExecutionComponent(
    "read",
    path,
    args,
    { showImages: true },
    renderer,
    ui,
    cwd,
  );
  card.setArgsComplete();
  card.updateResult(result);
  return { card, result };
}

async function awaitFrame(
  card: ToolExecutionComponent,
  width: number,
  ready: (frame: string) => boolean,
) {
  const deadline = Date.now() + 3000;
  do {
    const frame = card.render(width).join("\n");
    if (ready(frame)) {
      return frame;
    }

    await delay(10);
  } while (Date.now() < deadline);
  assert.fail("Markdown read did not produce the expected graphics frame");
}

const preview = new URL("../docs/assets/shell-completion-zsh.png", import.meta.url);
const otherPreview = new URL("../docs/assets/archive-preview-60.png", import.meta.url);

await test("Markdown reads resolve local inline and reference images relative to each document", async (t) => {
  initTheme("dark", false);
  const saved = getCapabilities();
  t.after(() => {
    setCapabilities(saved);
  });
  setCapabilities({ ...saved, images: "iterm2" });
  const cwd = await mkdtemp(join(tmpdir(), "studio-md-image-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  let networkRequests = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      networkRequests++;
      return new Response(null, { status: 404 });
    },
  });
  t.after(() => server.stop(true));
  const document = [
    "# Illustrations",
    "",
    "Before the diagram ![Inline illustration](preview.png) after the diagram.",
    "",
    "![Reference illustration][plot]",
    "",
    "`![code sample](preview.png)`",
    "",
    "```md",
    "![fenced sample](preview.png)",
    "```",
    "",
    "| Example |",
    "| --- |",
    "| ![Tabular illustration](preview.png) |",
    "",
    "![Missing illustration](missing.png)",
    "",
    `![Remote illustration](${server.url.href}remote.png)`,
    "",
    "[plot]: preview.png",
  ].join("\n");
  const renderer = readRenderers(defineTool(createReadToolDefinition(cwd)));
  for (const [folder, asset] of [
    ["first", preview],
    ["second", otherPreview],
  ] as const) {
    const dir = join(cwd, folder);
    await mkdir(dir);
    const png = await readFile(asset);
    await writeFile(join(dir, "preview.png"), png);
    await writeFile(join(dir, "guide.md"), document);
    const { card, result } = await readCard(cwd, `${folder}/guide.md`, renderer);
    const original = structuredClone(result);
    assert.deepEqual(result.content, [{ type: "text", text: document }]);
    assert.ok(!card.render(100).join("\n").includes("\x1b]1337;File="));
    card.setShowImages(false);
    card.setExpanded(true);
    const disabled = card.render(100).join("\n");
    assert.ok(!disabled.includes("\x1b]1337;File="));
    assert.ok(stripTerminalSequences(disabled).includes("Inline illustration"));
    card.setShowImages(true);
    const data = png.toString("base64");
    const frame = await awaitFrame(card, 100, (value) => value.split(data).length === 3);
    assert.ok(stripTerminalSequences(frame).includes("Tabular illustration"));
    assert.equal(
      frame.split("\x1b]1337;File=").length - 1,
      2,
      "code samples and unavailable targets stay textual",
    );
    const firstImage = frame.indexOf(data);
    assert.ok(
      frame.indexOf("Before the diagram") >= 0 && frame.indexOf("Before the diagram") < firstImage,
    );
    assert.ok(frame.indexOf("after the diagram") > firstImage);
    const plain = stripTerminalSequences(frame);
    for (const content of [
      "![code sample](preview.png)",
      "![fenced sample](preview.png)",
      "Missing illustration",
      "Remote illustration",
    ]) {
      assert.ok(plain.includes(content), content);
    }
    card.setShowImages(false);
    const hidden = stripTerminalSequences(card.render(100).join("\n"));
    assert.ok(hidden.includes("Inline illustration") && hidden.includes("Reference illustration"));
    assert.ok(!card.render(100).join("\n").includes("\x1b]1337;File="));
    assert.deepEqual(result, original);
  }
  assert.equal(networkRequests, 0);
});

await test("local image paths stay inside the checkout or an external document's own directory", async (t) => {
  initTheme("dark", false);
  const caps = getCapabilities();
  t.after(() => {
    setCapabilities(caps);
  });
  setCapabilities({ ...caps, images: "iterm2" });
  const root = await mkdtemp(join(tmpdir(), "studio-md-assets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "checkout");
  const external = join(root, "review");
  const docs = join(cwd, "docs");
  const assets = join(cwd, "assets");
  await mkdir(docs, { recursive: true });
  await mkdir(assets);
  await mkdir(external);
  const internalBytes = await readFile(preview);
  const externalBytes = await readFile(otherPreview);
  await writeFile(join(assets, "chart.png"), internalBytes);
  await writeFile(join(external, "chart.png"), externalBytes);
  await symlink(join(external, "chart.png"), join(docs, "linked.png"));
  await writeFile(
    join(docs, "readme.md"),
    "![Outside link](linked.png)\n\n![Project chart](../assets/chart.png)",
  );
  const externalDoc = join(external, "review.md");
  await writeFile(
    externalDoc,
    "![Outside directory](../checkout/assets/chart.png)\n\n![Review chart](chart.png)",
  );
  await run("git", ["init", "--quiet"], { cwd });
  for (const [sessionDir, path, allowed, denied, alt] of [
    [cwd, "docs/readme.md", internalBytes, externalBytes, "Outside link"],
    [docs, "readme.md", internalBytes, externalBytes, "Outside link"],
    [docs, externalDoc, externalBytes, internalBytes, "Outside directory"],
  ] as const) {
    const { card } = await readCard(sessionDir, path);
    card.setExpanded(true);
    const frame = await awaitFrame(card, 100, (value) =>
      value.includes(allowed.toString("base64")),
    );
    assert.ok(!frame.includes(denied.toString("base64")), path);
    assert.ok(stripTerminalSequences(frame).includes(alt), path);
  }
});

await test("repeated JPEG references produce at most 32 actual PNG placements on Kitty", async (t) => {
  initTheme("dark", false);
  const caps = getCapabilities();
  t.after(() => {
    setCapabilities(caps);
  });
  setCapabilities({ ...caps, images: "kitty" });
  const cwd = await mkdtemp(join(tmpdir(), "studio-md-jpeg-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const pixels = new PhotonImage(Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 255), 2, 1);
  try {
    await writeFile(join(cwd, "sample.jpg"), pixels.get_bytes_jpeg(85));
  } finally {
    pixels.free();
  }
  const links = Array.from({ length: 33 }, (_, i) => `![Image ${String(i + 1)}](sample.jpg)`);
  await writeFile(join(cwd, "readme.md"), links.join("\n\n"));
  const { card } = await readCard(cwd, "readme.md");
  card.setExpanded(true);
  const frame = await awaitFrame(card, 20, (value) => value.includes("\x1b_Ga=T"));
  const images = frame.split("\x1b_Ga=T").slice(1);
  assert.equal(images.length, 32);
  const first = images[0];
  assert.ok(first !== undefined);
  const base64 = first.slice(first.indexOf(";") + 1, first.indexOf("\x1b\\"));
  const png = Buffer.from(base64, "base64");
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(png.readUInt32BE(16), 2);
  assert.equal(png.readUInt32BE(20), 1);
  assert.ok(stripTerminalSequences(frame).includes("Image 33"));
});

await test("Kitty Markdown placements retain identity across redraw and resize, and collapse removes them", async (t) => {
  initTheme("dark", false);
  const capabilities = getCapabilities();
  const cells = getCellDimensions();
  t.after(() => {
    setCapabilities(capabilities);
    setCellDimensions(cells);
  });
  setCapabilities({ ...capabilities, images: "kitty" });
  setCellDimensions({ widthPx: 8, heightPx: 16 });
  const cwd = await mkdtemp(join(tmpdir(), "studio-md-kitty-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "preview.png"), await readFile(preview));
  await writeFile(join(cwd, "guide.md"), "![First](preview.png)\n\n![Second](preview.png)");
  const { card } = await readCard(cwd, "guide.md");
  const placements = (frame: string) =>
    frame
      .split("\x1b_Ga=T,")
      .slice(1)
      .map((command) => {
        const controls = command.slice(0, command.indexOf(";"));

        return {
          id: Number(/(?:^|,)i=(\d+)/u.exec(controls)?.[1]),
          width: Number(/(?:^|,)c=(\d+)/u.exec(controls)?.[1]),
        };
      });
  card.setExpanded(true);
  const wide = await awaitFrame(card, 100, (frame) => placements(frame).length === 2);
  const widePlacements = placements(wide);
  const ids = widePlacements.map(({ id }) => id);
  assert.equal(new Set(ids).size, 2, "two occurrences need two terminal placements");
  assert.ok(ids.every(Number.isFinite));
  assert.deepEqual(placements(card.render(100).join("\n")), widePlacements);
  const narrow = placements(card.render(30).join("\n"));
  assert.deepEqual(
    narrow.map(({ id }) => id),
    ids,
  );
  assert.ok(
    narrow.every(
      ({ width }, i) => width > 0 && width < (widePlacements[i]?.width ?? 0) && width <= 30,
    ),
  );
  let writes = "";
  const screen = new TuiMainScreen(
    new (class extends ProcessTerminal {
      override get rows(): number {
        return 100;
      }
      override write(data: string): void {
        writes += data;
      }
      override hideCursor(): void {}
      override showCursor(): void {}
    })(),
  );
  screen.addChild(card);
  screen.renderNow();
  assert.ok(writes.includes("\x1b_Ga=T"), "Pi drew the placements on the main screen");
  writes = "";
  card.setExpanded(false);
  assert.deepEqual(placements(card.render(100).join("\n")), []);
  screen.renderNow();
  for (const id of ids) {
    assert.ok(
      writes.includes(deleteKittyImage(id)),
      `Pi reclaimed Kitty image ${String(id)} on collapse`,
    );
  }
  card.setExpanded(true);
  await awaitFrame(card, 100, (frame) => placements(frame).length === 2);
  setCapabilities({ ...capabilities, images: null });
  card.invalidate();
  const fallback = card.render(100).join("\n");
  assert.deepEqual(placements(fallback), []);
  assert.ok(fallback.includes("First") && fallback.includes("Second"));
});

await test("missing image links do not consume successful placements", async (t) => {
  initTheme("dark", false);
  const caps = getCapabilities();
  t.after(() => {
    setCapabilities(caps);
  });
  setCapabilities({ ...caps, images: "iterm2" });
  const cwd = await mkdtemp(join(tmpdir(), "studio-md-missing-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const png = await readFile(preview);
  await writeFile(join(cwd, "real.png"), png);
  const missing = Array.from(
    { length: 34 },
    (_, i) => `![Missing ${String(i)}](missing-${String(i)}.png)`,
  );
  await writeFile(join(cwd, "guide.md"), [...missing, "![Available](real.png)"].join("\n\n"));
  const { card } = await readCard(cwd, "guide.md");
  card.setExpanded(true);
  const frame = await awaitFrame(card, 80, (output) => output.includes(png.toString("base64")));
  assert.equal(frame.split("\x1b]1337;File=").length - 1, 1);
  assert.ok(stripTerminalSequences(frame).includes("Missing 33"));
});

await test("Markdown GIF and WebP previews keep source bytes on iTerm2 and transmit PNG on Kitty", async (t) => {
  initTheme("dark", false);
  const caps = getCapabilities();
  t.after(() => {
    setCapabilities(caps);
  });
  const cwd = await mkdtemp(join(tmpdir(), "studio-md-formats-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const gif = "R0lGODdhAwACAIEAAGKFcAAAAAAAAAAAACwAAAAAAwACAAAIBgABCBwYEAA7";
  const webp = "UklGRh4AAABXRUJQVlA4TBEAAAAvAYAAAAfQwooVrv+BiOh/AAA=";
  await writeFile(join(cwd, "three-wide.gif"), Buffer.from(gif, "base64"));
  await writeFile(join(cwd, "three-tall.webp"), Buffer.from(webp, "base64"));
  await writeFile(join(cwd, "guide.md"), "![Wide](three-wide.gif)\n\n![Tall](three-tall.webp)");
  for (const protocol of ["iterm2", "kitty"] as const) {
    setCapabilities({ ...caps, images: protocol });
    const { card } = await readCard(cwd, "guide.md");
    card.setExpanded(true);
    const header = protocol === "kitty" ? "\x1b_Ga=T," : "\x1b]1337;File=";
    const frame = await awaitFrame(card, 80, (output) => output.split(header).length === 3);
    if (protocol === "iterm2") {
      assert.ok(frame.includes(`:${gif}\x07`));
      assert.ok(frame.includes(`:${webp}\x07`));
    } else {
      const dimensions = frame
        .split(header)
        .slice(1)
        .map((command) =>
          getPngDimensions(command.slice(command.indexOf(";") + 1, command.indexOf("\x1b\\"))),
        );
      assert.deepEqual(dimensions, [
        { widthPx: 3, heightPx: 2 },
        { widthPx: 2, heightPx: 3 },
      ]);
    }
  }
});
