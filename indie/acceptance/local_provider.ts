import assert from "node:assert/strict";
import {
  completionSchema,
  documentReadResult,
  documentRevision,
  messageText,
  READ_TOOL,
  specificationTool,
  type CompletionRequest,
} from "./socrates_fixture.ts";

const model = (provider: string, path: string, apiKey: string, id: string, name: string) => ({
  provider,
  id,
  settings: (port: number) => ({
    baseUrl: `http://127.0.0.1:${String(port)}${path}`,
    api: "openai-completions",
    apiKey,
    models: [
      {
        id,
        name,
        reasoning: false,
        input: ["text"],
        contextWindow: 32768,
        maxTokens: 2048,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  }),
});
export const admittedModel = model(
  "openai-codex",
  "/v1",
  "fixture",
  "gpt-6.1-sol",
  "Local native acceptance fixture",
);
export const alternateModel = model(
  "alternate-fixture",
  "/alternate/v1",
  "alternate-fixture",
  "different-model",
  "Unapproved acceptance fixture",
);

export const textDelta = (content: string) => ({ role: "assistant", content });
export const toolDelta = (id: string, name: string, argumentsValue: unknown) => ({
  role: "assistant",
  tool_calls: [
    {
      index: 0,
      id,
      type: "function",
      function: { name, arguments: JSON.stringify(argumentsValue) },
    },
  ],
});

export type Delta = ReturnType<typeof textDelta> | ReturnType<typeof toolDelta>;

export function toolNames(request: CompletionRequest): Set<string> {
  return new Set(request.tools?.map(({ function: fn }) => fn.name));
}

export const managedAmendment = "Revise just the verification task's acceptance criterion.";
export const managedAcceptance = "Record the successful fixture result.";

function complete(request: CompletionRequest): Delta {
  const messages = request.messages;
  const last = messages.at(-1);
  assert.ok(last, "Completion request has no messages");
  const text = messageText(last);
  const specification = specificationTool(request);
  if (specification !== undefined) {
    const calls = messages.filter(
      ({ tool_calls }) => tool_calls !== undefined && tool_calls.length !== 0,
    ).length;
    return toolDelta(`fixture-spec-${String(calls)}`, specification.name, specification.arguments);
  }

  const reading = documentReadResult(messages);
  const source = reading === undefined ? last : messages.at(-3);
  if (source?.role === "user") {
    const prompt = messageText(source);
    const search = /HL_FIXTURE_(SED|RG)/u.exec(prompt)?.[1];
    if (search !== undefined) {
      const command =
        search === "SED"
          ? "sed -n '1,3p' highlight-fixture.ts"
          : "rg -n --with-filename rgMarker highlight-fixture.ts";
      return toolDelta(`fixture-search-${search}`, "bash", { command });
    }

    const names = toolNames(request);
    if (prompt === managedAmendment) {
      assert(names.has("update_plan") && !names.has("draft_implementation_plan"));
      if (reading === undefined) {
        return toolDelta("fixture-read-amendment", READ_TOOL, {});
      }

      return toolDelta("fixture-amend-plan", "update_plan", {
        expectedRevision: documentRevision(reading, "plan"),
        operations: [{ op: "amend", key: "verify", changes: { acceptance: managedAcceptance } }],
      });
    }

    const refreshed = prompt === "Draft a revised plan without new children.";
    if (
      refreshed ||
      prompt.startsWith("Draft a plan for ") ||
      prompt.startsWith("The operator froze")
    ) {
      assert.ok(names.has(READ_TOOL), [...names].join(", "));
      assert.ok(
        names.has("draft_plan") && !["write", "edit", "bash"].some((name) => names.has(name)),
      );
      if (reading === undefined) {
        return toolDelta("fixture-read-plan", READ_TOOL, {});
      }

      return toolDelta("fixture-draft-plan", "draft_plan", {
        summary: "Plan native fixture delivery",
        expectedRevision: documentRevision(reading, "plan"),
        tasks: refreshed
          ? []
          : [
              {
                key: "inspect",
                title: "Inspect requirements",
                description: "Read fixture",
                acceptance: "Find marker",
                requirements: ["R1"],
                owns: ["README.md"],
              },
              {
                key: "verify",
                title: "Verify result",
                description: "Run fixture check",
                acceptance: "Fixture passes",
                blockedBy: ["inspect"],
                requirements: ["R1"],
              },
            ],
      });
    }

    if (prompt.includes("SUBMIT_WITH_TOOL_accepted")) {
      assert.ok(names.has("task_submit_result"));

      return toolDelta("fixture-task-submit", "task_submit_result", {
        summary: "Acceptance accepted evidence",
      });
    }
  }

  if (last.role === "tool") {
    return textDelta("ACK_TOOL_SUBMITTED");
  }

  return textDelta(`ACK_${/GUIDANCE_[a-z_]+/u.exec(text)?.[0] ?? "ACCEPTED_CONTEXT"}`);
}

export type Respond = (request: CompletionRequest, count: number) => Delta | Promise<Delta>;

export interface LocalProvider {
  port: number;
  requests: CompletionRequest[];
  requestEvidence: unknown[];
  alternateRequests: CompletionRequest[];
  stop: () => Promise<void>;
}

export function startProvider(respond: Respond = complete): LocalProvider {
  const requests: CompletionRequest[] = [];
  const requestEvidence: unknown[] = [];
  const alternateRequests: CompletionRequest[] = [];
  const errors: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 65,
    async fetch(input) {
      try {
        const body: unknown = await input.json();
        requestEvidence.push(body);
        const request = completionSchema.parse(body);
        requests.push(request);
        if (new URL(input.url).pathname.startsWith("/alternate/")) {
          alternateRequests.push(request);
        }

        const delta = await respond(request, requests.length);
        const chunk = (delta: object, finish_reason: string | null) => ({
          id: "fixture-completion",
          object: "chat.completion.chunk",
          created: 1,
          model: admittedModel.id,
          choices: [{ index: 0, delta, finish_reason }],
        });

        return new Response(
          `data: ${JSON.stringify(chunk(delta, null))}\n\ndata: ${JSON.stringify(chunk({}, "tool_calls" in delta ? "tool_calls" : "stop"))}\n\ndata: [DONE]\n\n`,
          { headers: { "Content-Type": "text/event-stream", Connection: "close" } },
        );
      } catch (error) {
        errors.push(error);
        return new Response(String(error), { status: 500 });
      }
    },
  });
  assert.ok(server.port !== undefined);

  return {
    port: server.port,
    requests,
    requestEvidence,
    alternateRequests,
    async stop() {
      await server.stop(true);
      if (errors.length !== 0) {
        throw new AggregateError(errors, "Local provider fixture errors");
      }
    },
  };
}

export function latch() {
  const gate = Promise.withResolvers<undefined>();
  let opened = false;

  return {
    get opened() {
      return opened;
    },
    open() {
      opened = true;
      gate.resolve(undefined);
    },
    async wait(ms: number, description: string) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          gate.promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error(description));
            }, ms);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
