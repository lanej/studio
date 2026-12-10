import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";

const genericTools = new Set(["web_search", "fetch_content", "get_search_content", "source_check"]);
const hostedTypes = new Set(["web_search", "web_search_preview"]);
const modelVersion = /^openai\.gpt-(\d+)\.(\d+)(?:-[a-z0-9.-]+)?$/u;
const endpoint = /^bedrock-mantle\.(us-east-1|us-east-2|us-west-2|us-gov-west-1)\.api\.aws$/u;
const govModels = new Set(["openai.gpt-5.4", "openai.gpt-5.6-terra", "openai.gpt-5.6-luna"]);

export interface SearchModel {
  provider: string;
  api: string;
  id: string;
  baseUrl: string;
}

export function mantleSearchSupported(model: SearchModel | undefined): boolean {
  if (model?.provider !== "bedrock-mantle" || model.api !== "openai-responses") return false;
  let url: URL;
  try {
    url = new URL(model.baseUrl);
  } catch {
    return false;
  }
  if (
    url.protocol !== "https:" ||
    !endpoint.test(url.hostname) ||
    !/^\/openai\/v1\/?$/u.test(url.pathname) ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.search !== "" ||
    url.hash !== ""
  )
    return false;
  if (url.hostname.includes("us-gov-")) return govModels.has(model.id);
  const match = modelVersion.exec(model.id);
  if (!match) return false;
  const major = Number(match[1]);
  return major > 5 || (major === 5 && Number(match[2]) >= 4);
}

const toolSchema = z.looseObject({
  type: z.string(),
  name: z.string().optional(),
});
const requestSchema = z.looseObject({
  model: z.string(),
  tools: z.array(z.unknown()).optional(),
  tool_choice: z.unknown().optional(),
});

/** Rewrite only an admitted primary model request; auxiliary inference may omit tools. */
export function mantleSearchRequest(payload: unknown, model: SearchModel | undefined, enabled: boolean): unknown {
  if (!enabled || !mantleSearchSupported(model)) return undefined;
  const parsed = requestSchema.safeParse(payload);
  if (!parsed.success || parsed.data.model !== model?.id || parsed.data.tool_choice === "none") return undefined;
  const tools = parsed.data.tools;
  if (!tools) return undefined;
  const retained = tools.filter((value) => {
    const tool = toolSchema.safeParse(value);
    if (!tool.success) return true;
    const localSearch = tool.data.type === "function" && genericTools.has(tool.data.name ?? "");
    return !hostedTypes.has(tool.data.type) && !localSearch;
  });
  return { ...parsed.data, tools: [...retained, { type: "web_search", external_web_access: false }] };
}

const citationSchema = z.object({
  type: z.literal("url_citation"),
  url: z.url({ protocol: /^https?$/u }),
  title: z.string(),
  start_index: z.number().int().nonnegative(),
  end_index: z.number().int().nonnegative(),
});
const streamSchema = z.looseObject({
  type: z.string(),
  item_id: z.string().optional(),
  output_index: z.number().int().nonnegative().optional(),
  content_index: z.number().int().nonnegative().optional(),
  annotation: z.unknown().optional(),
  item: z.unknown().optional(),
  response: z.unknown().optional(),
});
const outputSchema = z.looseObject({
  id: z.string().optional(),
  type: z.string(),
  status: z.string().optional(),
  action: z.unknown().optional(),
  content: z.array(z.looseObject({ annotations: z.array(z.unknown()).optional() })).optional(),
});
const responseSchema = z.looseObject({
  output: z.array(z.unknown()).optional(),
  usage: z.unknown().optional(),
});
export const mantleEvidenceEntry = "studio:mantle-web-evidence";
type Citation = z.infer<typeof citationSchema> & { itemId: string; contentIndex: number };
type SearchActivity = { id: string; status: string; action?: unknown };

export class MantleEvidence {
  private citations = new Map<string, Citation>();
  private searches = new Map<string, SearchActivity>();
  private usage: unknown;

  private cite(value: unknown, itemId: string, contentIndex: number): void {
    const parsed = citationSchema.safeParse(value);
    if (!parsed.success || parsed.data.end_index < parsed.data.start_index) return;
    const citation = { ...parsed.data, itemId, contentIndex };
    this.citations.set(JSON.stringify(citation), citation);
  }

  private item(value: unknown): void {
    const parsed = outputSchema.safeParse(value);
    if (!parsed.success) return;
    const item = parsed.data;
    if (item.id === undefined) return;
    if (item.type === "web_search_call") {
      this.searches.set(item.id, { id: item.id, status: item.status ?? "unknown", action: item.action });
    }
    for (const [index, part] of (item.content ?? []).entries())
      for (const annotation of part.annotations ?? []) this.cite(annotation, item.id, index);
  }

