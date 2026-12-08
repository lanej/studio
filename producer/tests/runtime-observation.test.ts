import { expect, test } from "bun:test";
import { createReadTool, DEFAULT_MAX_BYTES } from "@earendil-works/pi-coding-agent";
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processStart } from "@lanej/studio/process.ts";
import { changeObservation } from "@lanej/studio/execution/observation.ts";
import { recordedToolResult } from "../runtime/observe-worker.ts";
import { ExecutionPhase, ExecutionStore, executionSchema } from "@lanej/studio/execution/store.ts";

test("only a single read text block preserved verbatim can become a document in replay", () => {
  const text = { type: "text", text: "# Evidence" };
  for (const name of ["read", "base_read"])
    expect(recordedToolResult(name, { content: [text] })).toEqual({ content: text.text, verbatimRead: true });
  expect(recordedToolResult("grep", { content: [text] })).toEqual({ content: text.text });
  expect(recordedToolResult("read", { content: [text, { type: "image" }] })).toEqual({
    content: "# Evidence\n[image result in Pi transcript]",
  });
  expect(recordedToolResult("read", { content: [{ ...text, text: "\x1b[31m# Evidence\x1b[0m" }] })).toEqual({
    content: text.text,
  });
  const details = { truncation: { truncated: true } };
  expect(recordedToolResult("read", { content: [text], details }).details).toEqual(details);
});

test("recorded reads retain CRLF source, explicit ranges and automatic truncation receipts", async () => {
  const directory = mkdtempSync(join(tmpdir(), "studio-crlf-read-"));
  try {
    const path = "example.yml";
    const source = "enabled: true\r\nvalue: 42\r";
    writeFileSync(join(directory, path), source + "\n" + "x".repeat(DEFAULT_MAX_BYTES));
    const read = createReadTool(directory);
    for (const args of [{ path, limit: 2 }, { path }]) {
      const result = await read.execute("fixture", args);
      const block = result.content[0];
      assert.ok(block?.type === "text");
      assert.ok(block.text.startsWith(source + "\n\n["));
      if (args.limit === undefined) {
        expect(result.details).toMatchObject({ truncation: { truncatedBy: "bytes", content: source } });
      }
      const recorded = recordedToolResult("read", result);
      expect(recorded.verbatimRead).toBe(true);
      expect(recorded.content).toBe(block.text);
      assert.deepEqual(recorded.details, result.details);
    }
    for (const control of ["\r", "\0"]) {
      expect(recordedToolResult("read", { content: [{ type: "text", text: `a${control}b\r\nc` }] })).toEqual({
        content: "a b \nc",
      });
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("guidance is fenced by both the runtime launch and the exact Pi child", async () => {
  const directory = mkdtempSync(join(tmpdir(), "studio-observation-"));
  const store = new ExecutionStore(directory);
  const binding = { id: crypto.randomUUID(), token: crypto.randomUUID() };
  const worker = crypto.randomUUID();
  const replacement = crypto.randomUUID();
  try {
    store.saveAttempt(
      executionSchema.parse({
        id: binding.id,
        project: crypto.randomUUID(),
        phase: ExecutionPhase.Running,
        message: "Working",
        launchToken: binding.token,
        pid: process.pid,
        started: await processStart(process.pid),
      }),
    );
    await assert.rejects(
      changeObservation(store, binding, { text: "Keep the check", worker }),
      /recording is unavailable/u,
    );
    store.observation.start(binding);
    store.observation.openWorker(binding, worker);
    expect(store.attempt(binding.id).attendance).toBeUndefined();
    await changeObservation(store, binding, { attendance: "attended" });
    expect(store.attempt(binding.id).attendance).toBe("attended");
    await changeObservation(store, binding, { text: "Keep the check", worker });
    const item = store.observation.take(binding, worker);
    expect(item?.text).toBe("Keep the check");
    expect(store.observation.take(binding, worker)).toBeUndefined();
    expect(store.observation.take(binding, replacement)).toBeUndefined();
    expect(item).toBeDefined();
    if (item === undefined) throw new Error("Expected queued guidance");
    store.observation.stopDelivery(item.id, true);
    expect(store.observation.guidance(binding, worker)[0]?.state).toBe("unconfirmed");
    expect(store.observation.accept(binding, replacement, item.id)).toBeUndefined();
    expect(store.observation.accept(binding, worker, item.id)?.state).toBe("accepted");
    expect(store.observation.accept(binding, worker, item.id)).toBeUndefined();
    store.observation.closeWorker(binding, worker);
    store.observation.openWorker(binding, replacement);
    await assert.rejects(
      changeObservation(store, binding, { text: "Stale text", worker }),
      /worker session has ended/u,
    );
    await changeObservation(store, binding, { text: "Never replay this", worker: replacement });
    const next = crypto.randomUUID();
    store.change(binding.id, (row) => {
      row.launchToken = next;
    });
    await assert.rejects(changeObservation(store, binding, { attendance: "unattended" }), /attempt changed/u);
    store.observation.finish(binding);
    store.observation.start({ id: binding.id, token: next });
    expect(store.observation.launches(binding.id)).toEqual([next, binding.token]);
    expect(store.observation.guidance(binding, null).map((request) => request.state)).toEqual(["expired", "accepted"]);
    expect(store.observation.output(binding, undefined).map((event) => event.text)).toEqual([
      "Attendance set to attended",
    ]);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("legacy transcript rows remain readable and accept new Pi tool cards after upgrade", () => {
  const directory = mkdtempSync(join(tmpdir(), "studio-observation-upgrade-"));
  const binding = { id: crypto.randomUUID(), token: crypto.randomUUID() };
  try {
    const initial = new ExecutionStore(directory);
    initial.observation.start(binding);
    initial.observation.append(binding, { role: "worker", kind: "text", text: "Existing response" });
    initial.close();

    const legacy = new Database(join(directory, "runtime.sqlite"));
    legacy.run("ALTER TABLE runtime_output DROP COLUMN presentation");
    legacy.close();
    const readOnly = new ExecutionStore(directory, true);
    try {
      expect(readOnly.observation.output(binding, undefined)).toMatchObject([{ text: "Existing response" }]);
    } finally {
      readOnly.close();
    }

    const upgraded = new ExecutionStore(directory);
    try {
      const presentation = { kind: "call", id: "call-1", name: "read", args: { path: "example.ts" } } as const;
      upgraded.observation.append(binding, { role: "worker", kind: "call", text: "read example.ts", presentation });
      expect(upgraded.observation.output(binding, undefined)).toMatchObject([
        { text: "Existing response" },
        { text: "read example.ts", presentation },
      ]);
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
