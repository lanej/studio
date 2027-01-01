import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Image,
  ProcessTerminal,
  ScrollView,
  setCellDimensions,
  TuiAltScreen,
} from "@earendil-works/pi-tui";
import { ZellijPty } from "./zellij-pty.ts";

// Run the installed renderer inside the pane. Advance only after the outer
// terminal has seen the previous frame, so batching cannot hide a repaint.
async function renderPreview() {
  const terminal = new ProcessTerminal();
  const ui = new TuiAltScreen(terminal);
  setCellDimensions({ widthPx: 10, heightPx: 20 });
  const data = await readFile(
    new URL("../docs/assets/diagram-containers.png", import.meta.url),
    "base64",
  );
  const image = new Image(data, "image/png", { fallbackColor: (s) => s }, { maxHeightCells: 16 });
  const lines = ["header", "preview", ...image.render(terminal.columns)];
  while (lines.length < terminal.rows) {
    lines.push("shell");
  }
  ui.setLayoutRoot(
    new ScrollView({ render: () => lines, invalidate: () => undefined }, { follow: "end" }),
  );
  let frame = 0;
  ui.addInputListener((key) => {
    if (key !== "x") {
      return undefined;
    }

    lines.push(`stream-${String(++frame)}`);
    ui.renderNow();
    return { consume: true };
  });
  ui.start();
  ui.renderNow();
}

async function verifyScrolling(pty: ZellijPty) {
  await pty.until("Kitty graphics query", () => pty.output.includes("\x1b_Ga=q,i=31,"));
  await pty.send("\x1b[4;640;1200t\x1b[6;20;10t\x1b_Gi=31;OK\x1b\\\x1b_Gi=32;OK\x1b\\\x1b[?62;4c");
  await pty.until(
    "shell prompt or welcome",
    () => pty.output.includes("preview-ready>") || pty.output.includes("Welcome to Zellij"),
  );
  // The first-run wizard can take focus just after the shell prints its prompt.
  await pty.pty.pump(500);
  if (pty.output.includes("Welcome to Zellij")) {
    await pty.send("\x03");
  }

  const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  await pty.send(`exec ${quote(process.execPath)} ${quote(import.meta.path)} --pane\r`);
  const placement = (offset: number) => {
    const output = pty.output.subarray(offset).toString();
    const match = /_Ga=p,q=2,i=(\d+),p=(\d+),x=0,y=(\d+),w=(\d+),h=(\d+),/u.exec(output);
    if (!match) {
      return undefined;
    }

    return {
      image: match[1],
      placement: match[2],
      y: Number(match[3]),
      width: Number(match[4]),
      height: Number(match[5]),
    };
  };
  const first = await pty.until("initial preview", () => placement(0));
  assert.ok(first && first.height === 320 && first.width > 0);
  for (let frame = 1; frame <= 10; frame++) {
    const offset = pty.output.length;
    await pty.send("x");
    const current = await pty.until(
      `stream-${String(frame)} and placement`,
      () => pty.output.subarray(offset).includes(`stream-${String(frame)}`) && placement(offset),
    );
    const clipped = Math.max(0, frame - 2) * 20;
    assert.deepEqual(current, { ...first, y: clipped, height: first.height - clipped });
    assert.doesNotMatch(pty.output.subarray(offset).toString(), /_Ga=[dtT],/u);
  }
  console.log(
    "Live Zellij kept one Kitty placement through 10 updates and clipped 160 pixels without reuploading.",
  );
}

async function run() {
  const binary = Bun.which("zellij");
  assert.ok(binary !== null, "Install Zellij before running native image acceptance");
  const home = await mkdtemp(join(tmpdir(), "st-img-"));
  try {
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
      "image-scroll",
    );
    try {
      await verifyScrolling(pty);
    } finally {
      await pty.terminate();
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

if (process.argv.includes("--pane")) {
  await renderPreview();
} else {
  await run();
}
