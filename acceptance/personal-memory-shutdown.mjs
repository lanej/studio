import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { PersonalMemoryUsage } from "../lead/extensions/personal-memory-usage.ts";
import { registerPersonalMemory } from "../lead/extensions/personal-memory.ts";

const directory = join(process.env.PI_CODING_AGENT_DIR, "studio-personal-memory");
mkdirSync(directory, { mode: 0o700 });
const legacyPath = join(directory, "sessions.db");
const legacy = new Database(legacyPath);
legacy.exec(`
  CREATE TABLE studio_memory_usage (
    provider TEXT, model TEXT, attempts INTEGER, reported INTEGER,
    total INTEGER, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER,
    PRIMARY KEY(provider, model)
  );
  INSERT INTO studio_memory_usage VALUES ('fixture', 'legacy', 3, 2, 30, 20, 10, 0, 0);
`);
legacy.close();

const handlers = new Map();
const commands = new Map();
const pi = {
  on(event, handler) {
    const list = handlers.get(event) ?? [];
    list.push(handler);
    handlers.set(event, list);
  },
  registerTool() {},
  registerCommand(name, command) {
    commands.set(name, command);
  },
};
await registerPersonalMemory(pi);

const started = Promise.withResolvers();
const reply = Promise.withResolvers();
const messages = ["First request", "Second request", "Third request", "Fourth request"].map((text) => ({
  role: "user",
  content: [{ type: "text", text }],
  timestamp: 1,
}));
const history = [
  ...messages,
  { role: "assistant", content: [{ type: "text", text: "VISIBLE_REPLY_MARKER" }] },
  { role: "toolResult", content: [{ type: "text", text: "RAW_TOOL_OUTPUT_MARKER" }] },
];
const ctx = {
  cwd: process.cwd(),
  sessionManager: {
    getSessionFile: () => "/synthetic/session.jsonl",
    getSessionId: () => "fixture",
    getBranch: () => history.map((message) => ({ type: "message", message })),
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
    streamSimple(_model, request) {
      started.resolve(request.messages);
      return { result: () => reply.promise };
    },
  },
  ui: { notify() {} },
};

async function emit(event, payload = {}) {
  for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
}

function usage(model, path = join(directory, "usage.db")) {
  const database = new Database(path, {
    readonly: true,
  });
  try {
    return database.query("SELECT attempts, reported, total FROM studio_memory_usage WHERE model = ?").get(model);
  } finally {
    database.close();
  }
}

for (const message of messages) await emit("message_end", { message });
await emit("turn_end", { message: { role: "assistant", content: [] } });
const extractionMessages = JSON.stringify(await started.promise);
assert.match(extractionMessages, /VISIBLE_REPLY_MARKER/);
assert.doesNotMatch(extractionMessages, /RAW_TOOL_OUTPUT_MARKER/);
assert.deepEqual(usage("late"), { attempts: 1, reported: 0, total: 0 });
await emit("session_shutdown");
reply.resolve({
  stopReason: "stop",
  content: [{ type: "text", text: '{"operations":[]}' }],
  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
});
await setImmediate();
assert.deepEqual(usage("late"), { attempts: 1, reported: 0, total: 0 });
assert.deepEqual(usage("legacy"), { attempts: 3, reported: 2, total: 30 });
assert.equal(usage("late", legacyPath), null);
handlers.clear();
await registerPersonalMemory(pi);
await commands.get("memory").handler("", ctx);
await emit("session_shutdown");
assert.deepEqual(usage("legacy"), { attempts: 3, reported: 2, total: 30 });
const retryDirectory = join(directory, "retry");
mkdirSync(retryDirectory, { mode: 0o700 });
const brokenLegacy = join(retryDirectory, "sessions.db");
writeFileSync(brokenLegacy, "invalid SQLite");
const tracking = new PersonalMemoryUsage();
const warnings = [];
const warn = console.warn;
try {
  console.warn = (message) => warnings.push(message);
  tracking.initialize(retryDirectory);
} finally {
  console.warn = warn;
}
assert.deepEqual(warnings, ["Existing personal memory usage totals could not be imported."]);
assert.equal(tracking.recordAttempt("fixture", "legacy"), true);
tracking.close();
copyFileSync(legacyPath, brokenLegacy);
const retry = new PersonalMemoryUsage();
retry.initialize(retryDirectory);
retry.close();
assert.deepEqual(usage("legacy", join(retryDirectory, "usage.db")), { attempts: 4, reported: 2, total: 30 });

writeFileSync(
  join(process.env.PI_CODING_AGENT_DIR, "hermes-memory-config.json"),
  JSON.stringify({ reviewEnabled: false, flushOnCompact: true, flushOnShutdown: true, flushMinTurns: 1 }),
);
handlers.clear();
const notices = [];
let childCalls = 0;
pi.exec = async () => {
  childCalls++;
  throw new Error("A disabled fallback must not launch a child.");
};
ctx.ui.notify = (message) => notices.push(message);
ctx.modelRegistry.streamSimple = () => ({
  async result() {
    throw new Error("Fixture direct flush rejected");
  },
});
await registerPersonalMemory(pi);
await emit("message_end", { message: messages[0] });
await emit("session_before_compact", { signal: new AbortController().signal });
assert.equal(notices.length, 1);
assert.match(notices[0], /Direct: .*Fixture direct flush rejected/);
assert.match(notices[0], /Subprocess fallback is disabled\. Compaction continues\./);
assert.doesNotMatch(notices[0], /child exited|both transports|llmModelOverride|Raise flushCompactTimeoutMs/);
await emit("session_shutdown");
assert.equal(notices.length, 1, "Shutdown failures remain silent.");
assert.equal(childCalls, 0);
console.log("Shutdown preserves attempts. Legacy totals migrate once, and disabled fallbacks report only the direct failure.");

