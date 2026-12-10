import assert from "node:assert/strict";
import { test } from "node:test";
import { MantleEvidence, mantleSearchRequest } from "../lead/extensions/mantle-web-search.ts";
import { resolveProvider } from "../integrations/providers/descriptor.ts";

const mantle = {
  provider: "bedrock-mantle",
  api: "openai-responses",
  id: "openai.gpt-6.1-sol",
  baseUrl: "https://bedrock-mantle.us-east-1.api.aws/openai/v1",
};
const native = { type: "web_search", external_web_access: false };

await test("hosted search is declared by provider, protocol and model identity", () => {
  assert.deepEqual(resolveProvider(mantle), {
    id: "bedrock-mantle",
    protocol: "openai-responses",
    capabilities: { hostedWebSearch: true },
  });
  assert.equal(resolveProvider({ ...mantle, id: "openai.gpt-5.4" }).capabilities.hostedWebSearch, true);
  for (const model of [
    { ...mantle, id: "openai.gpt-5.3-codex" },
    { ...mantle, id: "openai.gpt-99.0" },
    { ...mantle, id: "anthropic.claude-opus-4-6" },
    { ...mantle, provider: "openai" },
    { ...mantle, api: "openai-completions" },
  ])
    assert.equal(resolveProvider(model).capabilities.hostedWebSearch, false, JSON.stringify(model));
  const router = { ...mantle, baseUrl: "https://router.example.com/v1" };
  assert.deepEqual(resolveProvider(router), resolveProvider(mantle));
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
  assert.deepEqual(mantleSearchRequest(payload, mantle, true), { ...payload, tools: [coding, native] });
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
  const search = { id: "ws_1", type: "web_search_call", status: "completed", action: { type: "search" } };
  evidence.observe({ type: "response.web_search_call.searching", item_id: "ws_1" });
  evidence.observe({ type: "response.output_text.annotation.added", item_id: "msg_1", content_index: 0, annotation });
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
