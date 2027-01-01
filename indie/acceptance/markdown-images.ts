import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PhotonImage, resize, SamplingFilter, watermark } from "@silvia-odwyer/photon-node";
import { z } from "zod";
import { sageFixture } from "./markdown-theme.ts";
import {
  complete,
  completionSchema,
  messageText,
  readJson,
  outputArgument,
  PiTerminal,
  root,
  seedSession,
  temporary,
  tool,
  writeJson,
} from "./pi-terminal-fixture.ts";
import { TerminalScreen } from "./terminal-screen.ts";

const output = resolve(outputArgument() ?? join(root, ".aot/markdown-images"));
const file = "reports/release.md";
const before = "Jobs completed in the latest release run.";
const after = "All three suites finished.";
const alt = "Completed jobs by suite";
const missing = "Historical comparison unavailable";
const markdown = [
  "# Release verification",
  "",
  before,
  "",
  `![${alt}](./assets/dashboard.png)`,
  "",
  after,
  "",
  `![${missing}](./assets/missing.png)`,
  "",
].join("\n");
const imageFile = join(root, "acceptance/fixtures/markdown-image-dashboard.png");
const dashboard = await readFile(imageFile);
const dashboardPng = dashboard.toString("base64");
const startupPng = (await readFile(join(root, "resources/studio-startup.png"))).toString("base64");
const columns = 90;
const rows = 34;
const cellWidth = 9;
const cellHeight = 18;
const captureStyle = {
  cellWidth,
  cellHeight,
};

// Kitty splits a single PNG across consecutive 4 KiB uploads; iTerm2 sends a single OSC sequence.
function imagePayloads(terminal: PiTerminal, protocol: string): string[] {
  const kitty = protocol === "kitty";
  const raw = terminal.raw.toString("latin1");
  const stream = kitty
    ? raw.replaceAll("\x1b\\\x1b_Gm=1;", "").replaceAll("\x1b\\\x1b_Gm=0;", "")
    : raw;
  const images = new Set<string>();
  for (const frame of stream.split(kitty ? "\x1b_Ga=T," : "\x1b]1337;File=").slice(1)) {
    const header = frame.indexOf(kitty ? ";" : ":");
    const end = frame.indexOf(kitty ? "\x1b\\" : "\x07");
    if (header >= 0 && end > header) {
      images.add(frame.slice(header + 1, end));
    }
  }
  return [...images];
}

type Bounds = { x: number; y: number; width: number; height: number };

function checkGrid(hero: Bounds, companions: Bounds[]): void {
  const perRow = companions.length > 2 ? 2 : 1;
  for (const [i, tile] of companions.entries()) {
    assert(tile.x >= hero.x + hero.width, "Companions must sit to the right of Studio");
    assert(
      tile.y >= hero.y && tile.y + tile.height <= hero.y + hero.height,
      "The grid must fit beside the hero",
    );
    const above = companions[i - perRow];
    if (above) {
      assert.equal(tile.x, above.x, "Companions must share a left edge within each column");
      assert(tile.y >= above.y + above.height, "The lower row must sit below the upper row");
    }

    const left = companions[i - 1];
    if (i % perRow !== 0 && left) {
      assert.equal(tile.y, left.y);
      assert(
        tile.x >= left.x + left.width,
        "Companions must appear in brand order across each row",
      );
    }
  }
}

// Locate the exact source artwork inside the transmitted PNG, independent of the designer's choice
// of gutters. Erase each verified rectangle so that any extra badge or caption is detected.
function takeTile(canvas: Buffer, canvasWidth: number, png: Uint8Array): Bounds {
  const tile = PhotonImage.new_from_byteslice(png);
  const width = tile.get_width();
  const height = tile.get_height();
  const source = Buffer.from(tile.get_raw_pixels());
  tile.free();
  const tileStride = width * 4;
  const canvasStride = canvasWidth * 4;
  const middle = Math.floor(height / 2);
  const scanline = source.subarray(middle * tileStride, (middle + 1) * tileStride);
  for (let hit = canvas.indexOf(scanline); hit >= 0; hit = canvas.indexOf(scanline, hit + 1)) {
    const start = hit - middle * canvasStride;
    if (start < 0 || start % 4 !== 0 || (start % canvasStride) + tileStride > canvasStride) {
      continue;
    }

    const matches = Array.from({ length: height }, (_, row) => {
      const offset = start + row * canvasStride;

      return canvas
        .subarray(offset, offset + tileStride)
        .equals(source.subarray(row * tileStride, (row + 1) * tileStride));
    });
    if (!matches.every(Boolean)) {
      continue;
    }

    for (let row = 0; row < height; row++) {
      const offset = start + row * canvasStride;
      canvas.fill(0, offset, offset + tileStride);
    }
    return { x: (start % canvasStride) / 4, y: Math.floor(start / canvasStride), width, height };
  }
  throw new Error("The transmitted graphic does not contain the original artwork");
}

