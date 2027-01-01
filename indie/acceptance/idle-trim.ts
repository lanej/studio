import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
  type ContextWithSystemEvent,
  createAgentSessionFromServices,
  createAgentSessionServices,
  createReadToolDefinition,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import studio from "../extension.ts";
import { nativeBaselineType } from "../openspec/cli.ts";
import {
  applyOmissions,
  artifactOmissionType,
  cacheExpired,
  recoverOutput,
  recoveryTool,
  retainArtifactOmissions,
  selectOmissions,
} from "../sessions/idle-trim.ts";

import {
  compactShellResults,
  readRetainedOutput,
  retainedOutputTool,
  shellReceipt,
  shellReceiptType,
} from "../sessions/shell-context.ts";

const modelId = "gpt-5.3-codex";
const decision = "Keep the parcel ID format unchanged.";
const prompt = "What decision did we make about the parcel ID?";
const promptPatch = "Apply the additional project instructions from this point onward.";
const usage = {
  input: 0,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 1,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(timestamp: number, content: AssistantMessage["content"]): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "openai-responses",
    provider: "openai",
    model: modelId,
    usage,
    stopReason: content.some((item) => item.type === "toolCall") ? "toolUse" : "stop",
    timestamp,
  };
}

const model: Model<"openai-responses"> = {
  id: modelId,
  name: "Fixture",
  api: "openai-responses",
  provider: "openai",
  baseUrl: "http://localhost",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 400_000,
  maxTokens: 10_000,
  promptCache: { short: 300, long: 3600 },
};

await test("cache expiry follows request start, retention tier and later successful warming", () => {
  const session = SessionManager.inMemory(".");
  const started = Date.now() - 1000;
  const previous = { ...assistant(started, [{ type: "text", text: "Settled" }]), durationMs: 600_000 };
  session.appendMessage(previous);
  const config = { enabled: true, cacheTtlMsByRoute: {} };
  const check = (elapsedMs: number, ttlMs: number | undefined) =>
    cacheExpired(session.getBranch(), model, config, { message: previous, ttlMs }, started + elapsedMs);
  assert.equal(check(299_999, 300_000), false);
  assert.equal(check(300_000, 300_000), true);
  assert.equal(check(600_000, 300_000), true, "A long response consumes the request's cache lifetime");
  assert.equal(check(3_599_999, 3_600_000), false);
  assert.equal(check(3_600_000, 3_600_000), true);
  assert.equal(cacheExpired(session.getBranch(), model, config, undefined, started + 300_000), false);
  assert.equal(cacheExpired(session.getBranch(), model, config, undefined, started + 3_600_001), true);

  const noMetadata = { ...model };
  delete noMetadata.promptCache;
  assert.equal(cacheExpired(session.getBranch(), noMetadata, config, undefined, started + 3_600_000), false);
  const configured = { ...config, cacheTtlMsByRoute: { [`openai/${modelId}`]: 300_000 } };
  assert.equal(cacheExpired(session.getBranch(), noMetadata, configured, undefined, started + 300_000), true);
  assert.equal(
    cacheExpired(session.getBranch(), { ...model, id: "other-route" }, config, undefined, started + 3_600_000),
    false,
  );

  const refresh = session.appendUsage("cache_warm", model.provider, model.id, usage);
  const warmedAt = Date.parse(refresh.timestamp) - started;
  assert.equal(check(warmedAt + 299_999, 300_000), false);
  assert.equal(check(warmedAt + 300_000, 300_000), true);
  session.appendMessage(previous);
  assert.equal(check(300_000, 300_000), false, "A refresh during streaming may be persisted before the response");
});

