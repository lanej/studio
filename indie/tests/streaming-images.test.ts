import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  getCapabilities,
  Image,
  ProcessTerminal,
  ScrollView,
  setCapabilities,
  TuiAltScreen,
} from "@earendil-works/pi-tui";

class CaptureTerminal extends ProcessTerminal {
  output = "";
  width = 80;
  override get columns() {
    return this.width;
  }
  override get rows() {
    return 20;
  }
  override start(): void {}
  override stop(): void {}
  override hideCursor(): void {}
  override showCursor(): void {}
  override write(data: string): void {
    this.output += data;
  }
}

await test("streaming output in Zellij scrolls a Kitty preview without deleting or rescaling it", async (t) => {
  const caps = getCapabilities();
  for (const [key, value] of Object.entries({ TERM: "xterm-256color", ZELLIJ: "0", TMUX: "" })) {
    const prior = process.env[key];
    t.after(() => {
      if (prior === undefined) {
        Reflect.deleteProperty(process.env, key);
      } else {
        process.env[key] = prior;
      }
    });
    process.env[key] = value;
  }
  setCapabilities({ ...caps, images: "kitty" });
  t.after(() => {
    setCapabilities(caps);
  });
  const terminal = new CaptureTerminal();
  const ui = new TuiAltScreen(terminal);
  const data = await readFile(
    new URL("../docs/assets/diagram-containers.png", import.meta.url),
    "base64",
  );
  const image = new Image(data, "image/png", { fallbackColor: (s) => s }, { maxHeightCells: 14 });
  const preview = image.render(68);
  assert.ok(preview.length > 5 && preview.length <= 14);
  const lines = ["header", "preview", ...preview];
  while (lines.length < terminal.rows) {
    lines.push("shell");
  }
  const scroll = new ScrollView(
    { render: () => lines, invalidate: () => undefined },
    { follow: "end" },
  );
  ui.setLayoutRoot(scroll);
  let status = "queued";
  ui.setRightColumn({ render: () => [status, "sidebar"], invalidate: () => undefined }, () => 12);
  ui.start();
  t.after(() => {
    ui.stop();
  });
  const draw = () => {
    terminal.output = "";
    ui.renderNow();
    return terminal.output;
  };
  assert.match(draw(), /_Ga=T,/u);
  lines.push("one");
  const moved = draw();
  assert.ok(!moved.includes("\x1b_G"), "moving a preview should preserve its placement");
  assert.ok(moved.includes(`\x1b[2;${String(preview.length + 2)}r\x1b[2;1H\x1b[1M\x1b[r`));
  assert.ok(moved.includes("one") && moved.includes("sidebar"));
  lines.push("two", "three", "four");
  const clipped = draw();
  assert.ok(clipped.includes("\x1b[3M") && clipped.includes("four"));
  assert.ok(!clipped.includes("\x1b_G"));
  assert.ok((ui.getScreenLines()[0] ?? "").includes(`r=${String(preview.length - 2)}`));
  lines.push("five");
  const croppedAgain = draw();
  assert.ok(croppedAgain.includes("\x1b[1M") && !croppedAgain.includes("\x1b_G"));
  status = "running";
  const stationary = draw();
  assert.ok(stationary.includes("running") && !stationary.includes("\x1b_G"));
  scroll.scrollBy(-1);
  assert.match(draw(), /_Ga=p,/u, "scrolling back must restore the hidden pixels");
  const replacement = new Image(
    data,
    "image/png",
    { fallbackColor: (s) => s },
    { maxHeightCells: 14 },
  );
  lines.splice(2, preview.length, ...replacement.render(68));
  assert.match(draw(), /_Ga=T,/u, "new image content needs a new upload");
  terminal.width = 74;
  assert.match(draw(), /_Ga=[Tp],/u, "terminal resize must repaint");
  lines.splice(0, lines.length, "done");
  assert.match(draw(), /_Ga=d,/u, "removed placements must be reclaimed");
});
