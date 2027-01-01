import assert from "node:assert/strict";
import { z } from "zod";

export const personal = "ORCHIDPERSONAL";
export const project = "COBALTPROJECT";
export const projectCorrection = "TOPAZCORRECTION";
export const lesson =
  "When someone approves a change direction, implement it and wait for separate approval to publish.";
export const relatedSituation = "The team approved the change direction. Is it time to publish?";
export const updated = "INDIGOPERSONAL";
export const terra = "gpt-6.1-terra";
export const inherited = "inherited-reasoning";
export const assigned = "openai.assigned-extractor";
export const privatePreference = "JASPERPRIVATE";
export const oneoff = "COPPERTASK";

const messageSchema = z.looseObject({
  role: z.string().optional(),
  content: z.unknown().optional(),
});
const toolFunction = z.object({ name: z.string(), description: z.string().optional() });
const requestSchema = z.object({
  model: z.string(),
  messages: z.array(messageSchema).optional(),
  input: z.array(messageSchema).optional(),
  instructions: z.string().optional(),
  reasoning: z.object({ effort: z.string().optional() }).optional(),
  reasoning_effort: z.string().optional(),
  stream: z.boolean().optional(),
  tools: z.array(z.union([z.object({ function: toolFunction }), toolFunction])).default([]),
});
const prompts = [
  personal,
  project,
  projectCorrection,
  updated,
  privatePreference,
  oneoff,
  "OLDWINDOWMARKER",
  "ASSISTANTMARKER",
];
const toolResultRoles = new Set(["tool", "function"]);
const promptToRecall = /^.*Probe recall\s+(\S+)/u;
const chunk = { id: "chatcmpl-fixture", created: 0, model: "tiny" };
const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
export const sessionUsageCase = "native-session-usage";

function contentText(content: unknown): string {
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
}

function userText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  return z
    .array(z.object({ text: z.string().optional() }))
    .parse(value)
    .map(({ text }) => text ?? "")
    .join(" ");
}

type LeadPhase = "initial" | "switched";

interface MemoryRequest {
  case: string;
  phase: LeadPhase;
  direct: boolean;
  model: string;
  effort: string | undefined;
  path: string;
  authorization: string | null;
  result: string | undefined;
  memoryPolicy: boolean;
  sharedGuidance: boolean;
  redirectsProjectFacts: boolean;
  invitesProjectNotes: boolean;
  availableTools: string[];
  payloadTokens: string[];
}

interface ModelReply {
  request: MemoryRequest;
  response: Response;
}