function seedSession(cwd: string, { ageMs = 3_601_000, large = true } = {}) {
  const session = SessionManager.create(cwd, cwd);
  const since = Date.now() - ageMs;
  const user = (text: string) => session.appendMessage({ role: "user", content: text, timestamp: since });
  const answer = () => session.appendMessage(assistant(since, [{ type: "text", text: "Acknowledged." }]));
  const sourceText = `${"M ✈ ".repeat(3_999)}END🚚\nconst uniqueEvidence = 'parcel-id-format';\n${"source line\n".repeat(1500)}`;
  const recoveryPath = "parcel.ts";
  const { name, description, parameters } = createReadToolDefinition(cwd);
  session.appendMessage({
    role: "system",
    content: "You are the lead for this project.",
    toolsAdded: [{ name, description, parameters }],
    timestamp: since,
  });
  const read = (id: string, path: string, text: string, name = "read") => {
    session.appendMessage(assistant(since, [{ type: "toolCall", id, name, arguments: { path } }]));
    return session.appendMessage({
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      content: [{ type: "text", text }],
      isError: false,
      timestamp: since,
    });
  };
  user(decision);
  const recoverId = read("call_source", recoveryPath, sourceText);
  const duplicate = "Same file text.\n".repeat(1600);
  if (large) {
    read("call_duplicate", "duplicate.ts", duplicate);
    read("call_latest", "duplicate.ts", duplicate);
    for (let i = 0; i < 7; i++)
      read(`call_bulk_${String(i)}`, `bulk-${String(i)}.ts`, "Generated source line.\n".repeat(1800));
    read("call_instructions", "AGENTS.md", "Preserved project instruction.\n".repeat(170));
    read("call_external", "logs", "Unrepeatable command evidence.\n".repeat(170), "bash");
  }
  answer();
  session.appendMessage({ role: "system", content: promptPatch, timestamp: since });
  user("First recent exchange");
  read("call_recent", "recent.ts", "Recent read.\n".repeat(440));
  answer();
  user("Last settled exchange");
  const lastAnswerId = answer();
  const path = session.getSessionFile();
  assert.ok(path !== undefined);
  return { path, recoverId, recoveryPath, sourceText, lastAnswerId };
}

await test("a large history must offer sufficient independently recoverable output", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "studio-idle-trim-policy-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const seed = seedSession(dir, { large: false });
  const session = SessionManager.open(seed.path);
  session.appendMessage({ role: "user", content: "Current prompt", timestamp: Date.now() });
  session.appendCustomMessageEntry("retained-evidence", "protected text\n".repeat(20_000), false);
  const branch = session.getBranch();
  const messages = session.buildSessionProjection().messages;
  const readTools = new Set(["read"]);
  const omissions = selectOmissions(messages, branch, dir, readTools, new Map());
  assert.ok(omissions.size > 0);
  const projected = applyOmissions(messages, omissions);
  const patches = messages.flatMap((message, index) => (message.role === "system" ? [{ message, index }] : []));
  assert.ok(patches.some(({ message }) => message.content === promptPatch));
  for (const { message, index } of patches) assert.equal(projected[index], message);
  const disputed = messages.map((message) =>
    message.role === "toolResult" && message.toolCallId === "call_source"
      ? { ...message, content: [{ type: "text" as const, text: "Changed evidence. ".repeat(2200) }] }
      : message,
  );
  assert.equal(selectOmissions(disputed, branch, dir, readTools, new Map()).size, 0);
  const edited = [
    ...branch,
    {
      type: "context_edit" as const,
      id: "edited",
      parentId: null,
      timestamp: new Date().toISOString(),
      targetId: seed.recoverId,
      replacement: null,
    },
  ];
  assert.equal(selectOmissions(messages, edited, dir, readTools, new Map()).size, 0);
});

