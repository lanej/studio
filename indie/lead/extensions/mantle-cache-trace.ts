import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { z } from "zod";
import { DefaultProvider } from "../../config.ts";

const limit = 16;
const requestSchema = z.looseObject({ model: z.string(), input: z.array(z.unknown()) });
const cacheOptionsSchema = z.object({
  mode: z.enum(["explicit", "implicit"]).optional(),
  ttl: z.literal("30m").optional(),
});
const terminalEvents = ["response.completed", "response.incomplete", "response.failed"] as const;
const terminalEventNames = new Set<string>(terminalEvents);
const count = z.number().int().nonnegative().optional().catch(undefined);
const responseSchema = z.object({
  type: z.enum(terminalEvents),
  response: z.object({
    id: z
      .string()
      .regex(/^[\w-]{1,128}$/u)
      .optional(),
    usage: z
      .object({
        input_tokens: count,
        output_tokens: count,
        input_tokens_details: z
          .object({ cached_tokens: count, cache_write_tokens: count })
          .nullable()
          .optional(),
      })
      .nullable()
      .optional(),
  }),
});
const tracedTools = new Set(["codemode", "draft_plan", "draft_implementation_plan", "update_plan"]);

function fingerprint(value: unknown): bigint {
  return Bun.hash(value === undefined ? "" : JSON.stringify(value));
}

type RequestFingerprint = {
  route: bigint;
  key: bigint;
  options: bigint;
  tools: bigint;
  instructions: bigint;
  generation: bigint;
  items: bigint[];
};

function compare(previous: RequestFingerprint | undefined, current: RequestFingerprint) {
  if (previous === undefined) {
    return null;
  }

  const firstDifferentItem = previous.items.findIndex(
    (item, index) => item !== current.items[index],
  );

  return {
    sameRoute: previous.route === current.route,
    sameCacheKey: previous.key === current.key,
    sameCacheOptions: previous.options === current.options,
    sameTools: previous.tools === current.tools,
    sameInstructions: previous.instructions === current.instructions,
    sameGenerationOptions: previous.generation === current.generation,
    sharedInputItems: firstDifferentItem < 0 ? previous.items.length : firstDifferentItem,
    previousInputIsPrefix: firstDifferentItem < 0,
  };
}

type ReportRow = {
  request: number;
  provider: string;
  model: string;
  region: string | null;
  inputItems: number;
  cacheKeyPresent: boolean;
  cacheMode: "implicit" | "explicit" | null;
  cacheTtl: "30m" | null;
  cacheRetention: "24h" | "in_memory" | null;
  previous: ReturnType<typeof compare>;
  precedingToolResults: { count: number; relevantNames: string[] } | null;
  sincePreviousRequestMs: number | null;
  http: { status: number; requestId: string | null; elapsedMs: number }[];
  terminal: {
    event: string;
    responseId: string | null;
    inputTokens: number | null;
    outputTokens: number | null;
    cacheReadTokens: number | null;
    cacheWriteTokens: number | null;
    elapsedMs: number;
  } | null;
};

