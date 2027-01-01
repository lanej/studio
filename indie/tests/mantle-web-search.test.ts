import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { test } from "node:test";
import {
  MantleEvidence,
  mantleEvidenceEntry,
  mantleSearchRequest,
  registerMantleWebSearch,
} from "../lead/extensions/mantle-web-search.ts";
import { resolveProvider } from "../integrations/providers/descriptor.ts";

const mantle = {
  provider: "bedrock-mantle",
  api: "openai-responses",
  id: "openai.gpt-6.1-sol",
  baseUrl: "https://bedrock-mantle.us-east-1.api.aws/openai/v1",
};
const native = { type: "web_search", external_web_access: false };

await test("hosted search requires a supported AWS Mantle endpoint and model", () => {
  assert.deepEqual(resolveProvider(mantle), {
    id: "bedrock-mantle",
    protocol: "openai-responses",
    capabilities: { hostedWebSearch: true },
  });
  assert.equal(
    resolveProvider({ ...mantle, id: "openai.gpt-5.4" }).capabilities.hostedWebSearch,
    true,
  );
  for (const model of [
    { ...mantle, id: "openai.gpt-5.3-codex" },
    { ...mantle, id: "openai.gpt-99.0" },
    { ...mantle, id: "anthropic.claude-opus-4-6" },
    { ...mantle, provider: "openai" },
    { ...mantle, api: "openai-completions" },
    { ...mantle, baseUrl: "https://router.example.com/v1" },
    { ...mantle, baseUrl: "https://bedrock-mantle.eu-west-1.api.aws/openai/v1" },
    { ...mantle, baseUrl: "https://bedrock-mantle.us-gov-west-1.api.aws/openai/v1" },
    { ...mantle, baseUrl: "https://bedrock-mantle.us-east-1.api.aws.example.com/openai/v1" },
  ]) {
    assert.equal(resolveProvider(model).capabilities.hostedWebSearch, false, JSON.stringify(model));
  }
  const govCloud = {
    ...mantle,
    id: "openai.gpt-5.6-terra",
    baseUrl: "https://bedrock-mantle.us-gov-west-1.api.aws/openai/v1",
  };
  assert.equal(resolveProvider(govCloud).capabilities.hostedWebSearch, true);
});

await test("hosted search replaces duplicate search declarations without changing local coding tools", () => {
  const coding = { type: "function", name: "read", parameters: {} };
  const payload = {
    model: mantle.id,
    input: [],
    tools: [
      coding,
      { type: "function", name: "web_search" },
      { type: "function", name: "fetch_content" },
      { type: "web_search_preview" },
      { type: "web_search", external_web_access: true },
    ],
  };
  assert.deepEqual(mantleSearchRequest(payload, mantle, true), {
    ...payload,
    tools: [coding, native],
  });
  assert.equal(payload.tools.length, 5, "the provider payload must not be mutated");
  assert.equal(mantleSearchRequest(payload, mantle, false), undefined);
  assert.equal(mantleSearchRequest({ model: mantle.id, input: [] }, mantle, true), undefined);
  assert.equal(mantleSearchRequest({ ...payload, tool_choice: "none" }, mantle, true), undefined);
  assert.equal(mantleSearchRequest({ ...payload, model: "other" }, mantle, true), undefined);
});

await test("streamed and terminal annotations are deduplicated while retaining source spans and search activity", () => {
  const evidence = new MantleEvidence();
  const annotation = {
    type: "url_citation",
    title: "AWS source",
    url: "https://example.com/source",
    start_index: 2,
    end_index: 12,
  };
  const item = { id: "msg_1", type: "message", content: [{ annotations: [annotation] }] };
  const search = {
    id: "ws_1",
    type: "web_search_call",
    status: "completed",
    action: { type: "search" },
  };
  evidence.observe({ type: "response.web_search_call.searching", item_id: "ws_1" });
  evidence.observe({
    type: "response.output_text.annotation.added",
    item_id: "msg_1",
    content_index: 0,
    annotation,
  });
  evidence.observe({ type: "response.output_item.done", item });
  evidence.observe({ type: "response.output_item.done", item: search });
  evidence.observe({
    type: "response.completed",
    response: { output: [search, item], usage: { input_tokens: 10, output_tokens: 2 } },
  });
  assert.deepEqual(evidence.snapshot(), {
    citations: [{ ...annotation, itemId: "msg_1", contentIndex: 0 }],
    searches: [{ id: "ws_1", status: "completed", action: { type: "search" } }],
    usage: { input_tokens: 10, output_tokens: 2 },
  });
  evidence.observe({
    type: "response.output_text.annotation.added",
    item_id: "msg_1",
    annotation: { ...annotation, url: "file:///etc/passwd" },
  });
  assert.equal(evidence.snapshot().citations.length, 1);
});