async function checkPiecePixels(payload: string, pieces: string[]): Promise<void> {
  const image = PhotonImage.new_from_byteslice(Buffer.from(payload, "base64"));
  const width = image.get_width();
  const pixels = Buffer.from(image.get_raw_pixels());
  image.free();
  const hero = takeTile(pixels, width, Buffer.from(startupPng, "base64"));
  const tiles = await Promise.all(
    pieces.map((name) => readFile(join(root, "resources/startup", `${name.toLowerCase()}.png`))),
  );
  checkGrid(
    hero,
    tiles.map((tile) => takeTile(pixels, width, tile)),
  );
  assert(
    pixels.every((byte) => byte === 0),
    "The startup image contained extra artwork or a heading",
  );
}

async function checkLeadStartup(
  terminal: PiTerminal,
  scenario: string,
  pieces: string[] = [],
): Promise<void> {
  const artwork = /[▀-▟]/u;
  const textAperture = () =>
    terminal.screen.display.some((line) => line.includes("Studio") && artwork.test(line));
  if (scenario === "kitty" || scenario === "iterm2") {
    await terminal.wait(
      () =>
        imagePayloads(terminal, scenario).some((image) =>
          pieces.length > 0 ? image !== startupPng : image === startupPng,
        ),
      `Expected the Studio opening image on ${scenario}`,
      30_000,
    );
    const images = imagePayloads(terminal, scenario);
    assert.equal(images.length, 1, "Studio and its companion grid must use a single graphic");
    assert(images[0] !== undefined);
    if (pieces.length > 0) {
      await checkPiecePixels(images[0], pieces);
    } else {
      assert.equal(images[0], startupPng);
    }

    assert(!textAperture(), "Startup rendered both the text aperture and the image");
    await terminal.send("kept draft");
    await terminal.contains("kept draft");
    if (scenario === "kitty" && pieces.length > 0) {
      await terminal.resize(64, 27);
      await terminal.wait(
        () =>
          imagePayloads(terminal, scenario).includes(startupPng) &&
          terminal.text().includes("kept draft"),
        "A narrow pane should restore the original Studio graphic and retain the draft",
      );
      const offset = terminal.raw.length;
      await terminal.resize(15, 10);
      await terminal.wait(
        () =>
          terminal.screen.display.some((line) => line.trim() === "Studio") &&
          terminal.text().includes("kept draft"),
        "A tiny viewport should retain the draft and show the Studio label",
      );
      assert(
        terminal.raw.subarray(offset).includes("\x1b_Ga=d,"),
        "The tiny layout retained the old Kitty placement",
      );
    }
  } else {
    await terminal.wait(textAperture, `Expected the text aperture for ${scenario}`, 30_000);
    if (pieces.length > 0) {
      const bannerRows = () => {
        const screen = terminal.screen.display;
        const first = screen.findIndex((line) => artwork.test(line));
        const last = screen.findLastIndex((line) => artwork.test(line));
        return { first, rows: screen.slice(first, last + 1) };
      };
      await terminal.wait(
        () => pieces.every((name) => bannerRows().rows.some((line) => line.includes(name))),
        "Missing startup companion",
      );
      const { first: y, rows } = bannerRows();
      const lockup = rows.find((line) => line.includes("Studio") && artwork.test(line));
      assert(lockup !== undefined && y >= 0);
      const hero = {
        x: 0,
        y,
        width: lockup.indexOf("Studio") + "Studio".length,
        height: rows.length,
      };
      checkGrid(
        hero,
        pieces.map((name) => {
          const row = rows.findIndex((line) => line.includes(name));
          return { x: rows[row]?.indexOf(name) ?? -1, y: y + row, width: name.length, height: 1 };
        }),
      );
      for (const name of ["Producer", "Publisher", "Copydesk", "Stagehand"]) {
        assert.equal(
          rows.some((line) => line.includes(name)),
          pieces.includes(name),
          `Startup banner: ${name}`,
        );
      }
    }

    assert(!terminal.raw.includes("\x1b]1337;File=") && !terminal.raw.includes("\x1b_Ga=T,"));
  }

  assert(!terminal.text().includes("Enabled"), "Startup should have no Enabled heading");
}

