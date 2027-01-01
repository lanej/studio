import assert from "node:assert/strict";
import { test } from "bun:test";
import { NativePty, OwnedPtyCleanup } from "../acceptance/native-pty.ts";

function cleanupFixture(failures: { signal?: Error; hangup?: Error; quiet?: Error } = {}) {
  const events: string[] = [];
  let masterOpen = true;
  const cleanup = new OwnedPtyCleanup({
    pid: 123,
    leaderIsLive: () => true,
    signal(signal) {
      events.push(signal);
      if (failures.signal !== undefined) {
        throw failures.signal;
      }
    },
    hangup() {
      events.push("hangup");
      if (failures.hangup !== undefined) {
        throw failures.hangup;
      }

      masterOpen = false;
    },
    waitForExit() {
      events.push("wait");
      assert.equal(
        masterOpen,
        false,
        "Waiting on the killed host with its master open can block its exit",
      );
      return Promise.resolve(9);
    },
    verifyGroupQuiet() {
      events.push("quiet");
      return failures.quiet === undefined ? Promise.resolve() : Promise.reject(failures.quiet);
    },
  });
  return { cleanup, events };
}

test("owned PTY orders signal, hangup, wait and group observation, then reuses the settlement", async () => {
  const { cleanup, events } = cleanupFixture();
  const crash = cleanup.settle("crash");
  assert.equal(cleanup.settle("close"), crash);
  assert.equal(await crash, 9);
  assert.equal(cleanup.settle("crash"), crash);
  assert.deepEqual(events, ["SIGKILL", "hangup", "wait", "quiet"]);
  assert.deepEqual(cleanup.receipt, {
    masterCloseAttempted: true,
    masterClosed: true,
    descriptorFailure: undefined,
    signalAttempts: [{ signal: "SIGKILL", accepted: true }],
    groupQuiet: true,
  });
});

test("a rejected signal still closes the owned master and remains the result of later cleanup", async () => {
  const denied = new Error("Signal denied");
  const { cleanup, events } = cleanupFixture({ signal: denied });
  const crash = cleanup.settle("crash");
  await assert.rejects(crash, (error: unknown) => error === denied);
  assert.equal(cleanup.settle("close"), crash);
  assert.deepEqual(events, ["SIGKILL", "hangup"]);
  assert.deepEqual(cleanup.receipt, {
    masterCloseAttempted: true,
    masterClosed: true,
    descriptorFailure: undefined,
    signalAttempts: [{ signal: "SIGKILL", accepted: false, failure: "Error: Signal denied" }],
    groupQuiet: false,
  });
});

test("uncertain hangup is never repeated against a possibly reused descriptor", async () => {
  const { cleanup, events } = cleanupFixture({ hangup: new Error("Descriptor state uncertain") });
  const close = cleanup.settle("close");
  await assert.rejects(close, /hangup failed and cannot be safely repeated/u);
  assert.equal(cleanup.settle("close"), close);
  await assert.rejects(cleanup.settle("crash"), /cleanup already began/u);
  assert.deepEqual(events, ["SIGTERM", "hangup"]);
  assert.deepEqual(cleanup.receipt, {
    masterCloseAttempted: true,
    masterClosed: false,
    descriptorFailure: "Error: Descriptor state uncertain",
    signalAttempts: [{ signal: "SIGTERM", accepted: true }],
    groupQuiet: false,
  });
});

test("a settled host with an uncertain group retains failure without another signal", async () => {
  const uncertain = new Error("Group still has unverified live members");
  const { cleanup, events } = cleanupFixture({ quiet: uncertain });
  const crash = cleanup.settle("crash");
  await assert.rejects(crash, (error: unknown) => error === uncertain);
  assert.equal(cleanup.settle("close"), crash);
  assert.deepEqual(events, ["SIGKILL", "hangup", "wait", "quiet"]);
  assert.equal(cleanup.receipt.masterClosed, true);
  assert.equal(cleanup.receipt.groupQuiet, false);
});

test("a native PTY child dies by SIGKILL and old cleanup cannot close a restored PTY", async () => {
  const argv = [
    process.execPath,
    "-e",
    `console.log("owned PTY ready");
process.stdin.resume();
process.stdin.on("data", (data) => console.log("child-ack:" + Buffer.from(data.toString().trim()).toString("hex")));`,
  ];
  const owned = new NativePty(argv, { columns: 80, rows: 24 });
  let restored: NativePty | undefined;
  const waitFor = async (pty: NativePty, text: string) => {
    const deadline = performance.now() + 3000;
    while (performance.now() < deadline && !pty.raw.includes(text)) {
      await pty.pump();
    }
    assert(pty.raw.includes(text), pty.raw.toString());
  };
  try {
    const terminal = owned.process.terminal;
    assert(terminal !== undefined);
    await waitFor(owned, "owned PTY ready");
    assert.equal(terminal.closed, false);
    assert.deepEqual(await owned.crash(), {
      pid: owned.process.pid,
      signal: "SIGKILL",
      signalAcceptedBeforeHangup: true,
      masterClosedBeforeWait: true,
      masterClosed: true,
      exitCode: -9,
      groupQuiet: true,
    });
    assert(owned.process.signalCode === "SIGKILL" || owned.process.signalCode === 9);
    assert.equal(terminal.closed, true);

    restored = new NativePty(argv, { columns: 80, rows: 24 });
    await waitFor(restored, "owned PTY ready");
    await owned.close();
    const input = "restored-terminal-input";
    const acknowledgment = `child-ack:${Buffer.from(input).toString("hex")}`;
    restored.send(`${input}\r`);
    await waitFor(restored, acknowledgment);
  } finally {
    try {
      await owned.close();
    } finally {
      await restored?.close();
    }
  }
});
