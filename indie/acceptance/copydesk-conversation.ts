import assert from "node:assert/strict";
import { fromJsonString } from "@bufbuild/protobuf";
import { ConversationSubmissionSchema } from "@lanej/copydesk/conversation-protocol";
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
await writeFile(
  join(project, "src/rates.ts"),
  `// Normalize candidate carrier rates before scoring.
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
`,
);
await writeFile(
  join(project, "src/decision.ts"),
  `import { rankRates } from "./rates";

export function chooseRate(rates: Rate[]) {
  const [best] = rankRates(rates);
  return best;
}
`,
);
const longMessage = [
  "",
  "## Acceptance criteria",
  "",
  "- **Exclude** unavailable candidates before comparing prices.",
  "- Preserve the captured `rate.available` constraint.",
  "- Keep the resulting sort stable for equally priced carriers.",
  "",
  "Some carriers return rates for services that cannot actually be purchased. Exclude those candidates before ranking " +
    "by price, but preserve the relative ordering of eligible rates so that the downstream caller receives a stable result. " +
    "If every candidate is unavailable, return the existing empty-result representation rather than inventing a fallback.",
  "",
  "```typescript",
  "const available = rates.filter(rate => rate.available);",
  "const enabled = true;",
  'const fallback = "No rate available";',
  "```",
  "",
  "## Verification",
  "",
  "1. Rank candidates with mixed availability.",
  "2. Exercise an empty candidate list.",
  "3. Verify the original unsaved source snapshot.",
  "",
  "End of long message.",
].join("\n");
const init = Bun.spawnSync(["git", "init", "-q", project]);
assert(init.success);
const hasPicker = (process.env["COPYDESK_FZF_LUA"] ?? "") !== "";
const neovim = process.env["COPYDESK_NVIM"] ?? "nvim";
const fixture = join(root, "indie/acceptance/fixtures/copydesk-conversation.lua");
let feedError: unknown;
const screen = new TerminalScreen(110, 30, sageCaptureTheme, (value) => {
  pty.send(value);
});
const pty = new NativePty([neovim, "-u", fixture, "-i", "NONE", "src/rates.ts"], {
  cwd: project,
  columns: 110,
  rows: 30,
  env: {
    ...process.env,
    NO_COLOR: "",
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    COPYDESK_RUNTIME: join(root, "copydesk"),
    COPYDESK_CAPTURE_SUBMISSION: submissionPath,
    ZELLIJ_SESSION_NAME: hasPicker ? "shipping" : "",
    ZELLIJ_PANE_ID: hasPicker ? "8" : "",
  },
  onData: (data) => {
    screen.feed(data).catch((error: unknown) => {
      feedError = error;
    });
  },
});
const wait = async (needle: string) => {
  for (let i = 0; i < 100; i++) {
    await pty.pump(50);
    await screen.settled();
    if (feedError !== undefined) {
      throw new Error("Terminal feed failed", { cause: feedError });
    }

    if (screen.display.join("\n").includes(needle)) {
      return;
    }
  }
  throw new Error(`Missing ${needle}:\n${screen.display.join("\n")}`);
};
const waitAbsent = async (needle: string) => {
  for (let i = 0; i < 100; i++) {
    await pty.pump(50);
    await screen.settled();
    if (feedError !== undefined) {
      throw new Error("Terminal feed failed", { cause: feedError });
    }

    if (!screen.display.join("\n").includes(needle)) {
      return;
    }
  }
  throw new Error(`Still showing ${needle}:\n${screen.display.join("\n")}`);
};
const send = (value: string) => {
  pty.send(value);
};
const capture = async (name: string) => {
  await pty.pump(100);
  await screen.settled();
  if (feedError !== undefined) {
    throw new Error("Terminal feed failed", { cause: feedError });
  }

  await writeFile(join(output, `${name}.png`), await screen.png({ cellWidth: 9, cellHeight: 20 }));
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const readSubmission = async () =>
  fromJsonString(ConversationSubmissionSchema, await readFile(submissionPath, "utf8"));
const readNativePreview = async (filetype: string) => {
  for (let i = 0; i < 100; i++) {
    try {
      const value: unknown = JSON.parse(await readFile(`${submissionPath}.preview`, "utf8"));
      if (
        isRecord(value) &&
        value["filetype"] === filetype &&
        Array.isArray(value["lines"]) &&
        value["lines"].every((line: unknown) => typeof line === "string") &&
        isRecord(value["highlighted"])
      ) {
        return { lines: value["lines"], highlighted: value["highlighted"] };
      }
    } catch {
      /* The preview is debounced until the picker settles. */
    }
    await pty.pump(50);
  }
  throw new Error(`Native ${filetype} preview did not attach syntax`);
};
try {
  const ambiguous = Bun.spawnSync(
    [neovim, "--headless", "-u", fixture, "-i", "NONE", "src/rates.ts"],
    {
      cwd: project,
      env: {
        ...process.env,
        TMPDIR: project,
        NVIM_LOG_FILE: join(project, "nvim.log"),
        COPYDESK_RUNTIME: join(root, "copydesk"),
        COPYDESK_FIXTURE_AMBIGUOUS: "1",
        ZELLIJ_SESSION_NAME: "",
      },
      timeout: 5000,
    },
  );
  assert.equal(ambiguous.exitCode, 0, ambiguous.stderr.toString());
  await wait("rankRates");
  await wait("Copydesk ● ✦ Shipping API review · shipping:4");
  await waitAbsent("Session❯");
  await capture("conversation-auto-connect");
  send(":CopydeskDisconnect\r");
  await wait("Copydesk ○ Disconnected");
  // Zero results must never connect; one result bypasses either selector.
  send("\r:let g:copydesk_fixture_discovery = 'none' | CopydeskSession\r");
  await wait("No reachable agent conversations");
  send("\r:let g:copydesk_fixture_discovery = 'single' | CopydeskSession\r");
  await wait("● ✦ Shipping API review · shipping:4");
  await waitAbsent("Session❯");
  send("\r:CopydeskDisconnect\r");
  await wait("Disconnected");
  await waitAbsent("● ✦ Shipping API review");
  // First use lazily discovers the unique endpoint and preserves the source.
  send("\r:3,5CopydeskQueue First message without a connection.\r");
  await wait("1 message pending");
  send("\r:let g:copydesk_fixture_discovery = 'other' | CopydeskSession\r");
  await wait("Draft belongs to ✦ Shipping API review");
  send("\r:CopydeskDiscard\r");
  await wait("Discard the Copydesk draft");
  send("d");
  await wait("0 messages pending");
  send("\r:CopydeskDisconnect\r");
  await wait("Disconnected");
  await waitAbsent("● ✦ Shipping API review");
  send("\r:let g:copydesk_fixture_discovery = 'multiple' | CopydeskSession\r");
  if (hasPicker) {
    await wait("Session❯");
    await wait("✦ Shipping API review");
    await wait(" Carrier rate changes");
    await wait("Zellij  shipping:4");
    await wait("current session");
    await capture("conversation-picker");
    // Same checkout and current Zellij session ranks ahead of the duplicate title.
    send("\r");
  } else {
    // No Zellij context and no FZF-Lua: all targets remain explicitly selectable.
    await wait("Session");
    send("2\r");
    await wait("Connected to ✦ Shipping API review · shipping:4");
    send("\r"); // Dismiss the fallback menu’s hit-enter prompt.
  }

  await waitAbsent("Session❯");
  await wait("● ✦ Shipping API review · shipping:4");
  send("\r");
  send("4G0");
  send("A // unsaved review note\x1b");
  send(":3,5CopydeskQueue\r");
  await wait(" › ");
  await wait("→ ✦ Shipping API review");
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
  // Trying to switch to a different conversation must not retarget a queued draft.
  send(":CopydeskSession\r");
  if (hasPicker) {
    await wait("Session❯");
    send("Carrier rate changes\r");
  } else {
    await wait("Session");
    send("1\r");
  }

  await waitAbsent("Session❯");
  await pty.pump(150);
  send("\r");
  await wait("● ✦ Shipping API review · shipping:4 · 2 pending");
  if (hasPicker) {
    send(":CopydeskPending\r");
    await wait("Pending❯");
    await wait("Handle an empty rate list explicitly.");
    await wait("unsaved review note");
    await capture("conversation-batch");
    const short = await readNativePreview("typescript");
    assert(
      !short.lines.join("\n").includes("Keep unavailable rates out of scoring."),
      "short message duplicated in preview",
    );
    assert(short.lines.some((line) => line.includes("unsaved review note")));
    assert(
      short.highlighted["unsaved review note"] === true,
      "native TypeScript source syntax missing",
    );
    // Capture both responsive layouts.
    send("\x1b");
    await waitAbsent("Pending❯");
    screen.resize(220, 34);
    pty.resize(220, 34);
    await pty.pump(300);
    send(":echo &columns\r");
    await wait("220");
    send("\r:CopydeskPending\r");
    await wait("Pending❯");
    await wait("src/rates.ts:3-5");
    await capture("conversation-batch-wide");
    send("\x1b");
    await waitAbsent("Pending❯");
    screen.resize(110, 30);
    pty.resize(110, 30);
    await pty.pump(300);
    send(":echo &columns\r");
    await wait("110");
    send("\r:CopydeskPending\r");
    await wait("Pending❯");
    // Use fuzzy filtering to select the first message; Enter edits rather than sends.
    send("Keep unavailable\r");
    await wait("copydesk://pending-message/1");
    await capture("conversation-edit");
    send("A Keep the original reference.");
    await pty.pump(100);
    send(`\x1b[200~\n${longMessage}\x1b[201~`);
    await pty.pump(100);
    send("\x1b");
    await pty.pump(100);
    send(":wq\r");
    await wait("2 messages pending");
    send("\r:CopydeskPending\r");
    await wait("Pending❯");
    await wait("Acceptance criteria");
    await capture("conversation-long-preview");
    const long = await readNativePreview("markdown");
    for (const snippet of ["Acceptance criteria", "const enabled", "unsaved review note"]) {
      assert(
        long.highlighted[snippet] === true,
        `native preview syntax highlighting missing for ${snippet}`,
      );
    }
    assert(long.lines.some((line) => line.includes("End of long message.")));
    // FZF-Lua's existing Shift-Down preview scroll reaches content beyond the viewport.
    send("\x1b[1;2B");
    await pty.pump(150);
    await wait("End of long message.");
    // Wrapped paragraphs may require more than one preview page to expose the reference.
    for (
      let page = 0;
      page < 4 && !screen.display.join("\n").includes("src/rates.ts:3-5");
      page++
    ) {
      send("\x1b[1;2B");
      await pty.pump(200);
      await screen.settled();
      if (feedError !== undefined) {
        throw new Error("Terminal feed failed", { cause: feedError });
      }
    }
    await wait("src/rates.ts:3-5");
    await capture("conversation-long-preview-bottom");
    send("\x1b");
    await waitAbsent("Pending❯");
    screen.resize(220, 42);
    pty.resize(220, 42);
    await pty.pump(300);
    send(":echo &columns\r");
    await wait("220");
    send("\r:CopydeskPending\r");
    await wait("Pending❯");
    await wait("const enabled = true;");
    await capture("conversation-long-preview-wide");
    send("\x1b");
    await waitAbsent("Pending❯");
    screen.resize(110, 30);
    pty.resize(110, 30);
    await pty.pump(300);
    send(":echo &columns\r");
    await wait("110");
    send("\r:CopydeskQueue Discard this duplicate.\r");
    await wait("3 messages pending");
    send("\r:CopydeskPending\r");
    await wait("Pending❯");
    send("Discard this duplicate");
    await wait("Discard this duplicate.");
    send("\x18");
    await wait("2 messages pending");
    // Deleting refreshes the selector; Escape closes without sending.
    await wait("Pending❯");
    send("\x1b");
    await waitAbsent("Pending❯");
    console.log("Picker edit and delete completed");
  } else {
    send(":CopydeskPending\r");
    await wait("2 messages pending");
    send("1\r");
    await wait("Pending message");
    send("1\r");
    await wait("copydesk://pending-message/1");
    send("A Keep the original reference.\x1b");
    send(":wq\r");
    await wait("2 messages pending");
    send("\r");
  }

  send(":CopydeskSendAll\r");
  console.log("Requested direct send-all");
  await wait("↑ ▰▱▱▱  ↓ ▱▱▱▱");
  await capture("conversation-sending");
  await wait("↑ ▰▰▰▰  ↓ ▱▱▱▱");
  await capture("conversation-admitted");
  const submitted = await readSubmission();
  assert.ok(submitted.target);
  assert.equal(submitted.target.provider, "indie");
  assert.equal(submitted.target.conversationId, "ship-a-001");
  // Decoding the generated submission schema also rejects presentation-only routing fields.
  assert(!("zellij" in submitted.target), "presentation hint must not become routing authority");
  assert.equal(submitted.messages.length, 2);
  const [first, second] = submitted.messages;
  assert.ok(first);
  assert.ok(second);
  const firstReference = first.references[0];
  const secondReference = second.references[0];
  assert.ok(firstReference);
  assert.ok(secondReference);
  assert.equal(firstReference.path, "src/rates.ts");
  assert(firstReference.capturedText.includes("unsaved review note"));
  assert.equal(secondReference.path, "src/decision.ts");
  assert(first.text.includes("Keep the original reference."));
  if (hasPicker) {
    assert(
      first.text.includes(longMessage.trim()),
      "long Markdown payload was changed or truncated",
    );
  }

  // An admission receipt does not imply an answer. Explicitly reconcile the
  // only submitted batch and observe the second rail fill from the correlated receipt.
  send("\r:CopydeskReceipts\r");
  await wait("Copydesk · Receipts");
  send("1\r");
  await wait("↑ ▰▰▰▰  ↓ ▰▰▰▰");
  send("\r");
  await capture("conversation-answered");
  console.log("Direct send-all and answered receipt verified");
  if (hasPicker) {
    assert(
      !submitted.messages.some((message: { text: string }) =>
        message.text.includes("Discard this duplicate"),
      ),
    );
    send("\r:CopydeskQueue Send from picker.\r");
    await wait("1 message pending");
    send("\r:CopydeskQueue Another message, not selected.\r");
    await wait("2 messages pending");
    send("\r:CopydeskPending\r");
    await wait("Pending❯");
    send("Send from picker");
    await waitAbsent("Another message, not selected.");
    send("\x13");
    console.log("Requested picker send-all");
    await waitAbsent("Pending❯");
    let viaPicker = await readSubmission();
    for (let i = 0; i < 100 && viaPicker.requestId === submitted.requestId; i++) {
      await pty.pump(50);
      viaPicker = await readSubmission();
    }
    assert.notEqual(viaPicker.requestId, submitted.requestId, "picker send-all did not submit");
    assert.equal(viaPicker.messages.length, 2);
    assert.equal(viaPicker.messages[0]?.text, "Send from picker.");
    assert.equal(viaPicker.messages[1]?.text, "Another message, not selected.");
    await wait("↑ ▰▰▰▰  ↓ ▱▱▱▱");
  }

  // One-off from the ordinary source buffer also gets a native receipt.
  send("\r:3,5CopydeskSend One-off source comment.\r");
  await wait("↑ ▰▱▱▱  ↓ ▱▱▱▱");
  await wait("↑ ▰▰▰▰  ↓ ▱▱▱▱");
  const oneOff = await readSubmission();
  assert.equal(oneOff.messages.length, 1);
  const oneOffMessage = oneOff.messages[0];
  assert.ok(oneOffMessage);
  assert.equal(oneOffMessage.text, "One-off source comment.");
  assert.equal(oneOffMessage.references[0]?.range?.startLine, 3);
  // After delivery, deliberately select an unrelated Codex session and send.
  send("\r:CopydeskSession\r");
  if (hasPicker) {
    await wait("Session❯");
    send("Carrier rate changes\r");
  } else {
    await wait("Session");
    send("1\r");
    await wait("Connected to  Carrier rate changes");
    send("\r");
  }

  await waitAbsent("Session❯");
  await wait("●  Carrier rate changes · codex-fi");
  await capture("conversation-codex-target");
  send("\r:CopydeskSend Send to the new target.\r");
  await wait("↑ ▰▱▱▱  ↓ ▱▱▱▱");
  await wait("↑ ▰▰▰▰  ↓ ▱▱▱▱");
  const switched = await readSubmission();
  assert.equal(switched.target?.conversationId, "codex-fixture");
  // Smoke the actual Neovim lifecycle with controlled transport outcomes:
  // definitive failure leaves the draft editable; uncertainty prevents replay.
  send("\r:CopydeskQueue Reject this message.\r");
  await wait("1 message pending");
  send("\r:CopydeskSendAll\r");
  await wait("↑ ▰▱▱▱  ↓ ▱▱▱▱");
  await wait("Fixture rejected the input");
  await capture("conversation-error");
  // The native message area can request acknowledgement for a long error.
  send("\r");
  await wait("1 pending · rejected");
  const rejectedAttempts = Number(await readFile(`${submissionPath}.attempts`, "utf8"));
  send("\r:CopydeskDiscard\r");
  await wait("Discard the Copydesk draft");
  send("d");
  await wait("0 messages pending");
  send("\r:CopydeskQueue Lose this receipt.\r");
  await wait("1 message pending");
  send("\r:CopydeskSendAll\r");
  await wait("Fixture lost the receipt");
  send("\r");
  await wait("1 unconfirmed");
  send("\r:CopydeskSendAll\r");
  await wait("Reconcile the pending submission");
  assert.equal(Number(await readFile(`${submissionPath}.attempts`, "utf8")), rejectedAttempts + 1);
  send("\r:CopydeskLog\r");
  // The additional connection scenarios can make the native message log
  // paginate. Jump to the latest entries, where both failures are recorded.
  for (let i = 0; i < 100; i++) {
    await pty.pump(50);
    await screen.settled();
    if (feedError !== undefined) {
      throw new Error("Terminal feed failed", { cause: feedError });
    }

    const display = screen.display.join("\n");
    if (
      display.includes("Fixture rejected the input") &&
      display.includes("Fixture lost the receipt")
    ) {
      break;
    }

    if (display.includes("-- More --")) {
      send("G");
      break;
    }
  }
  await wait("Fixture rejected the input");
  await wait("Fixture lost the receipt");
  await capture("conversation-log");
  console.log(
    "PASS smoke scenarios: sending progress, rejected input retained, uncertain delivery cannot replay, both errors logged",
  );
  console.log(
    "PASS native Neovim composer: zero/single/multiple target discovery, lazy connection, draft lock, captured unsaved reference, " +
      (hasPicker ? "FZF-Lua edit/delete and picker send-all, " : "") +
      "multi-buffer quick send-all (fixture transport)",
  );
} finally {
  await pty.close();
  await rm(project, { recursive: true, force: true });
}