export function registerMantleCacheTrace(pi: ExtensionAPI): void {
  const records: ReportRow[] = [];
  let previous: RequestFingerprint | undefined;
  let active: { row: ReportRow; started: number } | undefined;
  let lastRequestAt: number | undefined;
  let sequence = 0;
  let precedingToolResults: ReportRow["precedingToolResults"] = null;
  let stoppedForCacheWarming = false;

  const reset = () => {
    records.length = 0;
    previous = undefined;
    active = undefined;
    lastRequestAt = undefined;
    precedingToolResults = null;
    sequence = 0;
  };
  pi.on("session_start", reset);
  pi.on("session_shutdown", reset);
  pi.on("session_tree", reset);
  pi.on("cache_warming_decision", () => {
    // Pi 1.8 reuses the foreground request callbacks for warming without a request identity.
    stoppedForCacheWarming = true;
    if (active && active.row === records.at(-1)) {
      records.pop();
    }

    active = undefined;
  });
  pi.on("before_agent_start", () => {
    precedingToolResults = null;
  });
  pi.on("turn_end", ({ toolResults }) => {
    precedingToolResults = {
      count: toolResults.length,
      relevantNames: toolResults
        .map(({ toolName }) => toolName)
        .filter((name) => tracedTools.has(name)),
    };
  });

  pi.on("before_provider_request", (event, ctx) => {
    active = undefined;
    if (stoppedForCacheWarming) {
      return;
    }

    const model = ctx.model;
    const payload = requestSchema.safeParse(event.payload);
    if (
      model?.provider !== DefaultProvider.BedrockMantle ||
      model.api !== "openai-responses" ||
      !payload.success ||
      payload.data.model !== model.id
    ) {
      previous = undefined;
      lastRequestAt = undefined;
      return;
    }

    const request = payload.data;
    const cacheOptions = cacheOptionsSchema.safeParse(request["prompt_cache_options"]);
    const retention = request["prompt_cache_retention"];
    const current = {
      route: fingerprint([model.provider, model.api, model.id, model.baseUrl]),
      key: fingerprint(request["prompt_cache_key"]),
      options: fingerprint([request["prompt_cache_options"], retention]),
      tools: fingerprint([request["tools"], request["tool_choice"]]),
      instructions: fingerprint(request["instructions"]),
      generation: fingerprint([request["reasoning"], request["previous_response_id"]]),
      items: request.input.map(fingerprint),
    };
    const now = performance.now();
    const row: ReportRow = {
      request: ++sequence,
      provider: model.provider,
      model: model.id,
      region:
        /^bedrock-mantle\.([a-z0-9-]+)\.api\.aws$/u.exec(
          URL.parse(model.baseUrl)?.hostname ?? "",
        )?.[1] ?? null,
      inputItems: current.items.length,
      cacheKeyPresent: typeof request["prompt_cache_key"] === "string",
      cacheMode: cacheOptions.data?.mode ?? null,
      cacheTtl: cacheOptions.data?.ttl ?? null,
      cacheRetention: retention === "24h" || retention === "in_memory" ? retention : null,
      previous: compare(previous, current),
      precedingToolResults,
      sincePreviousRequestMs: lastRequestAt === undefined ? null : Math.round(now - lastRequestAt),
      http: [],
      terminal: null,
    };
    previous = current;
    lastRequestAt = now;
    records.push(row);
    if (records.length > limit) {
      records.shift();
    }

    active = { row, started: now };
  });

  pi.on("after_provider_response", ({ status, headers }) => {
    if (!active) {
      return;
    }

    const id = headers["x-amzn-requestid"] ?? headers["x-request-id"];
    active.row.http.push({
      status,
      requestId: id !== undefined && /^[\w-]{1,128}$/u.test(id) ? id : null,
      elapsedMs: Math.round(performance.now() - active.started),
    });
  });
  pi.on("provider_stream_event", (event) => {
    if (
      !active ||
      event.provider !== active.row.provider ||
      event.api !== "openai-responses" ||
      event.model !== active.row.model
    ) {
      return;
    }

    const data = event.data;
    if (
      typeof data !== "object" ||
      data === null ||
      !("type" in data) ||
      typeof data.type !== "string" ||
      !terminalEventNames.has(data.type)
    ) {
      return;
    }

    const parsed = responseSchema.safeParse(data);
    if (!parsed.success) {
      return;
    }

    const { response, type } = parsed.data;
    active.row.terminal = {
      event: type,
      responseId: response.id ?? null,
      inputTokens: response.usage?.input_tokens ?? null,
      outputTokens: response.usage?.output_tokens ?? null,
      cacheReadTokens: response.usage?.input_tokens_details?.cached_tokens ?? null,
      cacheWriteTokens: response.usage?.input_tokens_details?.cache_write_tokens ?? null,
      elapsedMs: Math.round(performance.now() - active.started),
    };
    active = undefined;
  });

  pi.registerCommand("mantle-cache-trace", {
    description: "Export recent Mantle cache diagnostics to a new JSON file",
    async handler(argument, ctx) {
      if (argument.trim() === "") {
        ctx.ui.notify("Usage: /mantle-cache-trace PATH", "warning");
        return;
      }

      if (records.length === 0 && !stoppedForCacheWarming) {
        ctx.ui.notify("No Mantle Responses requests captured in this conversation.", "warning");
        return;
      }

      const path = resolve(ctx.cwd, argument.trim());
      await writeFile(
        path,
        `${JSON.stringify({ stoppedForCacheWarming, requests: records }, null, 2)}\n`,
        {
          flag: "wx",
          mode: 0o600,
        },
      );
      ctx.ui.notify(`Saved Mantle cache trace to ${path}`, "info");
    },
  });
}
