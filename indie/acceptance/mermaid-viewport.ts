import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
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
import { mermaidDefinition } from "../diagram/mermaid-tool.ts";
import { ZellijPty } from "./zellij-pty.ts";
import { renderMermaidArtifact } from "../diagram/mermaid-artifact.ts";
import { alternateFlowchart, diagramBounds, chooseDiagram } from "../diagram/mermaid-layout.ts";

const source = `flowchart TD
 A[Filename hint] --> B{Validate format?}
 B -->|Image| C{Identify subject?}
 B -->|PDF| D[Refine document type]
 C -->|Photo| E[Screen identifiers]
 C -->|Mixed| F[Screen isolated crops]
 E --> G{Screening complete?}
 F --> G
 G -->|Yes| H[Assess damage]
 G -->|No| I[Keep for review]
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
        assert(png.readUInt32BE(16) >= bounds.width * 0.95, "wide diagram retains native label resolution");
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
  return previews;
}

async function pane(path: string) {
  const result = z
    .object({
      content: z.array(z.object({ type: z.literal("image"), mimeType: z.literal("image/png"), data: z.string() })),
      details: z.unknown(),
      isError: z.boolean(),
    })
    .parse(await Bun.file(path).json());
  const terminal = new ProcessTerminal();
  const ui = new TuiAltScreen(terminal);
  setThemeInstance(
    loadThemeFromPath(fileURLToPath(new URL("../resources/sage-midnight.json", import.meta.url)), "256color"),
  );
  setCapabilities({ ...getCapabilities(), images: "kitty", hyperlinks: true });
  setCellDimensions({ widthPx: 10, heightPx: 20 });
  const component = new ToolExecutionComponent(
    "render_mermaid",
    "fixture",
    { title: "Attachment routing decision tree", source },
    {},
    mermaidDefinition(),
    ui,
    process.cwd(),
  );
  component.updateResult(result);
  ui.setLayoutRoot(new ScrollView(component, { follow: "none" }));
  ui.start();
  ui.renderNow();
}

function kittyControls(frame: string): string[] {
  return frame
    .split("\x1b_G")
    .slice(1)
    .map((command) => command.split("\x1b\\")[0]?.split(";")[0] ?? "");
}
async function direct() {
  const home = await mkdtemp(join(tmpdir(), "mermaid-viewport-direct-"));
  try {
    const variants = await fixture(home);
    const pty = new NativePty([process.execPath, import.meta.path, "--pane", join(home, "fixture.json")], {
      columns: 200,
      rows: 32,
      env: { ...process.env, PI_IMAGE_PROTOCOL: "kitty", TERM: "xterm-256color" },
    });
    try {
      for (const [index, columns] of [200, 80, 25, 200].entries()) {
        const offset = index === 0 ? 0 : pty.raw.length;
        if (index !== 0) pty.resize(columns, 32);
        await pty.pump(1200);
        const frame = pty.raw.subarray(offset).toString();
        const output = process.env["MERMAID_VIEWPORT_CAPTURE"];
        if (output !== undefined) await writeFile(`${output}-${String(index)}.ansi`, frame);
        const expected = chooseDiagram(variants, { widthPx: (columns - 4) * 10, heightPx: 26 * 20, cellHeightPx: 20 });
        if (expected !== undefined) {
          const controls = kittyControls(frame);
          const placement = controls.find((control) => /(?:^|,)c=\d+/u.test(control) && /(?:^|,)r=\d+/u.test(control));
          assert(placement !== undefined, controls.join("\n"));
          const width = Number(/(?:^|,)c=(\d+)/u.exec(placement)?.[1]);
          const rows = Number(/(?:^|,)r=(\d+)/u.exec(placement)?.[1]);
          assert(frame.includes(expected.variant.data.slice(0, 100)), "transmit the chosen orientation");
          assert(
            Math.abs(width * 10 - expected.widthPx) <= 20,
            JSON.stringify({ placement, expected: expected.widthPx }),
          );
          console.log(
            `${String(columns)} columns: ${expected.variant.artifact.sourcePath === variants[0]?.artifact.sourcePath ? "TD" : "LR"} at ${String(width)} × ${String(rows)} cells`,
          );
        } else {
          assert.match(frame, /no readable/u);
          assert(!kittyControls(frame).some((control) => /(?:^|,)c=\d+/u.test(control)));
          console.log(`${String(columns)} columns: full-size link fallback`);
        }
      }
    } finally {
      await pty.close();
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
      await pty.send("\x1b[4;640;2000t\x1b[6;20;10t\x1b_Gi=31;OK\x1b\\\x1b_Gi=32;OK\x1b\\\x1b[?62;4c");
      await pty.until(
        "shell prompt or welcome",
        () => pty.output.includes("preview-ready>") || pty.output.includes("Welcome to Zellij"),
      );
      await pty.pty.pump(500);
      if (pty.output.includes("Welcome to Zellij")) await pty.send("\x03");
      const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
      await pty.send(
        `exec ${quote(process.execPath)} ${quote(import.meta.path)} --pane ${quote(join(home, "fixture.json"))}\r`,
      );
      const widths = [200, 80, 25, 200];
      for (const [index, columns] of widths.entries()) {
        const offset = index === 0 ? 0 : pty.output.length;
        if (index !== 0) await pty.resize(columns);
        const expected = chooseDiagram(variants, { widthPx: (columns - 4) * 10, heightPx: 25 * 20, cellHeightPx: 20 });
        const visible = () => pty.output.subarray(offset).toString();
        if (expected !== undefined) {
          const placement = await pty.until(`readable preview at ${String(columns)} columns`, () =>
            /_Ga=p,q=2,i=\d+,p=\d+,x=0,y=\d+,w=(\d+),h=\d+,/u.exec(visible()),
          );
          assert(
            Math.abs(Number(placement?.[1]) - expected.widthPx) <= 20,
            JSON.stringify({ placement: placement?.[0], expected: expected.widthPx }),
          );
          console.log(
            `${String(columns)} columns: Kitty image placement, expected ${expected.variant.artifact.sourcePath === variants[0]?.artifact.sourcePath ? "TD" : "LR"} (${expected.widthPx.toFixed(0)}px)`,
          );
        } else {
          await pty.until("full-size link fallback", () => visible().includes("no readable"));
          assert.doesNotMatch(visible(), /_Ga=p,q=2,i=\d+,p=\d+,x=0,y=\d+,w=\d+,h=\d+,/u);
          console.log(`${String(columns)} columns: readable-link fallback`);
        }
      }
      const output = process.env["MERMAID_VIEWPORT_CAPTURE"];
      if (output !== undefined) await writeFile(output, pty.output);
    } finally {
      await pty.terminate();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const path = process.argv[3];
if (process.argv[2] === "--pane" && path !== undefined) await pane(path);
else if (process.argv[2] === "--direct") await direct();
else await run();
