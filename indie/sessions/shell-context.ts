import type { ContextWithSystemEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { z } from "zod";

type Message = ContextWithSystemEvent["messages"][number];

type Result = Extract<Message, { role: "toolResult" }>;

type ShellResult = Pick<Result, "content" | "isError" | "toolCallId" | "toolName">;

type SavedResult = { entryId: string; result: Result; text: string };

export const shellReceiptType = "shell:retained-output";
export const retainedOutputTool = "studio_read_retained_output";
const receipt = z.object({ call: z.string(), name: z.string(), digest: z.string() });
const minimumBytes = 16_384;
const headBytes = 1_024;
const tailBytes = 4_096;

function fullText({ content, isError }: ShellResult): string | undefined {
  const part = content[0];
  return !isError && content.length === 1 && part?.type === "text" ? part.text : undefined;
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function shellReceipt(result: ShellResult) {
  const text = fullText(result);

  return text !== undefined && Buffer.byteLength(text) > minimumBytes
    ? { call: result.toolCallId, name: result.toolName, digest: digest(text) }
    : undefined;
}

function savedResults(
  branch: readonly SessionEntry[],
  callIds: ReadonlySet<string>,
): Map<string, SavedResult | undefined> {
  const receipts = new Map<string, z.infer<typeof receipt>>();
  const edits = new Set<string>();
  for (const entry of branch) {
    if (entry.type === "context_edit") {
      edits.add(entry.targetId);
    }

    if (entry.type !== "custom" || entry.customType !== shellReceiptType) {
      continue;
    }

    const parsed = receipt.safeParse(entry.data);
    if (parsed.success && callIds.has(parsed.data.call)) {
      receipts.set(parsed.data.call, parsed.data);
    }
  }
  const saved = new Map<string, SavedResult | undefined>();
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message.role !== "toolResult") {
      continue;
    }

    const result = entry.message;
    const proof = receipts.get(result.toolCallId);
    if (proof === undefined) {
      continue;
    }

    const text = fullText(result);
    const verified =
      !saved.has(result.toolCallId) &&
      !edits.has(entry.id) &&
      result.toolName === proof.name &&
      text !== undefined &&
      digest(text) === proof.digest;
    saved.set(result.toolCallId, verified ? { entryId: entry.id, result, text } : undefined);
  }
  return saved;
}

export function recoverShellOutput(
  branch: readonly SessionEntry[],
  entryId: string,
): string | undefined {
  const entry = branch.find((item) => item.id === entryId);
  if (entry?.type !== "message" || entry.message.role !== "toolResult") {
    return undefined;
  }

  const callId = entry.message.toolCallId;
  const result = savedResults(branch, new Set([callId])).get(callId);
  return result?.entryId === entryId ? result.text : undefined;
}

// No file read, command replay, arbitrary transcript lookup or alternate branch.
export function readRetainedOutput(
  branch: readonly SessionEntry[],
  entryId: string,
): { output: string } {
  const output = recoverShellOutput(branch, entryId);
  if (output === undefined) {
    throw new Error("No verified retained shell output for this entry on the active branch.");
  }

  return { output };
}

function preview(text: string, reference: string): string {
  const data = Buffer.from(text);
  const continuation = (index: number) => ((data[index] ?? 0) & 0xc0) === 0x80;
  let head = headBytes;
  let tail = data.length - tailBytes;
  while (continuation(head)) {
    head--;
  }
  while (continuation(tail)) {
    tail++;
  }
  return [data.subarray(0, head).toString(), reference, data.subarray(tail).toString()].join("\n");
}

export function compactShellResults(
  messages: Message[],
  branch: readonly SessionEntry[],
  recoveryTool: string,
  codeModeQuery = false,
): Message[] {
  const callIds = new Set(
    messages.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : [])),
  );
  if (callIds.size === 0) {
    return messages;
  }

  const saved = savedResults(branch, callIds);
  if (saved.size === 0) {
    return messages;
  }

  const projected = messages.map((message) => {
    if (message.role !== "toolResult") {
      return message;
    }

    const source = saved.get(message.toolCallId);
    if (
      source === undefined ||
      message.toolName !== source.result.toolName ||
      message.timestamp !== source.result.timestamp ||
      fullText(message) !== source.text
    ) {
      return message;
    }

    const query = codeModeQuery
      ? ` For targeted facts, use tools.${retainedOutputTool} inside codemode with that entryId and print only the evidence needed.`
      : "";
    const reference = `[Shell output shortened. To retrieve the exact retained output, call ${recoveryTool} with entryId ${source.entryId}.${query}]`;

    return {
      ...message,
      content: [{ type: "text" as const, text: preview(source.text, reference) }],
    };
  });
  return projected.some((message, index) => message !== messages[index]) ? projected : messages;
}
