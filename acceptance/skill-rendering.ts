import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  complete,
  completionSchema,
  fixtureHome,
  messageText,
  outputArgument,
  PiTerminal,
  readJson,
  seedSession,
  temporary,
  tool,
  writeJson,
} from "./pi-terminal-fixture.ts";

const document =
  "# Skill heading\n\n- first item\n- **second item**\n\n[Documentation](https://example.com/skill)\n\n```ts\nconst answer = 42;\n```\n";
const ordinary = "# Ordinary read stays literal\n";
const fallbackCalls = [
  { id: "ordinary-read", args: { path: "ordinary.md" } },
  { id: "missing-read", args: { path: "missing/SKILL.md" } },
  { id: "range-read", args: { path: "skills/demo/SKILL.md", limit: 2 } },
  { id: "truncated-read", args: { path: "large/SKILL.md" } },
];
const transcriptEntry = z.object({ message: z.object({ role: z.string() }).loose().optional() });
const toolResult = z.object({
  toolName: z.string(),
  toolCallId: z.string(),
  isError: z.boolean(),
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  details: z.object({ truncation: z.object({ truncated: z.boolean() }).optional() }).optional(),
});

const outputOption = outputArgument();
if (outputOption === undefined) throw new Error("Usage: bun acceptance/skill-rendering.ts --output DIRECTORY");
const output = resolve(outputOption);
await mkdir(output, { recursive: true });
const home = await temporary("studio-skill-ui-");
const requests: unknown[] = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(incoming) {
    const raw: unknown = await incoming.json();
    const request = completionSchema.parse(raw);
    requests.push(raw);
    assert.equal(
      request.tools?.some(({ function: entry }) => entry.name === "read"),
      true,
      "Native read tool was not offered",
    );
    const step = requests.length;
    if (step === 1) return complete(tool("read", { path: "skills/demo/SKILL.md" }, "skill-read"), "tiny", "tool_calls");
    const last = request.messages.at(-1);
    assert(last !== undefined);
    if (step === 2) {
      assert.equal(messageText(last), document);
      return complete({ role: "assistant", content: "Skill result ready." });
    }
    const fallback = fallbackCalls[step - 3];
    if (fallback !== undefined) return complete(tool("read", fallback.args, fallback.id), "tiny", "tool_calls");
    assert.equal(step, 7);
    assert.match(messageText(last), /Showing lines/u);
    return complete({ role: "assistant", content: "Native read checks complete." });
  },
});

try {
  const port = server.port;
  assert(port !== undefined, "The skill fixture provider did not bind a loopback port");
  const { project, agent, env } = await fixtureHome(home, { port });
  env["LANG"] = "en_US.UTF-8";
  await mkdir(join(project, "skills/demo"), { recursive: true });
  await mkdir(join(project, "large"));
  await writeFile(join(project, "skills/demo/SKILL.md"), document);
  await writeFile(join(project, "ordinary.md"), ordinary);
  await writeFile(join(project, "large/SKILL.md"), "# Truncated raw heading\n".repeat(2200));
  const settingsFile = join(agent, "settings.json");
  const settings = z.looseObject({}).parse(await readJson(settingsFile));
  await writeJson(settingsFile, { ...settings, retry: { enabled: false, maxRetries: 0 } });
  await writeJson(join(agent, "models.json"), {
    providers: {
      fixture: {
        baseUrl: `http://127.0.0.1:${String(port)}/v1`,
        api: "openai-completions",
        apiKey: "fixture",
        models: [{ id: "tiny", contextWindow: 32768, maxTokens: 2048 }],
      },
    },
  });
  const session = (
    await seedSession(
      `
import { SessionManager } from "@earendil-works/pi-coding-agent";
const session = SessionManager.create(${JSON.stringify(project)});
session.appendMessage({ role: "user", content: "Open the native skill-read fixture.", timestamp: Date.now() });
session.appendMessage({
  role: "assistant", content: [{ type: "text", text: "Native fixture ready." }], api: "openai-completions", provider: "fixture",
  model: "tiny", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop", timestamp: Date.now(),
});
console.log(session.getSessionFile());`,
      env,
    )
  ).trim();
  const terminal = new PiTerminal({ project, env, output, session, mode: "regular", columns: 100, rows: 32 });
  try {
    await terminal.contains("Native fixture ready.");
    await terminal.send("Read the representative skill.\r");
    await terminal.contains("Skill result ready.");
    await terminal.contains("[skill] demo");
    assert(!terminal.text().includes("# Skill heading"), terminal.text());
    await terminal.capture("skill-collapsed");
    await terminal.send("\x0f");
    await terminal.contains("const answer = 42;");
    assert(!terminal.text().includes("# Skill heading"), terminal.text());
    assert(!terminal.text().includes("**second item**"), terminal.text());
    await terminal.capture("skill-expanded");
    await terminal.resize(60, 32);
    await terminal.contains("Documentation");
    await terminal.contains("const answer = 42;");
    await terminal.capture("skill-expanded");
    await terminal.send("\x0f");
    await terminal.wait(() => !terminal.text().includes("Skill heading"), "Collapse retains the native compact read");
    await terminal.contains("[skill] demo");
    await terminal.capture("skill-collapsed");
    await terminal.resize(100, 32);
    await terminal.send("Read the fallback fixtures.\r");
    await terminal.contains("Native read checks complete.");
    await terminal.send("\x0f");
    await terminal.contains("[Truncated:");
    await terminal.capture("private-fallbacks");

    const transcript = await readFile(session, "utf8");
    const results = new Map<string, z.infer<typeof toolResult>>();
    for (const line of transcript.trimEnd().split("\n")) {
      const { message } = transcriptEntry.parse(JSON.parse(line));
      if (message?.role !== "toolResult") continue;
      const result = toolResult.parse(message);
      results.set(result.toolCallId, result);
    }
    assert.equal(results.get("skill-read")?.toolName, "read");
    assert.deepEqual(results.get("skill-read")?.content, [{ type: "text", text: document }]);
    assert.deepEqual(results.get("ordinary-read")?.content, [{ type: "text", text: ordinary }]);
    assert.equal(results.get("missing-read")?.isError, true);
    assert.match(results.get("range-read")?.content[0]?.text ?? "", /more lines in file/u);
    assert.equal(results.get("truncated-read")?.details?.truncation?.truncated, true);
    assert.equal(requests.length, 7);
    await writeFile(join(output, "private-transcript.jsonl"), transcript);
    await writeJson(join(output, "private-provider-requests.json"), requests);
    await writeJson(join(output, "proof.json"), {
      nativePi: true,
      producer: "builtin read of SKILL.md with native [skill] header",
      providerRequests: requests.length,
      modelAndPersistedSkillBytesUnchanged: true,
      collapsedExpandedResize: [100, 60],
      ordinaryReadErrorRangeTruncationRetained: true,
      captureMethod: "reconstruction of actual Pi PTY frames",
      externalInference: false,
    });
    console.log(
      "Native builtin skill read, Markdown expansion, collapse and resize, unchanged result bytes, and fallback receipts passed.",
    );
  } finally {
    await terminal.close();
    await writeJson(join(output, "cleanup.json"), {
      ownedPid: terminal.process.pid,
      exited: terminal.process.exitCode !== null || terminal.process.signalCode !== null,
    });
  }
} finally {
  await server.stop(true);
  await rm(home, { recursive: true, force: true });
}