function complete(caseName: string, phase: LeadPhase, input: Request, body: unknown): ModelReply {
  const req = requestSchema.parse(body);
  const path = new URL(input.url).pathname;
  const responses = path.endsWith("/responses");
  const messages = responses ? req.input : req.messages;
  assert.ok(messages, "The fixture request is missing messages");
  const history =
    responses && req.instructions !== undefined
      ? [{ role: "system", content: req.instructions }, ...messages]
      : messages;
  const tools = req.tools.map((tool) => ("function" in tool ? tool.function : tool));
  const system = history
    .filter(({ role }) => role === "developer" || role === "system")
    .map(({ content }) => contentText(content))
    .join(" ");
  const user = history.findLast(({ role }) => role === "user");
  assert.ok(user, "The fixture request has no user message");
  const text = userText(user.content);
  const latest = messages.at(-1);
  assert.ok(latest);
  const payload = JSON.stringify(history);
  const direct = ["extract durable memories", "user just corrected", "session is about to"].some(
    (marker) => system.includes(marker),
  );
  const toolFinished = toolResultRoles.has(latest.role ?? "");
  const memoryPolicy = system.includes("Use memory_search for the current situation");
  let content = "Fixture acknowledged. ASSISTANTMARKER";
  let tool: { name: string; args: object } | undefined;

  if (direct) {
    let operations: object[] = [];
    if (caseName === sessionUsageCase) {
      operations = [
        {
          action: "replace",
          target: "user",
          old_text: "12-hour",
          content: "Use 24-hour time in schedules.",
        },
        { action: "remove", target: "user", old_text: "email digest" },
        {
          action: "add",
          target: "memory",
          content: "Confirm delivery times in the recipient's time zone.",
        },
        { action: "add", target: "memory", content: lesson },
        { action: "remove", target: "memory", old_text: "No such note" },
      ];
    } else if (caseName === "correct" && text.includes(updated)) {
      operations = [
        {
          action: "replace",
          target: "user",
          old_text: personal,
          content: `${updated} is the preferred workflow`,
        },
      ];
    } else if (text.includes(projectCorrection)) {
      operations = [{ action: "add", target: "project", content: projectCorrection }];
    } else if (text.includes(privatePreference)) {
      operations = [
        { action: "add", target: "user", content: `${privatePreference} is a personal preference` },
      ];
    } else if (text.includes(personal) && text.includes(project)) {
      operations = [
        { action: "add", target: "memory", content: lesson },
        { action: "add", target: "project", content: `${project} is a repository convention` },
        { action: "add", target: "user", content: `${personal} is a personal preference` },
      ];
    }

    content = JSON.stringify({ operations });
  } else if (!toolFinished) {
    const recall = promptToRecall.exec(text)?.[1]?.replace(/\.+$/u, "");
    if (text.includes("Probe project write")) {
      tool = {
        name: "memory_add",
        args: { target: "project", content: "MANUALPROJECT should be rejected" },
      };
    } else if (text === relatedSituation && memoryPolicy) {
      tool = { name: "memory_search", args: { query: "approval publish" } };
    } else if (recall !== undefined) {
      tool = { name: "memory_search", args: { query: recall } };
    } else if (text.includes("Probe forget")) {
      tool = { name: "memory_remove", args: { old_text: updated, target: "user" } };
    } else if (text.includes("Probe history")) {
      tool = { name: "session_search", args: { query: project } };
    }
  }

  const effort = responses ? req.reasoning?.effort : req.reasoning_effort;
  const request = {
    case: caseName,
    phase,
    direct,
    model: req.model,
    effort,
    path,
    authorization: input.headers.get("authorization"),
    result: toolFinished ? contentText(latest.content) : undefined,
    memoryPolicy,
    sharedGuidance:
      system.includes("Keep the conditions that make the detail apply") &&
      system.includes("Leave repository-specific facts and conventions"),
    redirectsProjectFacts: system.includes('use target "memory" for non-user, non-failure facts'),
    invitesProjectNotes:
      system.includes("durable environment or project facts") ||
      tools.some(
        ({ name, description }) =>
          name === "memory_add" && description?.includes("project structure") === true,
      ),
    availableTools: tools.map(({ name }) => name),
    payloadTokens: prompts.filter((token) => payload.includes(token)),
  };

  const expectedEffort = req.model === assigned ? "medium" : "low";
  if (direct && (caseName === "direct-failure" || (responses && effort !== expectedEffort))) {
    return {
      request,
      response: Response.json(
        {
          error: {
            message: `Fixture memory request rejected: ${expectedEffort} reasoning is required`,
            type: "invalid_request_error",
          },
        },
        { status: 400 },
      ),
    };
  }

  if (responses) {
    assert.equal(tool, undefined, "This Responses fixture does not issue tool calls");
    const item = {
      type: "message",
      id: "msg_fixture",
      role: "assistant",
      content: [{ type: "output_text", text: content, annotations: [] }],
    };
    const packets = [
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id: "resp_fixture",
          status: "completed",
          output: [item],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      },
    ];
    const bodyText = packets
      .map((packet) => `event: ${packet.type}\ndata: ${JSON.stringify(packet)}\n\n`)
      .join("");

    return {
      request,
      response: new Response(bodyText, { headers: { "Content-Type": "text/event-stream" } }),
    };
  }

  const call =
    tool === undefined
      ? undefined
      : {
          id: "call_fixture",
          type: "function",
          function: { name: tool.name, arguments: JSON.stringify(tool.args) },
        };
  const finish_reason = call === undefined ? "stop" : "tool_calls";
  const reportUsage = !(direct && caseName === "unreported");
  const reportedUsage =
    direct && caseName === sessionUsageCase
      ? { prompt_tokens: 1_234_567, completion_tokens: 86_385, total_tokens: 1_320_952 }
      : usage;
  if (req.stream === true) {
    const envelope = { ...chunk, object: "chat.completion.chunk" };
    const delta =
      call === undefined
        ? { role: "assistant", content }
        : { role: "assistant", tool_calls: [{ index: 0, ...call }] };
    const packets = [
      { ...envelope, choices: [{ index: 0, delta, finish_reason: null }] },
      { ...envelope, choices: [{ index: 0, delta: {}, finish_reason }] },
      ...(reportUsage ? [{ ...envelope, choices: [], usage: reportedUsage }] : []),
    ];
    const stream = `${packets.map((packet) => `data: ${JSON.stringify(packet)}\n\n`).join("")}data: [DONE]\n\n`;

    return {
      request,
      response: new Response(stream, { headers: { "Content-Type": "text/event-stream" } }),
    };
  }

  const message =
    call === undefined
      ? { role: "assistant", content }
      : { role: "assistant", content: null, tool_calls: [call] };

  return {
    request,
    response: Response.json({
      ...chunk,
      object: "chat.completion",
      choices: [{ index: 0, message, finish_reason }],
      ...(reportUsage ? { usage: reportedUsage } : {}),
    }),
  };
}

