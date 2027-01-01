import assert from "node:assert/strict";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import { sageCaptureTheme } from "../acceptance/capture-theme.ts";
import { test } from "node:test";
import { PiTerminal, terminalColor } from "../acceptance/pi-terminal-fixture.ts";
import { TerminalScreen } from "../acceptance/terminal-screen.ts";

const aperture = "\u{F0104}";
const at = (row: number, column: number, text: string) =>
  `\x1b[${String(row + 1)};${String(column + 1)}H${text}`;
const ink = (role: string, background = false) => {
  const hex = terminalColor(role);
  const rgb = [0, 2, 4].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
  return `\x1b[${background ? "48" : "38"};2;${rgb.join(";")}m`;
};

function view(screen: TerminalScreen): PiTerminal {
  // Geometry checks need the real screen and fixture methods, without starting a host.
  const terminal: unknown = Object.create(PiTerminal.prototype);
  assert(terminal instanceof PiTerminal);
  Object.defineProperty(terminal, "screen", { value: screen });
  return terminal;
}

await test("terminal color replies and PNG pixels share the emulator palette", async (ctx) => {
  const replies: string[] = [];
  const screen = new TerminalScreen(
    3,
    1,
    { ...sageCaptureTheme, source: "terminal-emulator" },
    (reply) => {
      replies.push(reply);
    },
  );
  ctx.after(() => {
    screen.dispose();
  });
  await screen.feed("\x1b]10;?\x07\x1b]11;rgb:11/22/33\x07\x1b]4;42;#abcdef\x07");
  await screen.feed("\x1b]11;?\x07\x1b]4;42;?\x07 \x1b[48;5;42m ");
  assert.deepEqual(replies, [
    "\x1b]10;rgb:D7D7/DFDF/D9D9\x1b\\",
    "\x1b]11;rgb:1111/2222/3333\x1b\\",
    "\x1b]4;42;rgb:abab/cdcd/efef\x1b\\",
  ]);
  const palette = screen.captureTheme();
  assert.equal(palette.ansiPalette.length, 256);
  assert.equal(palette.ansiPalette[42], "#abcdef");
  const image = PhotonImage.new_from_byteslice(await screen.png({ cellWidth: 1, cellHeight: 1 }));
  try {
    assert.deepEqual(
      [...image.get_raw_pixels().slice(0, 8)],
      [17, 34, 51, 255, 171, 205, 239, 255],
    );
  } finally {
    image.free();
  }
  await screen.feed("\x1b]104;42\x07\x1b]111\x07");
  assert.equal(screen.captureTheme().background, sageCaptureTheme.background);
  assert.equal(screen.captureTheme().ansiPalette[42], "#00d787");
});

await test("terminal capture preserves a multibyte glyph split across PTY reads", async (ctx) => {
  const screen = new TerminalScreen(20, 1);
  ctx.after(() => {
    screen.dispose();
  });
  const bytes = new TextEncoder().encode("• R1");
  await screen.feed(bytes.subarray(0, 2));
  await screen.feed(bytes.subarray(2));
  assert.equal(screen.rowText(0).trimEnd(), "• R1");
  assert.equal(screen.cell(0, 2).data, "R");
});

await test("rail geometry survives startup and footer Unicode on the same rows", async (ctx) => {
  const screen = new TerminalScreen(96, 12);
  ctx.after(() => {
    screen.dispose();
  });
  const terminal = view(screen);
  for (const prefix of [
    ` / o--+ ${aperture} Studio`,
    "界 Studio",
    "e\u0301 Studio",
    `${aperture}界e\u0301 Studio`,
  ]) {
    screen.reset();
    await screen.feed(
      at(0, 0, prefix) +
        at(0, 58, "│ Specification") +
        at(2, 60, "Implementation") +
        at(3, 60, "Record property evidence") +
        at(4, 60, "├─╮") +
        at(5, 60, "Keep the lead available") +
        at(6, 60, "├─╯") +
        at(7, 60, "Review changes in the dock") +
        at(11, 0, `${aperture} ~/project`) +
        at(11, 60, `${ink("focus")}${ink("surface.raised", true)}Reviewing\x1b[0m`),
    );
    assert.equal(terminal.railStart(), 60, prefix);
    const rail = terminal.railText().split("\n");
    assert.equal(rail[0]?.trimEnd(), "Specification", prefix);
    assert.equal(rail[2]?.trimEnd(), "Implementation", prefix);
    assert.equal(rail[4]?.trimEnd(), "├─╮", prefix);
    assert.equal(rail[6]?.trimEnd(), "├─╯", prefix);
    assert.equal(rail[11]?.trimEnd(), "Reviewing", prefix);
    terminal.assertStyledText("Reviewing", {
      fg: "focus",
      bg: "surface.raised",
      bold: false,
      lines: [11],
    });
    for (const style of [{ fg: "status.warning" }, { bg: "surface" }, { bold: true }]) {
      assert.throws(() => {
        terminal.assertStyledText("Reviewing", { ...style, lines: [11] });
      }, /Missing "Reviewing"/u);
    }
  }
});

