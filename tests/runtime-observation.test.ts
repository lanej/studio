import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processStart } from "../process.ts";
import { changeObservation } from "../execution/observation.ts";
import { ExecutionPhase, ExecutionStore, executionSchema } from "../execution/store.ts";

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
