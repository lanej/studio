import { getPromptCacheTtlMs, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { estimateTokens, type ContextWithSystemEvent, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { StudioConfig } from "../config.ts";

type Message = ContextWithSystemEvent["messages"][number];
type Result = Extract<Message, { role: "toolResult" }>;

export const recoveryTool = "studio_recover_tool_output";
const minimumContextTokens = 64_000;
const minimumSavings = 8_000;
const minimumReadTokens = 1_024;
const pageLength = 16_000;

export interface CacheRequest {
  readonly message: AssistantMessage;
  readonly ttlMs: number | undefined;
}

function configuredLifetime(model: Model<Api>, config: StudioConfig["idleTrim"]): number | undefined {
  return config.cacheTtlMsByRoute[`${model.provider}/${model.id}`];
}

export function requestLifetime(model: Model<Api>, config: StudioConfig["idleTrim"]): number | undefined {
  return getPromptCacheTtlMs(model, undefined) ?? configuredLifetime(model, config);
}

export function sameRoute(model: Model<Api>, message: AssistantMessage): boolean {
  return message.provider === model.provider && message.api === model.api && message.model === model.id;
}

export function cacheExpiresAt(
  branch: readonly SessionEntry[],
  model: Model<Api>,
  config: StudioConfig["idleTrim"],
  observed: CacheRequest | undefined,
): number | undefined {
  const previous = branch.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
  const message = previous?.type === "message" ? previous.message : undefined;
  if (message?.role !== "assistant" || !sameRoute(model, message)) return undefined;
  // A refresh during streaming can be saved before the response even though it happened after the request started.
  const warming = branch.findLast(
    (entry) =>
      entry.type === "usage" &&
      entry.kind === "cache_warm" &&
      entry.provider === model.provider &&
      (entry.model === model.id || entry.model === message.responseModel),
  );
  const anchor = Math.max(message.timestamp, warming ? Date.parse(warming.timestamp) : message.timestamp);
  const observedRequest = observed?.message.timestamp === message.timestamp && sameRoute(model, observed.message);
  const fallback = configuredLifetime(model, config);
  const short = getPromptCacheTtlMs(model, { cacheRetention: "short" }) ?? fallback ?? 0;
  const long = getPromptCacheTtlMs(model, { cacheRetention: "long" }) ?? fallback ?? 0;
  const ttlMs = observedRequest ? observed.ttlMs : Math.max(short, long);
  return ttlMs !== undefined && ttlMs > 0 && message.timestamp > 0 && Number.isFinite(anchor)
    ? anchor + ttlMs
    : undefined;
}

export function cacheExpired(
  branch: readonly SessionEntry[],
  model: Model<Api>,
  config: StudioConfig["idleTrim"],
  observed: CacheRequest | undefined,
  now: number,
): boolean {
  const deadline = cacheExpiresAt(branch, model, config, observed);
  return deadline !== undefined && deadline <= now;
}

export interface Omission {
  readonly entryId: string;
  readonly original: Result;
  readonly text: string;
  readonly replacement: Result;
}

export type Omissions = ReadonlyMap<string, Omission>;

function textOf(message: Result): string | undefined {
  const block = message.content[0];
  return !message.isError && message.content.length === 1 && block?.type === "text" ? block.text : undefined;
}

function matches(expected: Result, message: Result): boolean {
  return (
    message.toolCallId === expected.toolCallId &&
    message.toolName === expected.toolName &&
    message.timestamp === expected.timestamp &&
    textOf(message) === textOf(expected)
  );
}

function readLocation(cwd: string, name: string, args: Record<string, unknown>): string | undefined {
  const path = args[name === "read" ? "path" : "file_path"];
  if (typeof path !== "string" || path.length === 0 || /^[@~]/u.test(path)) return undefined;
  const location = relative(cwd, resolve(cwd, path));
  const parts = location.split(sep);
  if (
    location === "" ||
    isAbsolute(location) ||
    parts.some((part) =>
      /^(?:\.|(?:agents(?:\.override)?|claude|gemini|skill|instructions?|polic(?:y|ies)|rules?|contributing)(?:\.|$))/iu.test(
        part,
      ),
    )
  )
    return undefined;
  return location;
}

function addUnique<T>(index: Map<string, T | undefined>, key: string, value: T): void {
  index.set(key, index.has(key) ? undefined : value);
}

export function selectOmissions(
  messages: readonly Message[],
  branch: readonly SessionEntry[],
  cwd: string,
  readTools: ReadonlySet<string>,
  previous: Omissions,
): Omissions {
  let recent = messages.length;
  for (let remaining = 3; remaining > 0; remaining--) {
    const index = messages.findLastIndex((message, i) => i < recent && message.role === "user");
    if (index < 0) return previous;
    recent = index;
  }
  if (messages.reduce((size, message) => size + estimateTokens(message), 0) < minimumContextTokens) return previous;

  const results = new Map<string, { id: string; message: Result } | undefined>();
  const calls = new Map<string, { location: string | undefined; name: string; index: number } | undefined>();
  const edited = new Set(branch.flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : [])));
  for (const entry of branch) {
    if (entry.type === "message" && entry.message.role === "toolResult") {
      const message = entry.message;
      addUnique(results, message.toolCallId, { id: entry.id, message });
    }
  }
  messages.forEach((message, index) => {
    if (message.role !== "assistant") return;
    for (const call of message.content) {
      if (call.type !== "toolCall") continue;
      const location =
        call.argumentsError === undefined && readTools.has(call.name)
          ? readLocation(cwd, call.name, call.arguments)
          : undefined;
      addUnique(calls, call.id, { location, name: call.name, index });
    }
  });

  const next = new Map(previous);
  const copies = new Map<string, Map<string, { count: number; last: number }>>();
  const candidates = messages.flatMap((message, index) => {
    if (message.role !== "toolResult") return [];
    const call = calls.get(message.toolCallId);
    const source = results.get(message.toolCallId);
    const text = textOf(message);
    if (
      call?.location === undefined ||
      call.name !== message.toolName ||
      call.index >= index ||
      source === undefined ||
      edited.has(source.id) ||
      !matches(source.message, message) ||
      text === undefined ||
      source.message.usage !== undefined ||
      (source.message.details !== undefined && source.message.details !== null) ||
      estimateTokens(message) < minimumReadTokens
    )
      return [];

    const key = JSON.stringify([call.location, call.name]);
    const group = copies.get(key) ?? new Map<string, { count: number; last: number }>();
    const copy = group.get(text) ?? { count: 0, last: index };
    copy.count++;
    copy.last = index;
    group.set(text, copy);
    copies.set(key, group);
    return [{ index, message, source, text, copy }];
  });

  let savings = 0;
  for (const { index, message, source, text, copy } of candidates) {
    const duplicate = copy.count > 1;
    if (index >= recent || next.has(message.toolCallId) || (duplicate && index === copy.last)) continue;
    const reference = duplicate
      ? "An identical, newer read remains in context."
      : "The original text is retained in this session.";
    const replacement: Result = {
      ...message,
      content: [
        {
          type: "text",
          text: `[Older file read omitted. ${reference} Use ${recoveryTool} with entryId ${source.id} to retrieve it.]`,
        },
      ],
    };
    savings += estimateTokens(message) - estimateTokens(replacement);
    next.set(message.toolCallId, { entryId: source.id, original: source.message, text, replacement });
  }
  return savings >= minimumSavings ? next : previous;
}

