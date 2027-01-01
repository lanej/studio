import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { inflateSync } from "node:zlib";
import { NativePty } from "./native-pty.ts";
import {
  ProcessTerminal,
  setCellDimensions,
  TuiAltScreen,
  ScrollView,
  getCapabilities,
  setCapabilities,
} from "@earendil-works/pi-tui";
import { ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import {
  loadThemeFromPath,
  setThemeInstance,
} from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { fileURLToPath } from "node:url";
import { mermaidDefinition, rasterPreviews, type RasterPreview } from "../diagram/mermaid-tool.ts";
import { MermaidPanView } from "../diagram/mermaid-pan.ts";
import { defaultPaneKeybindings } from "../components/pane-keybindings.ts";
import { loadConfig } from "../config.ts";
import { PhotonImage, resize, SamplingFilter, crop, watermark } from "@silvia-odwyer/photon-node";
import { TerminalScreen } from "./terminal-screen.ts";
import { sageCaptureTheme } from "./capture-theme.ts";
import { ZellijPty } from "./zellij-pty.ts";
import { renderMermaidArtifact } from "../diagram/mermaid-artifact.ts";
import {
  alternateFlowchart,
  diagramBounds,
  chooseDiagram,
  readablePlacement,
} from "../diagram/mermaid-layout.ts";

const source = `flowchart TD
 A[FILE HINT] --> B{Validate format?}
 B -->|Image| C{Identify subject?}
 B -->|PDF| D[Refine document type]
 C -->|Photo| E[Screen identifiers]
 C -->|Mixed| F[Screen isolated crops]
 E --> G{Screening complete?}
 F --> G
 G -->|Yes| H[Assess damage]
 G -->|No| I[Keep for review]
 classDef probe color:#D58DB5;
 class A probe;
`;

async function fixture(root: string) {
  const sources = [source, alternateFlowchart(source)];
  const previews = await Promise.all(
    sources.map(async (input) => {
      assert(input !== undefined);
      const artifact = await renderMermaidArtifact(root, input);
      assert(artifact.status === "rendered", JSON.stringify(artifact));
      const bounds = diagramBounds(await readFile(artifact.svgPath, "utf8"));
      assert(bounds);
      const png = await readFile(artifact.pngPath);
      if (bounds.width > 784 && bounds.width <= 3000 && bounds.height < 1000) {
        assert(
          png.readUInt32BE(16) >= bounds.width * 0.95,
          "wide diagram retains native label resolution",
        );
      }

      return { ...bounds, artifact, data: png.toString("base64") };
    }),
  );
  const first = previews[0];
  assert(first);
  const result = {
    content: [{ type: "image" as const, mimeType: "image/png", data: first.data }],
    details: { ...first.artifact, previews },
    isError: false,
  };
  await writeFile(join(root, "fixture.json"), JSON.stringify(result));
  return rasterPreviews(previews);
}

async function pane(path: string) {
  const result = z
    .object({
      content: z.array(
        z.object({ type: z.literal("image"), mimeType: z.literal("image/png"), data: z.string() }),
      ),
      details: z.unknown(),
      isError: z.boolean(),
    })
    .parse(await Bun.file(path).json());
  const config = await loadConfig();
  const ratio = config.display.mermaid.min_label_cell_ratio;
  const terminal = new ProcessTerminal();
  const ui = new TuiAltScreen(terminal);
  const theme = loadThemeFromPath(
    fileURLToPath(new URL("../resources/sage-midnight.json", import.meta.url)),
    "256color",
  );
  setThemeInstance(theme);
  setCapabilities({ ...getCapabilities(), images: "kitty", hyperlinks: true });
  setCellDimensions({ widthPx: 10, heightPx: 20 });
  const component = new ToolExecutionComponent(
    "render_mermaid",
    "fixture",
    { title: "Attachment routing decision tree", source },
    {},
    mermaidDefinition(undefined, () => ratio),
    ui,
    process.cwd(),
  );
  component.updateResult(result);
  const inline = new ScrollView(component, { follow: "none" });
  ui.setLayoutRoot(inline);
  const stored = z
    .object({
      previews: z.array(
        z.object({
          width: z.number(),
          height: z.number(),
          fontSize: z.number(),
          data: z.string(),
          artifact: z.object({
            status: z.literal("rendered"),
            sourcePath: z.string(),
            svgPath: z.string(),
            pngPath: z.string(),
          }),
        }),
      ),
    })
    .parse(result.details);
  const variant = rasterPreviews(stored.previews)[0];
  assert(variant);
  let pan: MermaidPanView | undefined;
  ui.addInputListener((input) => {
    if (!pan && input === "p") {
      const close = () => {
        pan?.dispose();
        pan = undefined;
        ui.setLayoutRoot(inline);
        ui.requestRender();
      };
      pan = new MermaidPanView(
        variant,
        "Inspect routing",
        variant.artifact.svgPath,
        ratio,
        defaultPaneKeybindings.diagram,
        theme,
        () => terminal.rows,
        () => {
          ui.requestRender();
        },
        close,
      );
      ui.setLayoutRoot(pan);
      ui.requestRender();
      return { consume: true };
    }

    if (pan) {
      pan.handleInput(input);
      return { consume: true };
    }

    return undefined;
  });
  ui.start();
  ui.renderNow();
}

function kittyControls(frame: string): string[] {
  return frame
    .split("\x1b_G")
    .slice(1)
    .map((command) => command.split("\x1b\\")[0]?.split(";")[0] ?? "");
}

/** Independently measure the accent-colored capital letters in the actual placed raster. */
function inkHeight(image: PhotonImage): number {
  const pixels = image.get_raw_pixels();
  let band = 0;
  let tallest = 0;
  for (let y = 0; y < image.get_height(); y++) {
    let hasInk = false;
    for (let x = 0; x < image.get_width(); x++) {
      const i = (y * image.get_width() + x) * 4;
      const r = pixels[i] ?? 0;
      const g = pixels[i + 1] ?? 0;
      const b = pixels[i + 2] ?? 0;
      if (Math.abs(r - 213) <= 15 && Math.abs(g - 141) <= 15 && Math.abs(b - 181) <= 15) {
        hasInk = true;
        break;
      }
    }
    band = hasInk ? band + 1 : 0;
    tallest = Math.max(tallest, band);
  }
  return tallest;
}

function verifyPlacedLabel(
  variant: RasterPreview,
  placed: PhotonImage,
  minimum: number,
  clipped = false,
) {
  // For a vertically cropped upload, the height of the tile is NOT the
  // height of the diagram. Compare its actual ink to the full-size source
  // reprojected at the observed width; do not mistake cropping for scaling.
  const fullHeight =
    Math.floor((placed.get_width() * variant.pixelHeight) / variant.pixelWidth / 20) * 20;
  const label =
    variant.fontSize *
    Math.min(
      placed.get_width() / variant.width,
      (clipped ? fullHeight : placed.get_height()) / variant.height,
    );
  assert(
    label + 0.01 >= minimum,
    `placed label ${label.toFixed(2)}px below ${minimum.toFixed(2)}px`,
  );
  const ink = inkHeight(placed);
  // Capital letters occupy about 70% of their em. Verify actual colored pixels
  // independently of SVG metadata, allowing anti-aliasing at their edges.
  assert(
    ink >= Math.floor(minimum * 0.6) && ink <= Math.ceil(label * 0.9) + 2,
    `probe ink ${String(ink)}px for ${minimum.toFixed(2)}px minimum; nominal em ${label.toFixed(2)}px`,
  );
  if (clipped) {
    const full = PhotonImage.new_from_byteslice(Buffer.from(variant.data, "base64"));
    const projected = resize(full, placed.get_width(), fullHeight, SamplingFilter.Lanczos3);
    try {
      const referenceInk = inkHeight(projected);
      assert(
        Math.abs(ink - referenceInk) <= 1,
        `cropped label distorted: actual ink ${String(ink)}px, full-size reference ${String(referenceInk)}px`,
      );
    } finally {
      projected.free();
      full.free();
    }
  }

  return `label em >= ${label.toFixed(2)}px; measured capital ink ${String(ink)}px${clipped ? " (vertical crop)" : ""}`;
}

function verifyLabel(
  variant: RasterPreview,
  displayWidth: number,
  displayHeight: number,
  minimum: number,
) {
  const source = PhotonImage.new_from_byteslice(Buffer.from(variant.data, "base64"));
  const actual = resize(source, displayWidth, displayHeight, SamplingFilter.Lanczos3);
  try {
    return verifyPlacedLabel(variant, actual, minimum);
  } finally {
    actual.free();
    source.free();
  }
}

/** Zellij scales the image itself and forwards raw RGBA, optionally zlib-compressed.
 * Decode the exact host upload addressed by the placement, not the original PNG. */
function zellijRaster(output: Buffer, imageId: string): PhotonImage {
  let header: string | undefined;
  let chunks: string[] = [];
  for (const command of output.toString("latin1").split("\x1b_G").slice(1)) {
    const end = command.indexOf("\x1b\\");
    if (end < 0) {
      continue;
    }

    const [control = "", payload = ""] = command.slice(0, end).split(";");
    if (control.startsWith("a=t,")) {
      header = control.split(",").includes(`i=${imageId}`) ? control : undefined;
      chunks = [];
    }

    if (header === undefined) {
      continue;
    }

    chunks.push(payload);
    if (control.split(",").includes("m=1")) {
      continue;
    }

    assert(header.includes("f=32,") && header.includes("t=d,"), header);
    const width = Number(/(?:^|,)s=(\d+)/u.exec(header)?.[1]);
    const height = Number(/(?:^|,)v=(\d+)/u.exec(header)?.[1]);
    const encoded = Buffer.from(chunks.join(""), "base64");
    const pixels = header.includes("o=z,") ? inflateSync(encoded) : encoded;
    assert.equal(pixels.length, width * height * 4, header);
    return new PhotonImage(pixels, width, height);
  }
  throw new Error(`Missing Zellij RGBA transmission for Kitty image ${imageId}`);
}

async function screenshot(
  raw: Buffer,
  columns: number,
  path: string,
  variant?: { data: string },
  width?: number,
  rows?: number,
  sourceY = 0,
  sourceHeight?: number,
) {
  const screen = new TerminalScreen(columns, 32, sageCaptureTheme);
  try {
    const start = raw.indexOf("\x1b_Ga=T,");
    if (variant && width !== undefined && rows !== undefined && start >= 0) {
      await screen.feed(raw.subarray(0, start));
      const cursor = screen.cursor;
      await screen.feed(raw.subarray(start));
      const base = PhotonImage.new_from_byteslice(
        await screen.png({ cellWidth: 10, cellHeight: 20 }),
      );
      const source = PhotonImage.new_from_byteslice(Buffer.from(variant.data, "base64"));
      const tile = crop(
        source,
        0,
        sourceY,
        source.get_width(),
        Math.min(source.get_height(), sourceY + (sourceHeight ?? source.get_height())),
      );
      const scaled = resize(tile, width * 10, rows * 20, SamplingFilter.Lanczos3);
      try {
        watermark(base, scaled, BigInt(cursor.x * 10), BigInt(cursor.y * 20));
        await writeFile(path, base.get_bytes());
      } finally {
        scaled.free();
        tile.free();
        source.free();
        base.free();
      }
    } else {
      await screen.feed(raw);
      await screen.writePng(path, { cellWidth: 10, cellHeight: 20 });
    }
  } finally {
    screen.dispose();
  }
}

async function direct() {
  const home = await mkdtemp(join(tmpdir(), "mermaid-viewport-direct-"));
  try {
    const variants = await fixture(home);
    for (const ratio of [undefined, 1.1]) {
      const config = join(home, "config.toml");
      await writeFile(
        config,
        ratio === undefined ? "" : `[display.mermaid]\nmin_label_cell_ratio = ${String(ratio)}\n`,
      );
      const effective = ratio ?? 0.9;
      const pty = new NativePty(
        [process.execPath, import.meta.path, "--pane", join(home, "fixture.json")],
        {
          columns: 200,
          rows: 32,
          env: {
            ...process.env,
            STUDIO_CONFIG: config,
            PI_IMAGE_PROTOCOL: "kitty",
            TERM: "xterm-256color",
          },
        },
      );
      try {
        for (const [index, columns] of [200, 80, 25, 200].entries()) {
          const offset = index === 0 ? 0 : pty.raw.length;
          if (index !== 0) {
            pty.resize(columns, 32);
          }

          await pty.pump(1200);
          const frame = pty.raw.subarray(offset).toString();
          const output = process.env["MERMAID_VIEWPORT_CAPTURE"];
          if (output !== undefined) {
            await writeFile(`${output}-${String(effective)}-${String(index)}.ansi`, frame);
          }

          const expected = chooseDiagram(variants, {
            widthPx: (columns - 4) * 10,
            heightPx: 26 * 20,
            cellWidthPx: 10,
            cellHeightPx: 20,
            minLabelCellRatio: effective,
          });
          if (expected !== undefined) {
            const controls = kittyControls(frame);
            const placement = controls.find(
              (control) => /(?:^|,)c=\d+/u.test(control) && /(?:^|,)r=\d+/u.test(control),
            );
            assert(placement !== undefined, controls.join("\n"));
            const width = Number(/(?:^|,)c=(\d+)/u.exec(placement)?.[1]);
            const rows = Number(/(?:^|,)r=(\d+)/u.exec(placement)?.[1]);
            const y = Number(/(?:^|,)y=(\d+)/u.exec(placement)?.[1] ?? 0);
            const h = Number(
              /(?:^|,)h=(\d+)/u.exec(placement)?.[1] ?? expected.variant.pixelHeight,
            );
            assert(
              frame.includes(expected.variant.data.slice(0, 100)),
              "transmit the chosen orientation",
            );
            assert.equal(width, expected.columns);
            const measuredHeight = Math.floor((rows * 20 * expected.variant.pixelHeight) / h);
            // Source crop rounding may remove a fraction of a pixel; use the exact
            // observed width and the full-height conservative lower bound.
            const height = Math.min(
              measuredHeight + 1,
              Math.floor(
                (width * 10 * expected.variant.pixelHeight) / expected.variant.pixelWidth / 20,
              ) * 20,
            );
            console.log(
              `${String(effective)} ratio, ${String(columns)} columns: ${expected.variant.artifact.sourcePath === variants[0]?.artifact.sourcePath ? "TD" : "LR"}, ${verifyLabel(expected.variant, width * 10, height, effective * 20)}`,
            );
            if (output !== undefined && ratio === undefined && index < 2) {
              await screenshot(
                pty.raw.subarray(offset),
                columns,
                `${output}-${String(columns)}.png`,
                expected.variant,
                width,
                rows,
                y,
                h,
              );
            }
          } else {
            assert.match(frame, /no readable/u);
            assert(!kittyControls(frame).some((control) => /(?:^|,)c=\d+/u.test(control)));
            console.log(
              `${String(effective)} ratio, ${String(columns)} columns: readable-link fallback`,
            );
            if (columns === 25) {
              if (output !== undefined && ratio === undefined) {
                await screenshot(pty.raw.subarray(offset), columns, `${output}-25.png`);
              }

              pty.send("p");
              await pty.pump(1200);
              const pan = pty.raw.toString();
              assert.match(pan, /Inspect routing/u);
              assert.match(pan, /(?:Columns |C)1–/u);
              const before = pty.raw.length;
              pty.send("\x1b[C");
              await pty.pump(1200);
              assert.match(pty.raw.subarray(before).toString(), /(?:Columns |C)(?!1–)\d+–/u);
              if (output !== undefined && ratio === undefined) {
                const captureOffset = pty.raw.length;
                pty.send("\x1b[C");
                await pty.pump(600);
                const raw = pty.raw.subarray(captureOffset);
                const commands = raw.toString("latin1").split("\x1b_G").slice(1);
                let payload = "";
                let shape: string | undefined;
                for (const command of commands) {
                  const end = command.indexOf("\x1b\\");
                  if (end < 0) {
                    continue;
                  }

                  const [control = "", data = ""] = command.slice(0, end).split(";");
                  if (control.startsWith("a=T,f=100,")) {
                    shape = control;
                    payload = data;
                  } else if (shape !== undefined && control.startsWith("m=")) {
                    payload += data;
                  }

                  if (shape !== undefined && !control.includes("m=1")) {
                    break;
                  }
                }
                assert(shape !== undefined);
                const tileColumns = Number(/(?:^|,)c=(\d+)/u.exec(shape)?.[1]);
                const tileRows = Number(/(?:^|,)r=(\d+)/u.exec(shape)?.[1]);
                await screenshot(
                  raw,
                  columns,
                  `${output}-pan.png`,
                  { data: payload },
                  tileColumns,
                  tileRows,
                );
              }

              pty.send("\x1b");
              await pty.pump(500);
              console.log("Panned horizontally at minimum scale and returned to conversation.");
            }
          }
        }
      } finally {
        await pty.close();
      }
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function run() {
  const binary = Bun.which("zellij");
  assert(binary !== null, "Zellij required");
  assert(Bun.which("mmdc") !== null, "Mermaid CLI required");
  const home = await mkdtemp(join(tmpdir(), "mermaid-viewport-"));
  try {
    const variants = await fixture(home);
    await mkdir(join(home, ".config/zellij"), { recursive: true });
    await mkdir(join(home, "run"), { mode: 0o700 });
    await writeFile(
      join(home, ".config/zellij/config.kdl"),
      'default_shell "/bin/sh"\nshow_startup_tips false\ndefault_layout "compact"\npane_frames false\n',
    );
    const pty = new ZellijPty(
      binary,
      {
        HOME: home,
        PATH: process.env["PATH"],
        SHELL: "/bin/sh",
        TERM: "xterm-256color",
        LANG: "C.UTF-8",
        PS1: "preview-ready> ",
        PI_IMAGE_PROTOCOL: "kitty",
        XDG_RUNTIME_DIR: join(home, "run"),
        ZELLIJ_SOCKET_DIR: join(home, "run"),
      },
      "mermaid-viewport",
      200,
    );
    try {
      await pty.until("Kitty graphics query", () => pty.output.includes("\x1b_Ga=q,i=31,"));
      await pty.send(
        "\x1b[4;640;2000t\x1b[6;20;10t\x1b_Gi=31;OK\x1b\\\x1b_Gi=32;OK\x1b\\\x1b[?62;4c",
      );
      await pty.until(
        "shell prompt or welcome",
        () => pty.output.includes("preview-ready>") || pty.output.includes("Welcome to Zellij"),
      );
      await pty.pty.pump(500);
      if (pty.output.includes("Welcome to Zellij")) {
        await pty.send("\x03");
      }

      const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
      await pty.send(
        `exec ${quote(process.execPath)} ${quote(import.meta.path)} --pane ${quote(join(home, "fixture.json"))}\r`,
      );
      const widths = [200, 80, 25, 200];
      for (const [index, columns] of widths.entries()) {
        const offset = index === 0 ? 0 : pty.output.length;
        if (index !== 0) {
          await pty.resize(columns);
        }

        const expected = chooseDiagram(variants, {
          widthPx: (columns - 4) * 10,
          heightPx: 25 * 20,
          cellWidthPx: 10,
          cellHeightPx: 20,
        });
        const visible = () => pty.output.subarray(offset).toString();
        if (expected !== undefined) {
          // Zellij can briefly redraw the old image cropped to the new pane
          // before Indie emits a new raster. Wait for the new expected width.
          const placement = await pty.until(`readable preview at ${String(columns)} columns`, () =>
            [...visible().matchAll(/_Ga=p,q=2,i=(\d+),p=\d+,x=0,y=(\d+),w=(\d+),h=(\d+),/gu)].find(
              (candidate) => Number(candidate[3]) === expected.columns * 10,
            ),
          );
          const imageId = placement?.[1];
          assert(imageId !== undefined);
          const actual = zellijRaster(pty.output, imageId);
          try {
            assert.equal(
              Number(placement?.[3]),
              actual.get_width(),
              "Zellij must not clip the width",
            );
            assert.equal(actual.get_width(), expected.columns * 10);
            assert(Number(placement?.[2]) + Number(placement?.[4]) <= actual.get_height());
            if (expected.fits) {
              assert.equal(
                Number(placement?.[4]),
                actual.get_height(),
                "fitting preview must not be clipped",
              );
            }

            console.log(
              `${String(columns)} columns: live Zellij ${expected.variant.artifact.sourcePath === variants[0]?.artifact.sourcePath ? "TD" : "LR"}; ${verifyPlacedLabel(expected.variant, actual, 18, !expected.fits)}`,
            );
          } finally {
            actual.free();
          }
        } else {
          await pty.until("full-size link fallback", () => visible().includes("no readable"));
          // Ignore transient redraws of the previous preview during resize.
          const fallbackOffset = pty.output.length;
          await pty.pty.pump(400);
          assert.doesNotMatch(
            pty.output.subarray(fallbackOffset).toString(),
            /_Ga=p,q=2,i=\d+,p=\d+,x=0,y=\d+,w=\d+,h=\d+,/u,
          );
          console.log(`${String(columns)} columns: readable-link fallback`);
          const panOffset = pty.output.length;
          await pty.send("p");
          const panPattern = /_Ga=p,q=2,i=(\d+),p=\d+,x=0,y=\d+,w=(\d+),h=(\d+),/u;
          const panPlacement = await pty.until(
            "pannable diagram",
            () =>
              pty.output.subarray(panOffset).includes("Inspect routing") &&
              panPattern.exec(pty.output.subarray(panOffset).toString()),
          );
          assert(panPlacement !== false && panPlacement !== null && Number(panPlacement[2]) > 0);
          const firstId = panPlacement[1];
          const moveOffset = pty.output.length;
          await pty.send("\x1b[C");
          const moved = await pty.until("horizontal movement", () => {
            const candidate = panPattern.exec(pty.output.subarray(moveOffset).toString());
            return candidate !== null && candidate[1] !== firstId ? candidate : null;
          });
          assert(
            moved !== null && moved[1] !== firstId && moved[2] === panPlacement[2],
            "pan moves the tile without rescaling it",
          );
          // The probe is centered in the TD canvas; the second horizontal
          // move brings it into the narrow viewport without rescaling.
          const secondOffset = pty.output.length;
          await pty.send("\x1b[C");
          const centered = await pty.until("centered pan tile", () => {
            const candidate = panPattern.exec(pty.output.subarray(secondOffset).toString());
            return candidate !== null && candidate[1] !== moved[1] ? candidate : null;
          });
          const centerId = centered?.[1];
          assert(centerId !== undefined);
          const tile = zellijRaster(pty.output, centerId);
          const variant = variants[0];
          assert(variant);
          const full = readablePlacement(variant, {
            widthPx: (columns - 2) * 10,
            heightPx: 25 * 20,
            cellWidthPx: 10,
            cellHeightPx: 20,
          });
          assert(full);
          const source = PhotonImage.new_from_byteslice(Buffer.from(variant.data, "base64"));
          const projected = resize(
            source,
            full.columns * 10,
            full.rows * 20,
            SamplingFilter.Lanczos3,
          );
          try {
            const referenceInk = inkHeight(projected);
            const ink = inkHeight(tile);
            assert(
              referenceInk >= 10 && Math.abs(ink - referenceInk) <= 1,
              `pan label distorted: actual ink ${String(ink)}px, reference ${String(referenceInk)}px`,
            );
            console.log(
              `25 columns: live Zellij pan; label em >= ${full.labelPx.toFixed(2)}px; measured capital ink ${String(ink)}px`,
            );
          } finally {
            tile.free();
            source.free();
            projected.free();
          }
          const dismissOffset = pty.output.length;
          await pty.send("\x1b");
          await pty.until("returned to transcript", () =>
            pty.output.subarray(dismissOffset).includes("no readable"),
          );
          console.log("Live Zellij: horizontal pan and dismissal passed.");
        }
      }
    } finally {
      const output = process.env["MERMAID_VIEWPORT_CAPTURE"];
      if (output !== undefined) {
        await writeFile(output, pty.output);
      }

      await pty.terminate();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const path = process.argv[3];
if (process.argv[2] === "--pane" && path !== undefined) {
  await pane(path);
} else if (process.argv[2] === "--direct") {
  await direct();
} else {
  await run();
}