await test("OpenSpec projection retains removed evidence and recovers only proven reads on the selected branch", () => {
  const cwd = process.cwd();
  const session = SessionManager.inMemory(cwd);
  const artifact = "openspec/changes/staging/tasks.md";
  const retained = "Keep the staging test within the operator's agreed scope.\n".repeat(25);
  const rationale = "Retention remains unresolved pending the operations report.";
  const old = retained + rationale + "\n";
  const present = retained + "The task now checks the staging receipt.\n";
  const digest = (text: string) => createHash("sha256").update(text).digest("hex");
  const baseline = (text: string) => ({
    discovery: "staging",
    artifacts: [{ kind: "tasks", path: artifact, digest: digest(text) }],
  });
  const user = (text: string) => session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  const read = (id: string, text: string, limit?: number) => {
    session.appendMessage(
      assistant(Date.now(), [
        {
          type: "toolCall",
          id,
          name: "read",
          arguments: { path: artifact, ...(limit === undefined ? {} : { limit }) },
        },
      ]),
    );
    return session.appendMessage({
      role: "toolResult",
      toolCallId: id,
      toolName: "read",
      content: [{ type: "text", text }],
      isError: false,
      timestamp: Date.now(),
    });
  };
  const select = (current = present) =>
    selectOmissions(session.buildSessionProjection().messages, session.getBranch(), cwd, new Set(["read"]), new Map(), {
      project: cwd,
      baseline: baseline(current),
    });

  user("Capture the original plan.");
  const source = read("original", old);
  session.appendCustomEntry(nativeBaselineType, baseline(old));
  user("Open the current plan.");
  read("partial", present, 30);
  user("Continue discussing the plan.");
  user("Reconcile the receipt check.");
  assert.equal(select().size, 0, "A limited read cannot establish the current full revision");
  read("current", present);
  assert.equal(select(present + "External change.\n").size, 0, "An external edit invalidates the replacement anchor");
  const omissions = select();
  assert.deepEqual([...omissions.keys()], ["original"]);
  const messages = session.buildSessionProjection().messages;
  assert.deepEqual(
    applyOmissions(messages, omissions)
      .map((message, index) => (message === messages[index] ? undefined : message.role))
      .filter(Boolean),
    ["toolResult"],
  );
  const replacement = omissions.get("original")?.replacement.content[0];
  assert(replacement?.type === "text");
  assert(replacement.text.includes(rationale), "Removed rationale must remain model-visible");
  assert(!replacement.text.includes(retained), "Shared artifact text should be sent only once");

  const context = { project: cwd, baseline: baseline(present) };
  const unchanged = () => true;
  assert.equal(retainArtifactOmissions(messages, omissions, context, unchanged).size, 1);
  const newer = { ...context, baseline: baseline(present + "External change.\n") };
  assert.equal(retainArtifactOmissions(messages, omissions, newer, unchanged).size, 0);
  assert.equal(retainArtifactOmissions(messages, omissions, context, () => false).size, 0);
  const withoutAnchor = messages.filter((message) => message.role !== "toolResult" || message.toolCallId !== "current");
  assert.equal(retainArtifactOmissions(withoutAnchor, omissions, context, unchanged).size, 0);

  const beforeReceipt = session.getBranch();
  session.appendCustomEntry(artifactOmissionType, {
    discovery: "staging",
    entries: [{ id: source, digest: digest(old) }],
  });
  const branch = session.getBranch();
  assert.equal(recoverOutput(branch, new Map(), source, 0, "staging").text, old);
  assert.throws(() => recoverOutput(beforeReceipt, new Map(), source, 0, "staging"), /No omitted tool output/u);
  assert.throws(() => recoverOutput(branch, new Map(), source, 0, "another-change"), /No omitted tool output/u);
});

await test("retained shell queries share branch, receipt and exact-text authority", () => {
  const session = SessionManager.inMemory(".");
  const text = "original receipt 🧪\n".repeat(2_000);
  session.appendMessage({ role: "user", content: "Inspect the complete receipt log.", timestamp: Date.now() });
  const priorBranch = session.getBranch();
  session.appendMessage(
    assistant(Date.now(), [
      { type: "toolCall", id: "shell-original", name: "bash", arguments: { command: "cat receipt" } },
    ]),
  );
  const result = {
    role: "toolResult" as const,
    toolCallId: "shell-original",
    toolName: "bash",
    content: [{ type: "text" as const, text }],
    isError: false,
    timestamp: Date.now(),
  };
  const proof = shellReceipt(result);
  assert(proof !== undefined);
  session.appendCustomEntry(shellReceiptType, proof);
  const entryId = session.appendMessage(result);
  const branch = session.getBranch();
  const messages = session.buildSessionProjection().messages;
  assert.deepEqual(readRetainedOutput(branch, entryId), { output: text });
  assert.throws(() => readRetainedOutput(priorBranch, entryId), /No verified retained shell output/u);
  assert.throws(() => readRetainedOutput(branch, "unknown"), /No verified retained shell output/u);
  assert.throws(
    () =>
      readRetainedOutput(
        branch.filter((entry) => entry.type !== "custom"),
        entryId,
      ),
    /No verified retained shell output/u,
  );
  const changed = branch.map((entry) =>
    entry.id === entryId
      ? {
          ...entry,
          type: "message" as const,
          message: { ...result, content: [{ type: "text" as const, text: "changed" }] },
        }
      : entry,
  );
  assert.throws(() => readRetainedOutput(changed, entryId), /No verified retained shell output/u);
  const shortened = compactShellResults(messages, branch, recoveryTool, true).at(-1);
  assert(shortened?.role === "toolResult" && shortened.content[0]?.type === "text");
  assert(shortened.content[0].text.includes(retainedOutputTool));
  assert(!shortened.content[0].text.includes(text));
  assert.deepEqual(session.buildSessionProjection().messages, messages);
  session.appendContextEdit(entryId, { content: "edited" });
  assert.throws(() => readRetainedOutput(session.getBranch(), entryId), /No verified retained shell output/u);
});