const productionUsage = {
  input: 18,
  output: 7,
  cacheRead: 2,
  cacheWrite: 0,
  totalTokens: 27,
  cost: { input: 0.01, output: 0.025, cacheRead: 0.005, cacheWrite: 0, total: 0.04 },
};
const extractionResponse = {
  stopReason: "stop",
  provider: "fixture",
  model: "late",
  responseModel: "served-late",
  content: [{ type: "text", text: '{"operations":[]}' }],
  usage: productionUsage,
};
const agentDir = process.env.PI_CODING_AGENT_DIR;
writeFileSync(
  join(agentDir, "models.json"),
  JSON.stringify({
    providers: {
      fixture: {
        baseUrl: "http://127.0.0.1:9/v1",
        api: "openai-completions",
        apiKey: "fixture-key",
        models: [{ id: "late" }],
      },
    },
  }),
);

function extractionEntries(session) {
  return session.getEntries().filter(({ kind }) => kind === "memory_extraction");
}

async function assertUsageAttribution(transition) {
  const awaitShutdown = transition === "quit";
  writeFileSync(
    join(agentDir, "hermes-memory-config.json"),
    JSON.stringify({
      reviewEnabled: !awaitShutdown,
      nudgeInterval: 1,
      flushOnCompact: false,
      flushOnShutdown: awaitShutdown,
      flushMinTurns: 1,
    }),
  );
  const cwd = process.cwd();
  const sessionDir = join(agentDir, "native-sessions");
  const origin = SessionManager.create(cwd, sessionDir);
  for (const message of messages) origin.appendMessage(message);
  const originalFile = origin.getSessionFile();
  assert.ok(originalFile);
  const recipient = SessionManager.create(cwd, sessionDir);
  recipient.appendMessage({ ...messages[0], content: "Another saved session" });
  const recipientFile = recipient.getSessionFile();
  assert.ok(recipientFile);
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  const create = async ({ sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory(),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noContextFiles: true,
        disabledBuiltinExtensions: ["mcp"],
        extensionFactories: [registerPersonalMemory],
      },
    });
    const model = services.modelRuntime.getModel("fixture", "late");
    assert.ok(model);
    services.modelRuntime.streamSimple = () => {
      started.resolve();
      return { result: () => response.promise };
    };
    const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model });
    return { ...created, services, diagnostics: services.diagnostics };
  };
  const runtime = await createAgentSessionRuntime(create, { cwd, agentDir, sessionManager: origin });
  const bind = async (session) => await session.bindExtensions({ mode: "rpc" });
  runtime.setRebindSession(bind);
  await bind(runtime.session);
  const runner = runtime.session.extensionRunner;
  for (const message of messages) await runner.emit({ type: "message_end", message });
  if (awaitShutdown) {
    const shutdown = runtime.dispose();
    await started.promise;
    response.resolve(extractionResponse);
    await shutdown;
  } else {
    await runner.emit({ type: "turn_end", message: { role: "assistant", content: [] } });
    await started.promise;
    assert.deepEqual(extractionEntries(SessionManager.open(originalFile)), []);
    if (transition === "fork") {
      assert.equal((await runtime.fork(origin.getLeafId(), { position: "at" })).cancelled, false);
      assert.notEqual(runtime.session.sessionFile, originalFile);
    } else {
      assert.equal((await runtime.switchSession(recipientFile)).cancelled, false);
      assert.equal(runtime.session.sessionFile, recipientFile);
    }
    const replacementFile = runtime.session.sessionFile;
    if (transition === "resume") assert.equal((await runtime.switchSession(originalFile)).cancelled, false);
    response.resolve(extractionResponse);
    await setImmediate();
    assert.deepEqual(extractionEntries(SessionManager.open(replacementFile)), []);
    if (transition !== "resume") {
      assert.equal(runtime.session.getSessionStats().tokens.total, 0);
      assert.equal((await runtime.switchSession(originalFile)).cancelled, false);
    }
    assert.equal(runtime.session.getSessionStats().tokens.total, 27);
    assert.equal(runtime.session.getSessionStats().cost, 0.04);
    await runtime.dispose();
  }
  assert.deepEqual(
    extractionEntries(SessionManager.open(originalFile)).map(({ model, provider, usage: record }) => ({
      model,
      provider,
      usage: record,
    })),
    [{ model: "served-late", provider: "fixture", usage: productionUsage }],
    `The originating session should contain one native usage entry after ${transition}`,
  );
}

await assertUsageAttribution("switch");
await assertUsageAttribution("fork");
await assertUsageAttribution("resume");
const usageDatabase = join(directory, "usage.db");
writeFileSync(usageDatabase, "invalid SQLite");
await assertUsageAttribution("quit");
console.log("Native session usage follows the originating session across switch, resume and shutdown, even when aggregate storage is unavailable.");