// The fullscreen TUI transmits the image at its cursor (Kitty C=1) and can later
// redraw it by ID. Xterm reconstructs the text grid; replaying to the latest
// placement recovers the exact origin without inferring it from the captions.
async function captureGraphic(terminal: PiTerminal) {
  const raw = terminal.raw;
  const stream = raw.toString("latin1");
  const payloadStart = stream.lastIndexOf(`;${dashboardPng.slice(0, 128)}`);
  assert(payloadStart >= 0, "The host never transmitted the dashboard");
  const start = stream.lastIndexOf("\x1b_Ga=T,", payloadStart);
  assert(start >= 0, "The dashboard was not a Kitty image");
  let offset = start;
  let chunks = "";
  let placement = start;
  let geometry = "";
  let id: string | undefined;
  while (offset !== -1) {
    const end = stream.indexOf("\x1b\\", offset + 3);
    assert(end >= 0, "Incomplete Kitty command");
    const [controls = "", payload = ""] = stream.slice(offset + 3, end).split(";");
    if (offset === start) {
      id = /(?:^|,)i=(\d+)(?:,|$)/u.exec(controls)?.[1];
      geometry = controls;
      chunks = payload;
    } else if (controls.startsWith("m=") && chunks.length < dashboardPng.length) {
      chunks += payload;
    } else if (controls.startsWith("a=p,") && controls.split(",").includes(`i=${id ?? ""}`)) {
      placement = offset;
      geometry = controls;
    } else if (
      controls.startsWith("a=d,") &&
      (controls.split(",").some((control) => control.toLowerCase() === "d=a") ||
        controls.split(",").includes(`i=${id ?? ""}`))
    ) {
      placement = -1;
    }

    offset = stream.indexOf("\x1b_G", end + 2);
  }
  assert(placement >= 0, "The dashboard placement was removed before capture");
  assert(id !== undefined && geometry.split(",").includes("C=1"));
  const widthCells = Number(/(?:^|,)c=(\d+)(?:,|$)/u.exec(geometry)?.[1]);
  const heightCells = Number(/(?:^|,)r=(\d+)(?:,|$)/u.exec(geometry)?.[1]);
  assert(widthCells > 0 && heightCells > 0);
  const png = Buffer.from(chunks, "base64");
  assert.deepEqual(png, dashboard, "The transmitted image must match the linked file");
  const replay = new TerminalScreen(columns, rows);
  try {
    await replay.feed(raw.subarray(0, placement));
    const { x, y } = replay.cursor;
    const theme = terminal.screen.captureTheme();
    const base = PhotonImage.new_from_byteslice(await terminal.screen.png(captureStyle, theme));
    const graphic = PhotonImage.new_from_byteslice(png);
    try {
      const width = widthCells * cellWidth;
      const height = heightCells * cellHeight;
      const prior = terminal.screen.display.findIndex((line) => line.includes(before));
      const next = terminal.screen.display.findIndex((line) => line.includes(after));
      assert(
        prior >= 0 && prior < y && y + Math.ceil(height / cellHeight) <= next,
        `Image at ${String(x)},${String(y)} falls outside the surrounding text\n${terminal.text()}`,
      );
      assert(x * cellWidth + width <= base.get_width());
      const scaled = resize(graphic, width, height, SamplingFilter.Lanczos3);
      try {
        watermark(base, scaled, BigInt(x * cellWidth), BigInt(y * cellHeight));
      } finally {
        scaled.free();
      }
      await writeFile(join(output, "local-markdown-image.png"), base.get_bytes());
      await writeJson(join(output, "local-markdown-image.theme.json"), theme);
    } finally {
      graphic.free();
      base.free();
    }
  } finally {
    replay.dispose();
  }
}