const providerInput = z.looseObject({ input: z.array(z.looseObject({ type: z.string().optional() })) });

function declaresRecovery(request: unknown): boolean {
  return z
    .array(z.looseObject({ name: z.string() }))
    .parse(providerInput.parse(request)["tools"])
    .some((tool) => tool.name === recoveryTool);
}

function toolOutput(request: unknown, id: string): string {
  const item = providerInput
    .parse(request)
    .input.find((item) => item.type === "function_call_output" && item["call_id"] === id);
  assert.ok(
    item,
    `Expected result for ${id}. Sent calls: ${providerInput
      .parse(request)
      .input.map((item) => item["call_id"])
      .filter((id) => typeof id === "string")
      .join(", ")}`,
  );
  const output = item["output"];
  return typeof output === "string"
    ? output
    : z
        .array(z.object({ text: z.string() }))
        .parse(output)
        .map(({ text }) => text)
        .join("\n");
}

function event(type: string, data: object): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
}

function reply(callId?: string, argumentsValue: object = {}) {
  return callId !== undefined
    ? {
        type: "function_call" as const,
        name: recoveryTool,
        call_id: callId,
        id: `fc_${callId}`,
        arguments: JSON.stringify(argumentsValue),
      }
    : {
        type: "message" as const,
        id: "msg_fixture",
        role: "assistant",
        content: [{ type: "output_text", text: "Acknowledged.", annotations: [] }],
      };
}