  observe(value: unknown): void {
    const parsed = streamSchema.safeParse(value);
    if (!parsed.success) return;
    const event = parsed.data;
    if (event.type === "response.output_text.annotation.added" && event.item_id !== undefined)
      this.cite(event.annotation, event.item_id, event.content_index ?? 0);
    if (event.type === "response.output_item.done" || event.type === "response.output_item.added") this.item(event.item);
    if (event.type.startsWith("response.web_search_call.") && event.item_id !== undefined) {
      const prior = this.searches.get(event.item_id);
      this.searches.set(event.item_id, {
        ...prior,
        id: event.item_id,
        status: event.type.slice("response.web_search_call.".length),
      });
    }
    if (event.type === "response.completed" || event.type === "response.incomplete" || event.type === "response.failed") {
      const response = responseSchema.safeParse(event.response);
      if (response.success) {
        for (const item of response.data.output ?? []) this.item(item);
        this.usage = response.data.usage;
      }
    }
  }

  snapshot() {
    return { citations: [...this.citations.values()], searches: [...this.searches.values()], usage: this.usage };
  }
}

function citationText(citations: readonly Citation[]): string {
  const urls = [...new Set(citations.map(({ url }) => url))];
  if (urls.length === 0) return "";
  const links = urls.map((url) => "- <" + url + ">").join("\n");
  return "\n\nSources (Bedrock web search):\n" + links;
}

export function registerMantleWebSearch(pi: ExtensionAPI, admitted: boolean): void {
  if (!admitted) return;
  let evidence: MantleEvidence | undefined;
  let eligibleGeneric = false;
  const suppressed = new Set<string>();
  const sync = (model: ExtensionContext["model"]) => {
    const active = new Set(pi.getActiveTools());
    if (mantleSearchSupported(model)) {
      eligibleGeneric = active.has("web_search") || suppressed.has("web_search");
      for (const name of genericTools) {
        if (active.delete(name)) suppressed.add(name);
      }
    } else {
      for (const name of suppressed) active.add(name);
      suppressed.clear();
      eligibleGeneric = false;
    }
    const previous = pi.getActiveTools();
    if (active.size !== previous.length || previous.some((name) => !active.has(name))) pi.setActiveTools([...active]);
  };
  pi.on("session_start", (_event, ctx) => {
    sync(ctx.model);
  });
  pi.on("model_select", (event) => {
    sync(event.model);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    sync(ctx.model);
  });
  pi.on("tool_call", (event, ctx) => {
    if (mantleSearchSupported(ctx.model) && genericTools.has(event.toolName))
      return { block: true, reason: "Use Bedrock hosted web search for this model." };
    return undefined;
  });
  pi.on("before_provider_request", (event, ctx) => {
    evidence = undefined;
    if (!eligibleGeneric || ctx.signal === undefined || ctx.signal.aborted) return undefined;
    const payload = mantleSearchRequest(event.payload, ctx.model, true);
    if (payload !== undefined) evidence = new MantleEvidence();
    return payload;
  });
  pi.on("provider_stream_event", (event, ctx) => {
    if (!evidence || event.provider !== "bedrock-mantle" || event.api !== "openai-responses") return;
    evidence.observe(event.data);
    if (ctx.hasUI && evidence.snapshot().searches.length > 0) ctx.ui.setStatus("mantle-web", "Bedrock web search");
  });
  pi.on("message_end", (event) => {
    if (!evidence || event.message.role !== "assistant") return undefined;
    const citations = evidence.snapshot().citations;
    const sources = citationText(citations);
    if (sources === "" || event.message.stopReason !== "stop") return undefined;
    const last = event.message.content.findLastIndex((part) => part.type === "text");
    if (last === -1) return undefined;
    return {
      message: {
        ...event.message,
        content: event.message.content.map((part, index) =>
          index === last && part.type === "text" ? { ...part, text: part.text + sources } : part,
        ),
      },
    };
  });
  pi.on("turn_end", (event, ctx) => {
    if (evidence) {
      const receipt = evidence.snapshot();
      if (receipt.searches.length > 0 || receipt.citations.length > 0)
        pi.appendEntry(mantleEvidenceEntry, { messageEntryId: event.messageEntryId, ...receipt });
    }
    evidence = undefined;
    ctx.ui.setStatus("mantle-web", undefined);
  });
  pi.on("agent_end", (_event, ctx) => {
    evidence = undefined;
    ctx.ui.setStatus("mantle-web", undefined);
  });
}
