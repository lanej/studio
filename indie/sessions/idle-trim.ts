import {
  getPromptCacheTtlMs,
  type Api,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import {
  estimateTokens,
  type ContextWithSystemEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { diffLines } from "diff";
import { z } from "zod";
import type { StudioConfig } from "../config.ts";
import {
  nativeBaselineType,
  refinementBaseline,
  type RefinementBaseline,
} from "../openspec/cli.ts";
import { recoverShellOutput } from "./shell-context.ts";

type Message = ContextWithSystemEvent["messages"][number];

type Result = Extract<Message, { role: "toolResult" }>;

export const recoveryTool = "studio_recover_tool_output";
export const artifactOmissionType = "openspec:omitted-reads";
const artifactReceipt = z.object({
  discovery: z.string(),
  entries: z.array(z.object({ id: z.string(), digest: z.string() })),
});
const minimumContextTokens = 64_000;
const minimumSavings = 8_000;
const minimumReadTokens = 1_024;
const pageLength = 16_000;

export interface CacheRequest {
  readonly message: AssistantMessage;
  readonly ttlMs: number | undefined;
}

function configuredLifetime(
  model: Model<Api>,
  config: StudioConfig["idleTrim"],
): number | undefined {
  return config.cacheTtlMsByRoute[`${model.provider}/${model.id}`];
}

export function requestLifetime(
  model: Model<Api>,
  config: StudioConfig["idleTrim"],
): number | undefined {
  return getPromptCacheTtlMs(model, undefined) ?? configuredLifetime(model, config);
}

export function sameRoute(model: Model<Api>, message: AssistantMessage): boolean {
  return (
    message.provider === model.provider && message.api === model.api && message.model === model.id
  );
}

export function cacheExpiresAt(
  branch: readonly SessionEntry[],
  model: Model<Api>,
  config: StudioConfig["idleTrim"],
  observed: CacheRequest | undefined,
): number | undefined {
  const previous = branch.findLast(
    (entry) => entry.type === "message" && entry.message.role === "assistant",
  );
  const message = previous?.type === "message" ? previous.message : undefined;
  if (message?.role !== "assistant" || !sameRoute(model, message)) {
    return undefined;
  }

  // A refresh during streaming can be saved before the response even though it happened after the request started.
  const warming = branch.findLast(
    (entry) =>
      entry.type === "usage" &&
      entry.kind === "cache_warm" &&
      entry.provider === model.provider &&
      (entry.model === model.id || entry.model === message.responseModel),
  );
  const anchor = Math.max(
    message.timestamp,
    warming ? Date.parse(warming.timestamp) : message.timestamp,
  );
  const observedRequest =
    observed?.message.timestamp === message.timestamp && sameRoute(model, observed.message);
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
  readonly artifact?: {
    discovery: string;
    digest: string;
    path: string;
    anchorDigest: string;
    anchor: Result;
  };
}

export type Omissions = ReadonlyMap<string, Omission>;

export interface ArtifactContext {
  readonly project: string;
  readonly baseline: RefinementBaseline;
}

interface ArtifactRead {
  readonly index: number;
  readonly path: string;
  readonly revision: string;
  readonly message: Result;
  readonly source: { id: string; message: Result };
  readonly text: string;
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function textOf(message: Result): string | undefined {
  const block = message.content[0];

  return !message.isError && message.content.length === 1 && block?.type === "text"
    ? block.text
    : undefined;
}

function matches(expected: Result, message: Result): boolean {
  return (
    message.toolCallId === expected.toolCallId &&
    message.toolName === expected.toolName &&
    message.timestamp === expected.timestamp &&
    textOf(message) === textOf(expected)
  );
}

function readLocation(
  cwd: string,
  name: string,
  args: Record<string, unknown>,
): string | undefined {
  const path = args[name === "read" ? "path" : "file_path"];
  if (typeof path !== "string" || path.length === 0 || /^[@~]/u.test(path)) {
    return undefined;
  }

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
  ) {
    return undefined;
  }

  return location;
}

function addUnique<T>(index: Map<string, T | undefined>, key: string, value: T): void {
  index.set(key, index.has(key) ? undefined : value);
}

function artifactOmission(
  read: ArtifactRead,
  current: ArtifactRead,
  discovery: string,
): Omission | undefined {
  const changes = diffLines(read.text, current.text, { timeout: 50, maxEditLength: 512 });
  if (changes === undefined) {
    return undefined;
  }

  const removed = changes.filter((part) => part.removed).map((part) => part.value);
  const reference = `[Older OpenSpec read of ${read.path}. Newer verified text follows. Recover the original with ${recoveryTool} entryId ${read.source.id}. Re-read before editing.]`;
  const replacement: Result = {
    ...read.message,
    content: [{ type: "text", text: [reference, ...removed].join("\n") }],
  };
  if (estimateTokens(replacement) >= estimateTokens(read.message)) {
    return undefined;
  }

  return {
    entryId: read.source.id,
    original: read.source.message,
    text: read.text,
    replacement,
    artifact: {
      discovery,
      digest: read.revision,
      path: read.path,
      anchorDigest: current.revision,
      anchor: current.message,
    },
  };
}

export function retainArtifactOmissions(
  messages: readonly Message[],
  omissions: Omissions,
  native: ArtifactContext | undefined,
  matchesFile: (project: string, path: string, digest: string) => boolean,
): Omissions {
  if (![...omissions.values()].some(({ artifact }) => artifact !== undefined)) {
    return omissions;
  }

  const results = new Map<string, { message: Result; index: number } | undefined>();
  messages.forEach((message, index) => {
    if (message.role === "toolResult") {
      addUnique(results, message.toolCallId, { message, index });
    }
  });
  const checked = new Map<string, boolean>();
  const retained = new Map(omissions);
  for (const [id, omission] of omissions) {
    const artifact = omission.artifact;
    if (artifact === undefined) {
      continue;
    }

    const source = results.get(id);
    const anchor = results.get(artifact.anchor.toolCallId);
    if (
      native?.baseline.discovery !== artifact.discovery ||
      !native.baseline.artifacts.some(
        ({ path, digest }) => path === artifact.path && digest === artifact.anchorDigest,
      ) ||
      source === undefined ||
      anchor === undefined ||
      source.index >= anchor.index ||
      omissions.has(artifact.anchor.toolCallId) ||
      !matches(omission.original, source.message) ||
      !matches(artifact.anchor, anchor.message)
    ) {
      retained.delete(id);
      continue;
    }

    const current =
      checked.get(artifact.path) ??
      matchesFile(native.project, artifact.path, artifact.anchorDigest);
    checked.set(artifact.path, current);
    if (!current) {
      retained.delete(id);
    }
  }
  return retained.size === omissions.size ? omissions : retained;
}

export function selectOmissions(
  messages: readonly Message[],
  branch: readonly SessionEntry[],
  cwd: string,
  readTools: ReadonlySet<string>,
  previous: Omissions,
  native?: ArtifactContext,
): Omissions {
  let recent = messages.length;
  for (let remaining = 3; remaining > 0; remaining--) {
    const index = messages.findLastIndex((message, i) => i < recent && message.role === "user");
    if (index < 0) {
      return previous;
    }

    recent = index;
  }
  const largerContext =
    messages.reduce((size, message) => size + estimateTokens(message), 0) >= minimumContextTokens;
  if (!largerContext && native === undefined) {
    return previous;
  }

  const current = new Map(native?.baseline.artifacts.map(({ path, digest }) => [path, digest]));
  const revisions = new Map<string, Set<string>>();
  const results = new Map<string, { id: string; message: Result } | undefined>();
  const calls = new Map<
    string,
    | {
        location: string | undefined;
        artifact: string | undefined;
        name: string;
        index: number;
        wholeFile: boolean;
      }
    | undefined
  >();
  const edited = new Set(
    branch.flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : [])),
  );
  for (const entry of branch) {
    if (entry.type === "message" && entry.message.role === "toolResult") {
      const message = entry.message;
      addUnique(results, message.toolCallId, { id: entry.id, message });
    }

    if (
      native !== undefined &&
      entry.type === "custom" &&
      entry.customType === nativeBaselineType
    ) {
      const baseline = refinementBaseline.safeParse(entry.data);
      if (!baseline.success || baseline.data.discovery !== native.baseline.discovery) {
        continue;
      }

      for (const { path, digest } of baseline.data.artifacts) {
        const known = revisions.get(path) ?? new Set<string>();
        known.add(digest);
        revisions.set(path, known);
      }
    }
  }
  messages.forEach((message, index) => {
    if (message.role !== "assistant") {
      return;
    }

    for (const call of message.content) {
      if (call.type !== "toolCall") {
        continue;
      }

      const readable = call.argumentsError === undefined && readTools.has(call.name);
      const location = readable ? readLocation(cwd, call.name, call.arguments) : undefined;
      const artifact =
        location !== undefined && native !== undefined
          ? relative(native.project, resolve(cwd, location))
          : undefined;
      addUnique(calls, call.id, {
        location,
        artifact,
        name: call.name,
        index,
        wholeFile:
          call.name === "read" &&
          call.arguments["offset"] === undefined &&
          call.arguments["limit"] === undefined,
      });
    }
  });

  const next = new Map(previous);
  const generic = new Map<string, Omission>();
  const copies = new Map<string, Map<string, { count: number; last: number }>>();
  const latestVerified = new Map<string, ArtifactRead>();
  const artifactReads: ArtifactRead[] = [];
  const protectedAnchors = new Set(
    [...previous.values()].flatMap(({ artifact }) =>
      artifact === undefined ? [] : [artifact.anchor.toolCallId],
    ),
  );
  const candidates = messages.flatMap((message, index) => {
    if (message.role !== "toolResult") {
      return [];
    }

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
      (source.message.details !== undefined && source.message.details !== null)
    ) {
      return [];
    }

    const expected = call.artifact === undefined ? undefined : current.get(call.artifact);
    if (call.artifact !== undefined && expected !== undefined) {
      if (!call.wholeFile || previous.has(message.toolCallId)) {
        return [];
      }

      const revision = digest(text);
      const read = { index, path: call.artifact, revision, message, source, text };
      if (revision === expected) {
        latestVerified.set(call.artifact, read);
      }

      if (revision === expected || revisions.get(call.artifact)?.has(revision) === true) {
        artifactReads.push(read);
      }

      return [];
    }

    if (
      call.location.split(sep)[0] === "openspec" ||
      !largerContext ||
      estimateTokens(message) < minimumReadTokens
    ) {
      return [];
    }

    const key = JSON.stringify([call.location, call.name]);
    const group = copies.get(key) ?? new Map<string, { count: number; last: number }>();
    const copy = group.get(text) ?? { count: 0, last: index };
    copy.count++;
    copy.last = index;
    group.set(text, copy);
    copies.set(key, group);
    return [{ index, message, source, text, copy }];
  });

  if (native !== undefined) {
    for (const read of artifactReads) {
      const latest = latestVerified.get(read.path);
      if (
        read.index >= recent ||
        latest === undefined ||
        latest.index <= read.index ||
        protectedAnchors.has(read.message.toolCallId)
      ) {
        continue;
      }

      const omission = artifactOmission(read, latest, native.baseline.discovery);
      if (omission !== undefined) {
        next.set(read.message.toolCallId, omission);
      }
    }
  }

  let savings = 0;
  for (const { index, message, source, text, copy } of candidates) {
    const duplicate = copy.count > 1;
    if (index >= recent || next.has(message.toolCallId) || (duplicate && index === copy.last)) {
      continue;
    }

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
    generic.set(message.toolCallId, {
      entryId: source.id,
      original: source.message,
      text,
      replacement,
    });
  }
  if (savings >= minimumSavings) {
    for (const [id, omission] of generic) {
      next.set(id, omission);
    }
  }

  return next.size > previous.size ? next : previous;
}