export function loopbackMemoryModel() {
  const requests: MemoryRequest[] = [];
  const failures: unknown[] = [];
  let caseName = "initial";
  let phase: LeadPhase = "initial";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(input) {
      const activeCase = caseName;
      const activePhase = phase;
      try {
        const { request, response } = complete(activeCase, activePhase, input, await input.json());
        requests.push(request);
        return response;
      } catch (error) {
        failures.push(error);

        return Response.json(
          { error: { message: "Unrecognized native fixture request" } },
          { status: 500 },
        );
      }
    },
  });
  const port = server.port;
  assert.ok(port !== undefined);

  return {
    requests,
    failures,
    select(name: string) {
      caseName = name;
      phase = "initial";
    },
    switchLead() {
      phase = "switched";
    },
    models: {
      providers: {
        fixture: {
          baseUrl: `http://127.0.0.1:${String(port)}/v1`,
          api: "openai-completions",
          apiKey: "fixture",
          models: [
            { id: "tiny" },
            {
              id: inherited,
              api: "openai-responses",
              reasoning: true,
              samplingParams: { reasoning: { effort: "high" } },
              samplingParamsByThinkingLevel: { low: { reasoning: { effort: "high" } } },
            },
            {
              id: terra,
              reasoning: true,
              samplingParams: { model: "other-only" },
              samplingParamsByThinkingLevel: { low: { reasoning_effort: "high" } },
            },
            {
              id: "other-endpoint",
              reasoning: true,
              baseUrl: `http://127.0.0.1:${String(port)}/unexpected/v1`,
            },
          ],
        },
        other: {
          baseUrl: `http://127.0.0.1:${String(port)}/unexpected/v1`,
          api: "openai-completions",
          apiKey: "fixture",
          models: [{ id: "tiny" }, { id: "other-only" }],
        },
        "memory-fixture": {
          baseUrl: `http://127.0.0.1:${String(port)}/memory/v1`,
          api: "openai-responses",
          apiKey: "memory-key",
          models: [
            {
              id: assigned,
              reasoning: true,
              thinkingLevelMap: { off: null, minimal: null },
              samplingParams: { model: "other-only", reasoning: { effort: "high" } },
              samplingParamsByThinkingLevel: { medium: { reasoning: { effort: "high" } } },
            },
          ],
        },
        unauthenticated: {
          baseUrl: `http://127.0.0.1:${String(port)}/unauthenticated/v1`,
          api: "openai-responses",
          models: [{ id: assigned, reasoning: true }],
        },
        "bedrock-mantle": {
          baseUrl: `http://127.0.0.1:${String(port)}/disallowed/v1`,
          api: "openai-responses",
          apiKey: "disallowed-key",
          models: [{ id: assigned, reasoning: true }],
        },
      },
    },
    async close() {
      await server.stop(true);
    },
  };
}
