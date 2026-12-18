import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { NativePty } from "./native-pty.ts";
import { TerminalScreen } from "./terminal-screen.ts";
import { sageCaptureTheme } from "./capture-theme.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const project = await mkdtemp(join(tmpdir(), "copydesk-review-"));
const output = process.env["COPYDESK_SCREENSHOTS"] ?? join(project, "screenshots");
await mkdir(output, { recursive: true });
const submissionPath = join(project, "submitted.json");
await mkdir(join(project, "src"));
await writeFile(join(project, "src/rates.ts"), `// Normalize candidate carrier rates before scoring.
export function rankRates(rates: Rate[]): Rate[] {
  return rates
    .filter(rate => rate.available)
    .sort((a, b) => a.price - b.price);
}

export interface Rate {
  carrier: string;
  price: number;
  available: boolean;
}
`);
await writeFile(join(project, "src/decision.ts"), `import { rankRates } from "./rates";

export function chooseRate(rates: Rate[]) {
  const [best] = rankRates(rates);
  return best;
}
`);
const init = Bun.spawnSync(["git", "init", "-q", project]);
assert(init.success);
let pty: NativePty;
const screen = new TerminalScreen(110, 30, sageCaptureTheme, (value) => pty.send(value));
pty = new NativePty([process.env["COPYDESK_NVIM"] ?? "nvim", "-u", join(root, "indie/acceptance/fixtures/copydesk-conversation.lua"),
  "-i", "NONE", "src/rates.ts"], {
  cwd: project, columns: 110, rows: 30,
  env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", COPYDESK_RUNTIME: join(root, "copydesk"),
    COPYDESK_CAPTURE_SUBMISSION: submissionPath },
  onData: (data) => { void screen.feed(data); },
});
const wait = async (needle: string) => {
  for (let i = 0; i < 100; i++) {
    await pty.pump(50);
    await screen.settled();
    if (screen.display.join("\n").includes(needle)) return;
  }
  throw new Error(`Missing ${needle}:\n${screen.display.join("\n")}`);
};
const waitAbsent = async (needle: string) => {
  for (let i = 0; i < 100; i++) {
    await pty.pump(50);
    await screen.settled();
    if (!screen.display.join("\n").includes(needle)) return;
  }
  throw new Error(`Still showing ${needle}:\n${screen.display.join("\n")}`);
};
const send = (value: string) => pty.send(value);
const capture = async (name: string) => {
  await pty.pump(100);
  await screen.settled();
  await writeFile(join(output, name + ".png"), await screen.png({ cellWidth: 9, cellHeight: 20 }));
};
try {
  await wait("rankRates");
  send(":CopydeskConnect\r");
  await wait("Connect to an existing conversation");
  await capture("conversation-picker");
  // Alphabetical label order places Codex before Indie; select Indie explicitly.
  send("2\r");
  await wait("Connected to indie");
  send("\r");
  send("4G0");
  send("A // unsaved review note\x1b");
  send(":3,5CopydeskQueue\r");
  await wait("Enter add");
  send("Keep unavailable rates out of scoring.");
  await capture("conversation-comment");
  send("\r");
  await wait("1 message pending");
  send("\r");
  // Preserve the modified source buffer while adding a second reference.
  send(":split src/decision.ts\r");
  await wait("chooseRate");
  send(":3,5CopydeskQueue Handle an empty rate list explicitly.\r");
  await wait("2 messages pending");
  await capture("conversation-pending-notice");
  send("\r");
  if (process.env["COPYDESK_FZF_LUA"]) {
    send(":CopydeskPending\r");
    await wait("Ctrl-X delete");
    await wait("Handle an empty rate list explicitly.");
    await capture("conversation-batch");
    // Use fuzzy filtering to select the first message; Enter edits rather than sends.
    send("Keep unavailable\r");
    await wait(":wq save/close");
    await capture("conversation-edit");
    send("A Keep the original reference.\x1b");
    send(":wq\r");
    await wait("2 messages pending");
    send("\r:CopydeskQueue Discard this duplicate.\r");
    await wait("3 messages pending");
    send("\r:CopydeskPending\r");
    await wait("Ctrl-X delete");
    send("Discard this duplicate");
    await wait("Discard this duplicate.");
    send("\x18");
    await wait("2 messages pending");
    // Deleting refreshes the selector; Escape closes without sending.
    await wait("Ctrl-X delete");
    send("\x1b");
    await waitAbsent("Ctrl-X delete");
    console.log("Picker edit and delete completed");
  } else {
    send(":CopydeskPending\r");
    await wait("Copydesk · 2 messages pending");
    send("1\r");
    await wait("Pending message");
    send("1\r");
    await wait(":wq save/close");
    send("A Keep the original reference.\x1b");
    send(":wq\r");
    await wait("2 messages pending");
    send("\r");
  }
  send(":CopydeskSendAll\r");
  console.log("Requested direct send-all");
  await wait("Submission queued");
  const submitted = JSON.parse(await readFile(submissionPath, "utf8"));
  assert.equal(submitted.target.provider, "indie");
  assert.equal(submitted.messages.length, 2);
  assert.equal(submitted.messages[0].references[0].path, "src/rates.ts");
  assert(submitted.messages[0].references[0].capturedText.includes("unsaved review note"));
  assert.equal(submitted.messages[1].references[0].path, "src/decision.ts");
  assert(submitted.messages[0].text.includes("Keep the original reference."));
  console.log("Direct send-all receipt verified");
  if (process.env["COPYDESK_FZF_LUA"]) {
    assert(!submitted.messages.some((message: { text: string }) => message.text.includes("Discard this duplicate")));
    send("\r:CopydeskQueue Send from picker.\r");
    await wait("1 message pending");
    send("\r:CopydeskQueue Another message, not selected.\r");
    await wait("2 messages pending");
    send("\r:CopydeskPending\r");
    await wait("Ctrl-S send all");
    send("Send from picker");
    await waitAbsent("Another message, not selected.");
    send("\x13");
    console.log("Requested picker send-all");
    await waitAbsent("Ctrl-S send all");
    let viaPicker = JSON.parse(await readFile(submissionPath, "utf8"));
    for (let i = 0; i < 100 && viaPicker.requestId === submitted.requestId; i++) {
      await pty.pump(50);
      viaPicker = JSON.parse(await readFile(submissionPath, "utf8"));
    }
    assert.notEqual(viaPicker.requestId, submitted.requestId, "picker send-all did not submit");
    assert.equal(viaPicker.messages.length, 2);
    assert.equal(viaPicker.messages[0].text, "Send from picker.");
    assert.equal(viaPicker.messages[1].text, "Another message, not selected.");
  }
  console.log("PASS native Neovim composer: selected target, captured unsaved reference, " +
    (process.env["COPYDESK_FZF_LUA"] ? "FZF-Lua edit/delete and picker send-all, " : "") +
    "multi-buffer quick send-all (fixture transport)");
} finally {
  await pty.close();
  await rm(project, { recursive: true, force: true });
}