await test("Pi sends hosted search only when the active lead allows search and retains the provider evidence", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "indie-mantle-fixture-"));
  const originalFetch = globalThis.fetch;
  let supervising = false;
  const sent: unknown[] = [];
  const annotation = {
    type: "url_citation",
    title: "Fixture",
    url: "https://example.com/source",
    start_index: 0,
    end_index: 6,
  };
  const event = (type: string, value: object) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
  const fixtureFetch: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const req = new Request(input, init);
      assert.equal(req.url, `${mantle.baseUrl}/responses`);
      assert.equal(req.method, "POST");
      const request: unknown = await req.json();
      sent.push(request);
      const id = String(sent.length);
      const item = {
        id: `msg_${id}`,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Answer", annotations: [annotation] }],
      };

      return new Response(
        event("response.output_item.added", { output_index: 0, item: { ...item, content: [] } }) +
          event("response.output_text.delta", { output_index: 0, delta: "Answer" }) +
          event("response.output_text.annotation.added", {
            item_id: item.id,
            content_index: 0,
            annotation,
          }) +
          event("response.output_item.done", { output_index: 0, item }) +
          event("response.completed", {
            response: {
              id: `resp_${id}`,
              status: "completed",
              output: [item],
              usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
            },
          }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  try {
    const modelsPath = join(cwd, "models.json");
    await writeFile(
      modelsPath,
      JSON.stringify({
        providers: {
          [mantle.provider]: {
            baseUrl: mantle.baseUrl,
            api: mantle.api,
            apiKey: "fixture",
            models: [
              {
                id: mantle.id,
                reasoning: false,
                input: ["text"],
                contextWindow: 32000,
                maxTokens: 1024,
              },
            ],
          },
        },
      }),
    );
    const modelRuntime = await ModelRuntime.create({
      modelsPath,
      authPath: join(cwd, "auth.json"),
      refreshOnCreate: false,
    });
    const model = modelRuntime.getModel(mantle.provider, mantle.id);
    assert.ok(model);
    const services = await createAgentSessionServices({
      cwd,
      agentDir: cwd,
      modelRuntime,
      settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, cacheWarming: "off" }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [
          (pi) => {
            for (const [name, description] of [
              ["web_search", "Fixture search"],
              ["fetch_content", "Fixture fetch"],
            ] as const) {
              pi.registerTool({
                name,
                label: description,
                description,
                parameters: Type.Object({}),
                execute: () => Promise.reject(new Error("The fixture does not invoke local tools")),
              });
            }
            registerMantleWebSearch(pi, () => supervising);
          },
        ],
      },
    });
    const sessionManager = SessionManager.inMemory(cwd);
    const { session } = await createAgentSessionFromServices({ services, model, sessionManager });
    try {
      await session.bindExtensions({ mode: "tui" });
      globalThis.fetch = fixtureFetch;
      const requestTools = (index: number): unknown => {
        const request = sent[index];
        assert.ok(typeof request === "object" && request !== null);
        return Reflect.get(request, "tools");
      };
      session.setActiveToolsByName(["web_search"]);
      await session.prompt("Find a source.");
      assert.deepEqual(requestTools(0), [native]);
      const retained = sessionManager
        .getEntries()
        .filter((entry) => entry.type === "custom" && entry.customType === mantleEvidenceEntry);
      assert.equal(retained.length, 1);
      assert.match(JSON.stringify(session.state.messages), /Sources \(Bedrock web search\)/u);

      session.setActiveToolsByName(["fetch_content"]);
      await session.prompt("Use the selected retrieval tool.");
      assert.match(JSON.stringify(requestTools(1)), /"name":"fetch_content"/u);
      assert.doesNotMatch(JSON.stringify(requestTools(1)), /external_web_access/u);

      supervising = true;
      session.setActiveToolsByName(["web_search"]);
      await session.prompt("Inspect the handoff.");
      assert.doesNotMatch(JSON.stringify(requestTools(2)), /external_web_access/u);
    } finally {
      session.dispose();
    }
  } finally {
    globalThis.fetch = originalFetch;
    await rm(cwd, { recursive: true, force: true });
  }
});
