import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { applyPatch, createPatch } from "diff";
import { z } from "zod";
import { renderPlan } from "./codec.ts";
import { documentReadTool } from "./document-hooks.ts";
import { DocumentKind, documentSnapshotSchema, type DocumentSnapshot } from "./model.ts";
import { draftSchema } from "./plan.ts";

type Message = ContextEvent["messages"][number];

export const baselineType = "planning:document-baseline";
export const snapshotHeading = "Planning document snapshots (task data; saving is not approval):\n";
const receiptHeading = "Plan revision receipt: ";
const planDraftTools = new Set(["draft_plan", "draft_implementation_plan"]);
const metadataSchema = documentSnapshotSchema.omit({ markdown: true });
const deltaSchema = metadataSchema.extend({ baseRevision: z.string(), patch: z.string() });
const updatesSchema = z.array(z.union([documentSnapshotSchema, deltaSchema]));

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function documentMetadata({
  ref,
  revision,
  writable,
  reason,
}: z.infer<typeof metadataSchema>) {
  return { ref, revision, writable, ...(reason === undefined ? {} : { reason }) };
}

function key(document: Pick<DocumentSnapshot, "ref">): string {
  return JSON.stringify(document.ref);
}

export function planSaveReceipt(snapshot: DocumentSnapshot | undefined): string {
  return snapshot === undefined
    ? ""
    : `\n${receiptHeading}${JSON.stringify({ ...documentMetadata(snapshot), digest: digest(snapshot.markdown) })}`;
}

/** Only use content actually present in the effective transcript, never an earlier request or trimmed result. */
function visibleDocuments(messages: readonly Message[]): Map<string, DocumentSnapshot> {
  const documents = new Map<string, DocumentSnapshot>();
  const planCalls = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type !== "toolCall" || !planDraftTools.has(part.name)) {
          continue;
        }

        const candidate = { ...part.arguments };
        delete candidate["expectedRevision"];
        const draft = draftSchema.safeParse(candidate);
        if (draft.success) {
          planCalls.set(part.id, renderPlan(draft.data));
        }
      }
    } else if (
      message.role === "custom" &&
      message.customType === baselineType &&
      typeof message.content === "string"
    ) {
      if (!message.content.startsWith(snapshotHeading)) {
        continue;
      }

      const updates = updatesSchema.safeParse(parse(message.content.slice(snapshotHeading.length)));
      if (!updates.success) {
        continue;
      }

      for (const update of updates.data) {
        if ("markdown" in update) {
          documents.set(key(update), update);
        } else {
          const { baseRevision, patch, ...metadata } = update;
          const base = documents.get(key(update));
          if (base?.revision !== baseRevision) {
            continue;
          }

          try {
            const markdown =
              patch === "" ? base.markdown : applyPatch(base.markdown, patch, { fuzzFactor: 0 });
            if (typeof markdown === "string") {
              documents.set(key(update), { ...metadata, markdown });
            }
          } catch {
            // A retained or edited transcript may have an invalid patch. Recover from authority.
          }
        }
      }
    } else if (
      message.role === "toolResult" &&
      !message.isError &&
      ([documentReadTool, "read_studio_documents"].includes(message.toolName) ||
        planDraftTools.has(message.toolName))
    ) {
      const text = message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("\n");
      if (message.toolName === documentReadTool || message.toolName === "read_studio_documents") {
        const snapshots = documentSnapshotSchema.array().safeParse(parse(text));
        if (snapshots.success) {
          for (const snapshot of snapshots.data) {
            documents.set(key(snapshot), snapshot);
          }
        }
      } else {
        const markdown = planCalls.get(message.toolCallId);
        const line = text.split("\n").find((item) => item.startsWith(receiptHeading));
        const receipt = metadataSchema
          .extend({ digest: z.string() })
          .safeParse(parse(line?.slice(receiptHeading.length) ?? ""));
        if (
          markdown !== undefined &&
          receipt.success &&
          receipt.data.ref.kind === DocumentKind.Plan &&
          receipt.data.digest === digest(markdown)
        ) {
          const metadata = documentMetadata(receipt.data);
          documents.set(key(metadata), { ...metadata, markdown });
        }
      }
    }
  }
  return documents;
}

/** A delta is useful only if the exact base is still model-visible. Compaction naturally falls back to a full read. */
export function documentUpdates(
  messages: readonly Message[],
  current: readonly DocumentSnapshot[],
  insertAt = messages.length,
): string | undefined {
  if (current.length === 0) {
    return undefined;
  }

  const visible = visibleDocuments(messages);
  const prefix =
    insertAt === messages.length ? visible : visibleDocuments(messages.slice(0, insertAt));
  const updates = current.flatMap((snapshot): z.infer<typeof updatesSchema> => {
    const known = visible.get(key(snapshot));
    if (known?.revision === snapshot.revision && known.markdown === snapshot.markdown) {
      return [];
    }

    const base = prefix.get(key(snapshot));
    if (base === undefined) {
      return [snapshot];
    }

    const patch =
      base.markdown === snapshot.markdown
        ? ""
        : createPatch(snapshot.ref.kind, base.markdown, snapshot.markdown, "", "", { context: 1 });
    const delta = { ...documentMetadata(snapshot), baseRevision: base.revision, patch };

    return [
      patch === "" || JSON.stringify(delta).length < JSON.stringify(snapshot).length
        ? delta
        : snapshot,
    ];
  });
  return updates.length === 0 ? undefined : snapshotHeading + JSON.stringify(updates);
}

export function isPlanningTurnInput(message: Message): boolean {
  return (
    message.role === "user" || (message.role === "custom" && message.customType !== baselineType)
  );
}

/** Pi also sends custom turn triggers as user messages. Keep their instruction after our snapshot. */
export function positionDocumentBaselines(messages: readonly Message[]): Message[] {
  const result: Message[] = [];
  for (const message of messages) {
    const last = result.at(-1);
    if (
      message.role === "custom" &&
      message.customType === baselineType &&
      last !== undefined &&
      isPlanningTurnInput(last)
    ) {
      result.splice(result.length - 1, 0, message);
    } else {
      result.push(message);
    }
  }
  return result;
}