await test(
  "daily lead trims the expired request and recovers original output through Pi",
  { timeout: 20_000 },
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-idle-trim-"));
    const former = { config: process.env["STUDIO_CONFIG"], state: process.env["STUDIO_STATE_DIR"] };
    const configPath = join(cwd, "studio.toml");
    process.env["STUDIO_CONFIG"] = configPath;
    process.env["STUDIO_STATE_DIR"] = join(cwd, "state");
    t.after(async () => {
      if (former.config === undefined) delete process.env["STUDIO_CONFIG"];
      else process.env["STUDIO_CONFIG"] = former.config;
      if (former.state === undefined) delete process.env["STUDIO_STATE_DIR"];
      else process.env["STUDIO_STATE_DIR"] = former.state;
      await rm(cwd, { recursive: true, force: true });
    });

    const requests: { body: unknown; estimatedTokens: number }[] = [];
    const replies: ReturnType<typeof reply>[] = [];
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = providerInput.parse(JSON.parse(Buffer.concat(chunks).toString()));
        const estimatedTokens = Math.ceil(JSON.stringify(body.input).length / 4);
        requests.push({ body, estimatedTokens });
        const item = replies.shift();
        const input = JSON.stringify(body.input);
        if (
          item?.type === "message" &&
          input.includes(prompt) &&
          input.includes(decision) &&
          JSON.stringify(body.input.at(-1)).includes(prompt)
        ) {
          item.content[0] = { type: "output_text", text: decision, annotations: [] };
        }
        const delta = item?.type === "message" ? item.content[0]?.text : undefined;
        const stream =
          delta !== undefined && delta !== ""
            ? event("response.output_item.added", { output_index: 0, item: { ...item, content: [] } }) +
              event("response.output_text.delta", { output_index: 0, delta })
            : "";
        response.writeHead(item === undefined ? 400 : 200, { "Content-Type": "text/event-stream" });
        response.end(
          item !== undefined
            ? stream +
                event("response.output_item.done", { output_index: 0, item }) +
                event("response.completed", {
                  response: {
                    id: `resp_${String(requests.length)}`,
                    status: "completed",
                    output: [item],
                    usage: { input_tokens: estimatedTokens, output_tokens: 1, total_tokens: estimatedTokens + 1 },
                  },
                })
            : "Unexpected provider request",
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const modelsPath = join(cwd, "models.json");
    await writeFile(
      modelsPath,
      JSON.stringify({
        providers: {
          openai: {
            api: model.api,
            baseUrl: `http://127.0.0.1:${String(address.port)}`,
            apiKey: "fixture",
            models: [{ id: modelId, promptCache: model.promptCache }],
          },
        },
      }),
    );
    const seed = seedSession(cwd);
    const original = await readFile(seed.path, "utf8");
    await writeFile(join(cwd, seed.recoveryPath), "The source changed after the original read.");

    async function open(name: string, enabled: boolean, transcript = seed.path) {
      const dir = join(cwd, name);
      await mkdir(dir);
      const path = join(dir, "conversation.jsonl");
      await cp(transcript, path);
      await writeFile(
        configPath,
        `[idleCompaction]\nenabled = false\n[delegation]\nenabled = false\n[lsp]\nenabled = false\n[lead.tools]\ncompact_shell_results = false\n${enabled ? "" : "[idleTrim]\nenabled = false\n"}`,
      );
      const modelRuntime = await ModelRuntime.create({
        modelsPath,
        authPath: join(dir, "auth.json"),
        refreshOnCreate: false,
      });
      const selected = modelRuntime.getModel("openai", modelId);
      assert.ok(selected);
      const contexts: ContextWithSystemEvent["messages"][] = [];
      const services = await createAgentSessionServices({
        cwd,
        agentDir: dir,
        modelRuntime,
        settingsManager: SettingsManager.inMemory({
          retry: { enabled: false },
          cacheWarming: "off",
          compaction: { enabled: false },
        }),
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          extensionFactories: [
            studio,
            (pi) => {
              pi.on("context_with_system", (event) => {
                contexts.push(event.messages);
              });
            },
          ],
        },
      });
      const { session } = await createAgentSessionFromServices({
        services,
        model: selected,
        sessionManager: SessionManager.open(path),
      });
      t.after(() => {
        session.dispose();
      });
      const errors: string[] = [];
      await session.bindExtensions({
        mode: "tui",
        onError: (event) => errors.push(`${event.event}: ${event.error}`),
      });
      return { session, path, errors, contexts };
    }

    async function firstVisibleText(session: Awaited<ReturnType<typeof open>>["session"], prompt: string) {
      const start = performance.now();
      let latency: number | undefined;
      let answer: AssistantMessage | undefined;
      const off = session.subscribe((event) => {
        if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta")
          latency ??= performance.now() - start;
        if (event.type === "message_end" && event.message.role === "assistant") answer = event.message;
      });
      try {
        await session.prompt(prompt);
      } finally {
        off();
      }
      assert.ok(latency !== undefined);
      assert.ok(answer);
      assert.equal(answer.content[0]?.type === "text" ? answer.content[0].text : undefined, decision);
      return { latency, usage: answer.usage };
    }

    const control = await open("control", false);
    replies.push(reply());
    const before = await firstVisibleText(control.session, prompt);
    const controlRequest = requests[0];
    assert.ok(controlRequest);
    assert.equal(toolOutput(controlRequest.body, "call_source"), seed.sourceText);
    assert.equal(declaresRecovery(controlRequest.body), false);
    assert.deepEqual(control.errors, []);

    const treatment = await open("treatment", true);
    const nextRequest = () => requests.length;
    replies.push(reply());
    await treatment.session.prompt("Automated continuation", { source: "extension" });
    const automated = requests[1];
    assert.ok(automated);
    assert.equal(toolOutput(automated.body, "call_source"), seed.sourceText);
    assert.equal((await treatment.session.navigateTree(seed.lastAnswerId)).cancelled, false);

    replies.push(reply());
    const after = await firstVisibleText(treatment.session, prompt);
    const trimmed = requests[2];
    assert.ok(trimmed);
    assert.deepEqual(treatment.errors, []);
    assert.equal(declaresRecovery(trimmed.body), true);
    const omission = toolOutput(trimmed.body, "call_source");
    assert.match(omission.slice(0, 120), /Older file read omitted/u);
    assert.ok(omission.includes(seed.recoverId));
    assert.ok(trimmed.estimatedTokens + 8_000 < controlRequest.estimatedTokens);
    assert.ok(JSON.stringify(trimmed.body).includes(decision));
    assert.match(toolOutput(trimmed.body, "call_duplicate"), /identical, newer read/u);
    assert.match(toolOutput(trimmed.body, "call_latest"), /^Same file text/u);
    assert.match(toolOutput(trimmed.body, "call_instructions"), /^Preserved project instruction/u);
    assert.match(toolOutput(trimmed.body, "call_external"), /^Unrepeatable command evidence/u);
    assert.match(toolOutput(trimmed.body, "call_recent"), /^Recent read/u);
    const existingPatch = (context: ContextWithSystemEvent["messages"] | undefined) =>
      context?.findIndex(
        (message) => message.role === "system" && JSON.stringify(message.content).includes(promptPatch),
      );
    const controlPatch = existingPatch(control.contexts[0]);
    assert.ok(controlPatch !== undefined && controlPatch !== -1);
    assert.equal(existingPatch(treatment.contexts[1]), controlPatch);

    const followUp = nextRequest();
    replies.push(
      reply("call_recover", { entryId: seed.recoverId }),
      reply("call_page_two", { entryId: seed.recoverId, cursor: 15_999 }),
      reply("call_page_three", { entryId: seed.recoverId, cursor: 31_999 }),
      reply(),
    );
    await treatment.session.prompt("Recover the earlier source text.");
    assert.equal(toolOutput(requests[followUp]?.body, "call_source"), omission);
    const pageOne = toolOutput(requests[followUp + 1]?.body, "call_recover");
    const pageTwo = toolOutput(requests[followUp + 2]?.body, "call_page_two");
    const pageThree = toolOutput(requests[followUp + 3]?.body, "call_page_three");
    assert.ok(pageOne.endsWith("\nContinue with cursor 15999."));
    assert.ok(pageTwo.endsWith("\nContinue with cursor 31999."));
    assert.equal(
      pageOne.replace(/\nContinue with cursor 15999\.$/u, "") +
        pageTwo.replace(/\nContinue with cursor 31999\.$/u, "") +
        pageThree,
      seed.sourceText,
    );

    const afterEdit = nextRequest();
    const afterEditContextIndex = treatment.contexts.length;
    treatment.session.sessionManager.appendContextEdit(seed.recoverId, { content: seed.sourceText });
    replies.push(reply("call_edited", { entryId: seed.recoverId }), reply());
    await treatment.session.prompt("Check an old reference after a context edit.", { source: "extension" });
    const afterEditContext = treatment.contexts[afterEditContextIndex];
    const editedResult = afterEditContext?.find(
      (message) => message.role === "toolResult" && message.toolCallId === "call_source",
    );
    assert.equal(
      editedResult?.role === "toolResult" && editedResult.content[0]?.type === "text"
        ? editedResult.content[0].text
        : undefined,
      seed.sourceText,
    );
    assert.match(toolOutput(requests[afterEdit + 1]?.body, "call_edited"), /No omitted tool output/u);

    assert.equal((await treatment.session.navigateTree(seed.lastAnswerId)).cancelled, false);
    const navigated = nextRequest();
    replies.push(reply("call_stale", { entryId: seed.recoverId }), reply());
    await treatment.session.prompt("Check an old reference after navigation.", { source: "extension" });
    assert.equal(toolOutput(requests[navigated]?.body, "call_source"), seed.sourceText);
    assert.match(toolOutput(requests[navigated + 1]?.body, "call_stale"), /No omitted tool output/u);
    assert.ok((await readFile(treatment.path, "utf8")).startsWith(original));
    assert.deepEqual(treatment.errors, []);

    const warm = await open("warm", true, seedSession(cwd, { ageMs: 1_000 }).path);
    const warmRequest = nextRequest();
    replies.push(reply(), reply());
    const started = Promise.withResolvers<true>();
    const unsubscribe = warm.session.subscribe((event) => {
      if (event.type === "agent_start") started.resolve(true);
    });
    try {
      const first = warm.session.prompt("Ordinary warm follow-up");
      await started.promise;
      await warm.session.prompt("Queued operator guidance", { streamingBehavior: "followUp" });
      await first;
    } finally {
      unsubscribe();
    }
    assert.equal(toolOutput(requests[warmRequest]?.body, "call_source"), seed.sourceText);
    assert.equal(toolOutput(requests[warmRequest + 1]?.body, "call_source"), seed.sourceText);
    assert.deepEqual(warm.errors, []);

    const small = await open("small", true, seedSession(cwd, { large: false }).path);
    const smallRequest = nextRequest();
    replies.push(reply());
    await small.session.prompt("Small expired conversation");
    assert.equal(toolOutput(requests[smallRequest]?.body, "call_source"), seed.sourceText);
    assert.deepEqual(small.errors, []);

    // Explicit trim is independent of the automatic policy and cache age.
    const manualSeed = seedSession(cwd, { ageMs: 1_000, large: false });
    const manual = await open("manual", false, manualSeed.path);
    const runner = manual.session.extensionRunner;
    const command = runner.getCommand("trim");
    assert.ok(command);
    const manualRequest = nextRequest();
    await command.handler("", runner.createCommandContext());
    assert.equal(nextRequest(), manualRequest, "/trim must not send a model request");
    replies.push(
      reply("call_manual_recover", { entryId: manualSeed.recoverId }),
      reply("call_manual_page_two", { entryId: manualSeed.recoverId, cursor: 15_999 }),
      reply("call_manual_page_three", { entryId: manualSeed.recoverId, cursor: 31_999 }),
      reply(),
    );
    await manual.session.prompt("Recover the earlier source text.");
    const manualOutput = toolOutput(requests[manualRequest]?.body, "call_source");
    assert.match(manualOutput, /Older file read omitted/u);
    assert.ok(manualOutput.includes(manualSeed.recoverId));
    assert.equal(declaresRecovery(requests[manualRequest]?.body), true);
    assert.match(toolOutput(requests[manualRequest]?.body, "call_recent"), /^Recent read/u);
    const manualPageOne = toolOutput(requests[manualRequest + 1]?.body, "call_manual_recover");
    const manualPageTwo = toolOutput(requests[manualRequest + 2]?.body, "call_manual_page_two");
    const manualPageThree = toolOutput(requests[manualRequest + 3]?.body, "call_manual_page_three");
    assert.equal(
      manualPageOne.replace(/\nContinue with cursor 15999\.$/u, "") +
        manualPageTwo.replace(/\nContinue with cursor 31999\.$/u, "") +
        manualPageThree,
      manualSeed.sourceText,
    );
    replies.push(reply());
    const manualFollowUp = nextRequest();
    await manual.session.prompt("Continue without a new trim request.");
    assert.equal(toolOutput(requests[manualFollowUp]?.body, "call_source"), manualOutput);
    await command.handler("", runner.createCommandContext());
    assert.equal((await manual.session.navigateTree(manualSeed.lastAnswerId)).cancelled, false);
    replies.push(reply());
    const manualNavigated = nextRequest();
    await manual.session.prompt("Check that the requested trim did not cross branches.");
    assert.equal(toolOutput(requests[manualNavigated]?.body, "call_source"), manualSeed.sourceText);
    assert.equal(declaresRecovery(requests[manualNavigated]?.body), false);
    assert.deepEqual(manual.errors, []);
    assert.deepEqual(replies, []);

    t.diagnostic(JSON.stringify({ measurement: "Loopback fixture", before, after }));
  },
);