const entry = z.object({
  message: z
    .object({ role: z.string(), toolCallId: z.string().optional(), content: z.unknown() })
    .optional(),
});
const home = await temporary("studio-md-image-");
let readCalls = 0;
let modelRead = false;
let previewGuidanceExpected = true;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const messages = completionSchema.parse(await request.json()).messages;
    assert.equal(
      messages.some(
        (message) =>
          message.role === "system" &&
          messageText(message).includes("display the local image with the file-read tool first"),
      ),
      previewGuidanceExpected,
      "Attachment preview guidance must match the terminal’s ability to display the image",
    );
    const last = messages.at(-1);
    if (last?.role === "user" && messageText(last) === "Check the preview settings.") {
      return complete({ role: "assistant", content: "Preview settings checked." });
    }

    if (last?.role === "tool") {
      assert.equal(last.content, markdown);
      modelRead = true;
      return complete({ role: "assistant", content: "Report ready." });
    }

    return complete(
      tool("read", { path: file }, `read-report-${String(++readCalls)}`),
      "tiny",
      "tool_calls",
    );
  },
});
try {
  await mkdir(output, { recursive: true });
  const { project, agent, env } = await sageFixture(home);
  assert(server.port !== undefined);
  await writeJson(join(agent, "models.json"), {
    providers: {
      fixture: {
        baseUrl: `http://127.0.0.1:${String(server.port)}/v1`,
        api: "openai-completions",
        apiKey: "fixture",
        models: [{ id: "tiny", contextWindow: 32768, maxTokens: 2048 }],
      },
    },
  });
  await mkdir(join(project, "reports/assets"), { recursive: true });
  await copyFile(imageFile, join(project, "reports/assets/dashboard.png"));
  await writeFile(join(project, file), markdown);
  const session = (
    await seedSession(
      `
import { SessionManager } from "@earendil-works/pi-coding-agent";
const s = SessionManager.create(process.argv[1]);
s.appendMessage({role:"user",content:"Open the release review.",timestamp:Date.now()});
s.appendMessage({role:"assistant",content:[{type:"text",text:"Ready for review."}],api:"openai-completions",provider:"fixture",model:"tiny",usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:"stop",timestamp:Date.now()});
console.log(s.getSessionFile());`,
      env,
      [project],
    )
  ).trim();
  const settingsPath = join(agent, "settings.json");
  const settings = z
    .looseObject({ terminal: z.looseObject({}).optional() })
    .parse(await readJson(settingsPath));
  for (const scenario of ["kitty", "iterm2", "none", "disabled"]) {
    previewGuidanceExpected = scenario === "kitty" || scenario === "iterm2";
    const protocol = scenario === "disabled" ? "kitty" : scenario;
    if (scenario === "iterm2" || scenario === "disabled") {
      await writeJson(settingsPath, {
        ...settings,
        terminal: {
          ...settings.terminal,
          showImages: scenario !== "disabled",
          imageWidthCells: 36,
        },
      });
    }

    const terminalOptions = {
      project,
      env: { ...env, PI_IMAGE_PROTOCOL: protocol },
      mode: protocol === "kitty" ? "fullscreen" : "regular",
      columns,
      rows,
      output,
    };
    const enabled = { enabled: true };
    const all = {
      runtime: enabled,
      integrations: { publisher: enabled, neovim: enabled, zellij: enabled, worktrees: enabled },
    };
    const pair = { integrations: { publisher: enabled, neovim: enabled, zellij: enabled } };
    const single = { integrations: { worktrees: enabled } };
    const startup =
      scenario === "iterm2"
        ? { config: pair, pieces: ["Publisher", "Copydesk"] }
        : scenario === "disabled"
          ? { config: single, pieces: ["Stagehand"] }
          : { config: all, pieces: ["Producer", "Publisher", "Copydesk", "Stagehand"] };
    const enabledConfig = join(home, "startup-pieces.json");
    await writeJson(enabledConfig, startup.config);
    const fresh = new PiTerminal({
      ...terminalOptions,
      env: { ...terminalOptions.env, STUDIO_CONFIG: enabledConfig },
    });
    try {
      await checkLeadStartup(fresh, scenario, startup.pieces);
    } finally {
      await fresh.close();
    }
    if (scenario === "kitty") {
      for (const config of [
        {},
        { display: { startup: "studio-only" }, integrations: { publisher: enabled } },
      ]) {
        const configPath = join(home, "startup-studio-only.json");
        await writeJson(configPath, config);
        const compact = new PiTerminal({
          ...terminalOptions,
          env: { ...terminalOptions.env, STUDIO_CONFIG: configPath },
        });
        try {
          await checkLeadStartup(compact, scenario);
        } finally {
          await compact.close();
        }
      }
    }

    // Replay the same original read and keep each settings probe out of later transcripts.
    const replay = scenario === "kitty" ? session : join(home, `${scenario}.jsonl`);
    if (replay !== session) {
      await copyFile(session, replay);
    }

    const terminal = new PiTerminal({ ...terminalOptions, session: replay });
    try {
      if (scenario === "kitty") {
        await terminal.contains("Ready for review.");
        await terminal.send("Read the release report.\r");
      }

      await terminal.contains("Report ready.");
      // A completed live turn also confirms a replay has bound its editor shortcuts.
      if (scenario !== "kitty") {
        await terminal.send("Check the preview settings.\r");
        await terminal.contains("Preview settings checked.");
      }

      await terminal.send("\x0f");
      await terminal.contains(missing);
      if (scenario === "kitty") {
        await terminal.wait(
          () => imagePayloads(terminal, "kitty").includes(dashboardPng),
          "Expected the dashboard in native Kitty graphics",
        );
        await captureGraphic(terminal);
      } else if (scenario === "iterm2") {
        await terminal.wait(
          () => terminal.raw.includes(`;width=36;height=auto:${dashboardPng}\x07`),
          "Expected native iTerm2 graphics",
        );
      } else {
        await terminal.contains(alt);
        assert(!terminal.raw.includes("\x1b]1337;File=") && !terminal.raw.includes("\x1b_Ga=T"));
        if (scenario === "none") {
          await terminal.screen.writePng(join(output, "markdown-image-fallback.png"), captureStyle);
        }
      }
    } finally {
      await terminal.close();
    }
  }
  // A retained relative read after /cd must use its original assets, even when the same
  // Markdown and image filenames exist in both projects. A fresh read uses the new cwd.
  previewGuidanceExpected = true;
  await writeJson(settingsPath, settings);
  const destination = join(home, "second-project");
  await mkdir(join(destination, "reports/assets"), { recursive: true });
  await writeFile(join(destination, file), markdown);
  const pixel = new PhotonImage(new Uint8Array([45, 66, 55, 255]), 1, 1);
  const changedImage = Buffer.from(pixel.get_bytes());
  pixel.free();
  await writeFile(join(destination, "reports/assets/dashboard.png"), changedImage);
  const changedPayload = changedImage.toString("base64");
  const legacy = join(home, "legacy-continuation.jsonl");
  const replayOptions = {
    env: { ...env, PI_IMAGE_PROTOCOL: "iterm2" },
    mode: "regular",
    output,
    columns,
    rows,
  };
  const switched = new PiTerminal({ ...replayOptions, project, session });
  try {
    await switched.contains("Report ready.");
    await switched.send("\x0f");
    await switched.wait(
      () => switched.raw.includes(dashboardPng),
      "The original read must be expanded before /cd",
    );
    const previousBytes = switched.raw.length;
    const destinationOutput = () => switched.raw.subarray(previousBytes);
    await switched.send("/cd ../second-project\r");
    await switched.contains("~/second-project");
    await switched.wait(
      () =>
        destinationOutput().includes(dashboardPng) || destinationOutput().includes(changedPayload),
      "The expanded retained read did not display its image after /cd",
    );
    assert(
      destinationOutput().includes(dashboardPng) && !destinationOutput().includes(changedPayload),
      "Retained read displayed an image from the new cwd",
    );
    await switched.screen.writePng(
      join(output, "retained-read-directory-switch.png"),
      captureStyle,
    );
    await seedSession(
      `
import { SessionManager } from "@earendil-works/pi-coding-agent";
const [directory, legacy] = process.argv.slice(1);
const [fork] = await SessionManager.list(directory);
const manager = SessionManager.open(fork.path);
const entries = manager.getEntries().map(({studioReadCwd, ...entry}) => entry);
await Bun.write(legacy, [manager.getHeader(),...entries].map(e=>JSON.stringify(e)).join("\\n")+"\\n");`,
      env,
      [destination, legacy],
    );
    await switched.send("Read the release report.\r");
    await switched.wait(
      () => switched.raw.includes(changedPayload),
      "A fresh read did not display the destination image",
    );
  } finally {
    await switched.close();
  }
  const old = new PiTerminal({ ...replayOptions, project: destination, session: legacy });
  try {
    await old.contains("Report ready.");
    await old.send("Check the preview settings.\r");
    await old.contains("Preview settings checked.");
    await old.send("\x0f");
    await old.contains(alt);
    await old.pump(250);
    for (const image of imagePayloads(old, "iterm2")) {
      assert.equal(
        image,
        startupPng,
        "Legacy read displayed an image despite an unknown original cwd",
      );
    }
  } finally {
    await old.close();
  }
  assert(modelRead);
  const saved = (await readFile(session, "utf8"))
    .trimEnd()
    .split("\n")
    .map((line) => entry.parse(JSON.parse(line)).message)
    .find((message) => message?.role === "toolResult" && message.toolCallId === "read-report-1");
  assert.deepEqual(saved?.content, [{ type: "text", text: markdown }]);
  console.log(
    "Native Studio displayed its right-hand companion grid in Kitty, iTerm2 and text, and displayed document-relative images with the original provider and transcript Markdown.",
  );
} finally {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
