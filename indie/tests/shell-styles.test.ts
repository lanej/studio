import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  createBashToolDefinition,
  initTheme,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { shellStyleRows } from "../model-tools/shell-styles.ts";
import { shellColorAnsi } from "../model-tools/shell-palette.ts";

await test("shell presentation streams safe text to model, structured result and spill file while retaining only display ranges", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "studio-shell-styles-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const services = await createAgentSessionServices({
    cwd,
    agentDir: cwd,
    settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
  });
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: SessionManager.inMemory(cwd),
  });
  t.after(() => {
    session.dispose();
  });
  await session.bindExtensions({ mode: "tui" });
  const ctx = session.extensionRunner.createToolContext("fixture", undefined);
  const packets: Buffer[] = [];
  const tool = createBashToolDefinition(cwd, {
    operations: {
      exec(_cmd, _cwd, { onData }) {
        for (const packet of packets) {
          onData(packet);
        }
        return Promise.resolve({ exitCode: 0 });
      },
    },
  });
  const updates: string[] = [];

  function execute(mode?: "terminal" | "pipe", id = "fixture") {
    return tool.execute(
      id,
      { command: "fixture", ...(mode === undefined ? {} : { output_mode: mode }) },
      undefined,
      (result) => {
        for (const block of result.content) {
          if (block.type === "text") {
            updates.push(block.text);
          }
        }
      },
      ctx,
    );
  }

  const raw =
    "\x1b[1;91mA\x1b[22;38;5;67m界\nB\x1b[38:2::1:2:3;48;2;4;5;6mC\x1b[m!\n" +
    "\x1b]0;hidden title\x07\x9d52;hidden selection\x9c\x1bPignore\x07still ignored\x1b\\" +
    "\x1b_Ghidden image\x1b\\\x1b[2J\x1b[?25l\x07" +
    "\x1b[8;5mtext\x1b[0;7mR\x1b[27mN\0end\x1b[31";
  // Byte-at-a-time chunks also divide a multibyte scalar and every control terminator.
  packets.push(...Array.from(Buffer.from(raw), (byte) => Buffer.from([byte])));
  const result = await execute();
  const text = "A界\nBC!\ntextRN\0end";
  assert.deepEqual(result.content, [{ type: "text", text }]);
  assert.partialDeepStrictEqual(result.structuredContent, { output: text });
  assert.ok(updates.every((value) => text.startsWith(value)));
  assert.deepEqual(result.details?.shellStyles, [
    [0, 1, 1, 9, -1],
    [1, 4, 0, 67, -1],
    [4, 5, 0, 256 + 0x010203, 256 + 0x040506],
    [11, 12, 32, -1, -1],
  ]);
  initTheme("dark", false);
  const theme = session.extensionRunner.getUIContext().theme;
  const shown = shellStyleRows(text, text, result.details.shellStyles, theme, "toolSuccessBg");
  assert.equal(stripTerminalSequences(shown.get(0) ?? ""), "A界");
  assert.equal(stripTerminalSequences(shown.get(1) ?? ""), "BC!");
  assert.ok((shown.get(0) ?? "").includes(shellColorAnsi(theme, 9, false)));
  assert.ok((shown.get(1) ?? "").includes(shellColorAnsi(theme, 67, false)));
  assert.ok((shown.get(1) ?? "").includes(shellColorAnsi(theme, [1, 2, 3], false)));
  assert.ok((shown.get(1) ?? "").includes(shellColorAnsi(theme, [4, 5, 6], true)));
  assert.deepEqual(
    [...shellStyleRows(text, text, [[0, 1, 1, "invalid", 1]], theme, "toolSuccessBg")],
    [],
  );
  assert.deepEqual(
    [
      ...shellStyleRows(
        text,
        text,
        [
          [0, 1, 0, 1, -1],
          [0, 2, 0, 1, -1],
        ],
        theme,
        "toolSuccessBg",
      ),
    ],
    [],
  );

  assert.ok((shown.get(2) ?? "").includes("\x1b[7mR\x1b[22;23;24;27;29m"));

  const crlf = shellStyleRows(
    "first\nsecond",
    "first\r\nsecond\r\n",
    [[7, 13, 0, 2, -1]],
    theme,
    "toolSuccessBg",
  );
  assert.equal(stripTerminalSequences(crlf.get(1) ?? ""), "second");
  assert.ok((crlf.get(1) ?? "").includes(shellColorAnsi(theme, 2, false)));

  const pipe = await execute("pipe");
  assert.partialDeepStrictEqual(pipe.structuredContent, { output: text });
  assert.deepEqual(pipe.details?.shellStyles, result.details.shellStyles);
  const programmatic = await execute(undefined, "fixture/1");
  assert.partialDeepStrictEqual(programmatic.structuredContent, { output: raw });
  assert.equal(programmatic.details?.shellStyles, undefined);

  const large = `${"before\n".repeat(2100)}after\n`;
  packets.splice(0, packets.length, Buffer.from(`\x1b[31m${large}\x1b[m`));
  const spill = await execute();
  assert.ok(spill.details?.truncation?.truncated === true);
  assert.equal(spill.details.shellStyles, undefined);
  assert.partialDeepStrictEqual(spill.structuredContent, { output: large });
  const path = spill.details.fullOutputPath;
  assert.ok(typeof path === "string");
  t.after(() => rm(path, { force: true }));
  assert.equal(await readFile(path, "utf8"), large);

  packets.splice(0, packets.length, Buffer.from("\x1b[31mx\x1b[m.".repeat(1025)));
  const alternating = await execute();
  assert.partialDeepStrictEqual(alternating.structuredContent, { output: "x.".repeat(1025) });
  assert.equal(alternating.details?.shellStyles, undefined);
});
