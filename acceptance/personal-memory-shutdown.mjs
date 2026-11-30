import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import registerMemory from "pi-hermes-memory";

const handlers = new Map();
registerMemory({
  on(event, handler) {
    const list = handlers.get(event) ?? [];
    list.push(handler);
    handlers.set(event, list);
  },
  registerTool() {},
  registerCommand() {},
});

const started = Promise.withResolvers();
const reply = Promise.withResolvers();
const messages = ["First request", "Second request", "Third request"].map((text) => ({
  role: "user",
  content: [{ type: "text", text }],
  timestamp: 1,
}));
const ctx = {
  cwd: process.cwd(),
  sessionManager: {
    getSessionFile: () => "/synthetic/session.jsonl",
    getSessionId: () => "fixture",
    getBranch: () => messages.map((message) => ({ type: "message", message })),
  },
  model: {
    id: "late",
    provider: "fixture",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1",
  },
  modelRegistry: {
    async getApiKeyAndHeaders() {
      return { ok: true, apiKey: "synthetic" };
    },
    streamSimple() {
      started.resolve();
      return { result: () => reply.promise };
    },
  },
  ui: { notify() {} },
};

async function emit(event, payload = {}) {
  for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
}

function usage() {
  const database = new Database(join(process.env.PI_CODING_AGENT_DIR, "studio-personal-memory", "sessions.db"), {
    readonly: true,
  });
  try {
    return database.query("SELECT attempts, reported, total FROM studio_memory_usage").get();
  } finally {
    database.close();
  }
}

for (const message of messages) await emit("message_end", { message });
await emit("turn_end", { message: { role: "assistant", content: [] } });
await started.promise;
assert.deepEqual(usage(), { attempts: 1, reported: 0, total: 0 });
await emit("session_shutdown");
reply.resolve({
  stopReason: "stop",
  content: [{ type: "text", text: '{"operations":[]}' }],
  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
});
await setImmediate();
assert.deepEqual(usage(), { attempts: 1, reported: 0, total: 0 });
console.log("A late extraction reply left its recorded attempt intact after the database closed.");