export function applyOmissions(messages: Message[], omissions: Omissions): Message[] {
  return messages.map((message) => {
    if (message.role !== "toolResult") return message;
    const omission = omissions.get(message.toolCallId);
    return omission && matches(omission.original, message)
      ? { ...message, content: omission.replacement.content }
      : message;
  });
}

export function recoverOutput(
  entries: readonly SessionEntry[],
  omissions: Omissions,
  entryId: string,
  cursor: number,
): { text: string; nextCursor: number | undefined } {
  const omitted = [...omissions.values()].find((item) => item.entryId === entryId);
  if (
    omitted === undefined ||
    !entries.some(
      (entry) =>
        entry.id === entryId &&
        entry.type === "message" &&
        entry.message.role === "toolResult" &&
        matches(omitted.original, entry.message),
    ) ||
    entries.some((entry) => entry.type === "context_edit" && entry.targetId === entryId)
  ) {
    throw new Error("No omitted tool output with that ID on the active conversation branch.");
  }
  const { text } = omitted;
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor >= text.length)
    throw new Error("Use the continuation cursor returned by the recovery tool.");
  let end = Math.min(cursor + pageLength, text.length);
  // Keep a surrogate pair together at the page boundary.
  const boundary = text.charCodeAt(end);
  if (boundary >= 0xdc00 && boundary <= 0xdfff) end--;
  return { text: text.slice(cursor, end), nextCursor: end < text.length ? end : undefined };
}