await test("rail detection requires a divider and heading in the right half", async (ctx) => {
  const screen = new TerminalScreen(96, 5);
  ctx.after(() => {
    screen.dispose();
  });
  const terminal = view(screen);
  await screen.feed(
    at(0, 0, aperture.repeat(8)) +
      at(0, 47, "│ Specification") +
      at(2, 0, aperture.repeat(8)) +
      at(2, 47, "│ Implementation"),
  );
  assert.equal(
    terminal.railStart(),
    undefined,
    "UTF-16 offsets must not move left-hand content into the rail",
  );
  screen.reset();
  await screen.feed(at(0, 0, aperture) + at(0, 60, "Specification") + at(2, 63, "Implementation"));
  assert.equal(terminal.railStart(), undefined, "headings without a divider must not form a rail");
});

await test("attached and worker frames use physical borders around Unicode content", async (ctx) => {
  const screen = new TerminalScreen(96, 9);
  ctx.after(() => {
    screen.dispose();
  });
  const terminal = view(screen);
  const title = `Inspect ${aperture}界e\u0301`;
  const content = `${aperture}界e\u0301 evidence`;
  await screen.feed(
    at(0, 0, `${aperture} Studio`) +
      at(0, 58, "│ Specification") +
      at(1, 60, "Implementation") +
      ink("border") +
      at(3, 0, `╭ ${title}`) +
      at(3, 57, "╮") +
      at(4, 0, `│${content}`) +
      at(4, 57, "│") +
      at(5, 0, "│Esc close") +
      at(5, 57, "│") +
      at(6, 0, "╰") +
      at(6, 57, "╯") +
      "\x1b[0m",
  );
  assert.deepEqual(terminal.findAttachedFrame(title), [3, 6, 0, 57]);
  assert.deepEqual(
    terminal.inspectorLines().map((line) => line.trimEnd()),
    [content, "Esc close"],
  );
  const inspector = terminal.attachedInspector(title);
  assert.equal(inspector[1]?.trimEnd(), content);
  const worker = terminal.workerFrame(title);
  assert.equal(worker.header, 3);
  assert.equal(worker.footer, 6);
  assert.match(worker.rows[4] ?? "", /^│.*│$/u);
  assert.equal(worker.rows[4]?.includes(content), true);

  await screen.feed(
    at(0, 58, "│ Implementation") + at(1, 58, "│ Beads  ●◐○     ") + at(4, 58, "│ ◐  Restore"),
  );
  assert.equal(terminal.railStart(), 60);
  assert.deepEqual(terminal.workerFrame(title), worker);

  await screen.feed(at(4, 57, " "));
  assert.throws(() => terminal.attachedInspector(title), /AssertionError/u);
  assert.throws(() => terminal.workerFrame(title), /AssertionError/u);
  await screen.feed(at(6, 57, " "));
  assert.equal(terminal.findAttachedFrame(title), undefined);
});

await test("style checks follow supplementary, wide, and combined cells", async (ctx) => {
  const screen = new TerminalScreen(64, 3);
  ctx.after(() => {
    screen.dispose();
  });
  const terminal = view(screen);
  const label = `${aperture}界e\u0301`;
  await screen.feed(
    at(0, 0, `${aperture} e\u0301 界 prefix`) +
      at(0, 30, `${ink("focus")}${ink("surface.raised", true)}\x1b[1m${label}\x1b[0m`),
  );
  assert.equal(screen.cell(0, 30).data, aperture);
  assert.equal(screen.cell(0, 31).width, 2);
  assert.equal(screen.cell(0, 32).width, 0);
  assert.equal(screen.cell(0, 33).data, "e\u0301");
  assert.deepEqual(screen.findText(0, ""), []);
  assert.deepEqual(
    screen.findText(0, "界", 31, 32),
    [],
    "an exclusive boundary cannot split a wide match",
  );
  assert.deepEqual(screen.findText(0, "界", 31, 33), [[31, 33]]);
  assert.equal(screen.rowText(0, 30, 34), label);
  terminal.assertStyledText(label, { fg: "focus", bg: "surface.raised", bold: true });
  for (const style of [{ fg: "status.warning" }, { bg: "surface" }, { bold: false }]) {
    assert.throws(() => {
      terminal.assertStyledText(label, style);
    }, /Missing/u);
  }
});