export function applyOmissions(messages: Message[], omissions: Omissions): Message[] {
  return messages.map((message) => {
    if (message.role !== "toolResult") {
      return message;
    }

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
  discovery?: string,
  shell = false,
): { text: string; nextCursor: number | undefined } {
  const omitted = [...omissions.values()].find((item) => item.entryId === entryId);
  const source = entries.find((entry) => entry.id === entryId);
  let text: string | undefined;
  if (source?.type === "message" && source.message.role === "toolResult") {
    if (
      omitted !== undefined &&
      (omitted.artifact === undefined || omitted.artifact.discovery === discovery) &&
      matches(omitted.original, source.message)
    ) {
      text = omitted.text;
    } else if (discovery !== undefined) {
      const original = textOf(source.message);
      const revision = original === undefined ? undefined : digest(original);
      if (
        revision !== undefined &&
        entries.some((entry) => {
          if (entry.type !== "custom" || entry.customType !== artifactOmissionType) {
            return false;
          }

          const receipt = artifactReceipt.safeParse(entry.data);

          return (
            receipt.success &&
            receipt.data.discovery === discovery &&
            receipt.data.entries.some(({ id, digest }) => id === entryId && digest === revision)
          );
        })
      ) {
        text = original;
      }
    }
  }

  if (text === undefined && shell) {
    text = recoverShellOutput(entries, entryId);
  }

  if (
    text === undefined ||
    entries.some((entry) => entry.type === "context_edit" && entry.targetId === entryId)
  ) {
    throw new Error("No omitted tool output with that ID on the active conversation branch.");
  }

  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor >= text.length) {
    throw new Error("Use the continuation cursor returned by the recovery tool.");
  }

  let end = Math.min(cursor + pageLength, text.length);
  // Keep a surrogate pair together at the page boundary.
  const boundary = text.charCodeAt(end);
  if (boundary >= 0xdc00 && boundary <= 0xdfff) {
    end--;
  }

  return { text: text.slice(cursor, end), nextCursor: end < text.length ? end : undefined };
}
