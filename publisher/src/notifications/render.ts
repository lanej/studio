import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { MessagePresentation, ReceiptTarget } from "../merging/receipt-types.js";
import {
  noticeView,
  renderReference,
  type NoticeReference,
  type NoticeView,
  type SafeNotice,
} from "../security/notifications.js";
import type { AgentMessage } from "../tracking/inbox.js";
import { EntryState } from "../merging/contracts.js";
import { shortId } from "../tracking/identifiers.js";

export function quoteReceiptArgument(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

const defaultDirectory = () => join(homedir(), ".local/state/octo-manager");

export function receiptCommand(verb: "merge", id: string, directory: string): string {
  const args = resolve(directory) === defaultDirectory() ? id : `${id} --state ${quoteReceiptArgument(directory)}`;
  return `publisher ${verb} ${args}`;
}

function heading(view: NoticeView): string {
  const outcome = view.merged ? "**Merged**" : view.title;
  const url = view.group.url;
  if (url === undefined) return view.merged ? outcome : `${view.group.label} · ${outcome}`;
  const [, owner, repository, , number] = new URL(url).pathname.split("/");
  return `${outcome} · ${renderReference({ label: `${owner ?? ""}/${repository ?? ""} #${number ?? ""}`, url })}`;
}

function deliveryMarker(id: string): string {
  return `<!-- publisher-receipt:${id} -->`;
}

function mergeRouting(notices: readonly (SafeNotice | undefined)[]): string[] {
  const roles = new Set(
    notices.flatMap((notice) =>
      notice?.kind === "merge" && notice.mergeState === EntryState.Merged && notice.role !== undefined
        ? [notice.role]
        : [],
    ),
  );
  if (roles.size === 0) return [];
  const role = roles.has("owner")
    ? roles.has("observer")
      ? "a PR owner or subscriber"
      : "the PR owner"
    : "a PR subscriber";
  return [`Merge updates were addressed to this session as ${role}.`];
}

export function renderDirectNotice(notice: SafeNotice, id: string): string {
  const view = noticeView(notice, "");
  return [
    heading(view),
    ...mergeRouting([notice]),
    ...(view.group.url === undefined ? [`Publisher notice ${notice.references?.message ?? shortId(id)}`] : []),
    deliveryMarker(id),
  ].join("\n");
}

export interface DigestGroup {
  reference: NoticeReference;
  entries: NoticeView[];
  instructions: string[];
}

export function digestGroups(
  messages: AgentMessage[],
  presentation?: (message: AgentMessage) => MessagePresentation,
): DigestGroup[] {
  const groups = new Map<string, DigestGroup>();
  for (const message of messages) {
    const notice: SafeNotice = message.notice ?? {
      version: 1,
      kind: "update",
      assessment: "not_required",
    };
    const entry = noticeView(notice, message.actionId);
    const shown = presentation?.(message);
    const status = shown?.status;
    if (status !== undefined)
      entry.title = {
        ready: "Ready",
        review_unavailable: "Checks complete · review status unavailable",
        blocked: "Checks complete · merge prerequisites not met",
        feedback_assessment: "Checks complete · Review feedback requires owner assessment",
      }[status];
    const key = entry.group.url ?? (notice.kind === "issue" ? notice.subject?.id : undefined) ?? "octo";
    let group = groups.get(key);
    if (!group) {
      group = { reference: entry.group, entries: [], instructions: [] };
      groups.set(key, group);
    }
    group.entries.push(entry);
    for (const instruction of shown?.instructions?.split("\n") ?? [])
      if (instruction !== "" && !group.instructions.includes(instruction)) group.instructions.push(instruction);
  }
  return [...groups.values()];
}

function renderGroup(group: DigestGroup): string {
  const lines = new Map<string, number>();
  for (const entry of group.entries) {
    const line = heading(entry);
    lines.set(line, (lines.get(line) ?? 0) + 1);
  }
  return [...lines].map(([heading, count]) => (count === 1 ? heading : `${heading} (${String(count)})`)).join("\n");
}

export function renderDigest(
  messages: AgentMessage[],
  receiptId: string,
  presentation?: (message: AgentMessage) => MessagePresentation,
): { body: string; messageIds: string[]; mergeTarget?: ReceiptTarget } {
  const candidates = messages.slice(0, 20);
  const presentations = new Map(candidates.map((message) => [message.id, presentation?.(message)]));
  function target(rows: AgentMessage[]): ReceiptTarget | undefined {
    let selected: ReceiptTarget | undefined;
    for (const row of rows) {
      const current = presentations.get(row.id)?.mergeTarget;
      if (!current) continue;
      if (selected && JSON.stringify(selected) !== JSON.stringify(current)) return undefined;
      selected = current;
    }
    return selected;
  }
  function body(rows: AgentMessage[]): string {
    const groups = digestGroups(rows, (message) => presentations.get(message.id) ?? {});
    return [
      ...groups.map(renderGroup),
      ...mergeRouting(rows.map((message) => message.notice)),
      ...(groups.some((group) => group.reference.url === undefined) ? [`Publisher notice ${shortId(receiptId)}`] : []),
      deliveryMarker(receiptId),
    ].join("\n");
  }
  const selected: AgentMessage[] = [];
  for (const message of candidates) {
    if (Buffer.byteLength(body([...selected, message])) > 6000) break;
    selected.push(message);
  }
  if (selected.length === 0) throw new Error("No notification fits the digest size bound");
  const mergeTarget = target(selected);
  return {
    body: body(selected),
    messageIds: selected.map((message) => message.id),
    ...(!mergeTarget ? {} : { mergeTarget }),
  };
}

// Marker and legacy command receipts both require an exact body match.
export function messageReceiptId(body: string): string | undefined {
  const footer = (body.split("\n").findLast((line) => line.trim() !== "") ?? "").replace(/^Ack: /u, "");
  const marker = /^<!-- publisher-receipt:([a-f0-9-]{8,36}) -->$/u.exec(footer)?.[1];
  if (marker !== undefined) return marker;
  const fence = footer.match(/^`+/u)?.[0];
  if (fence === undefined) return undefined;
  const end = footer.indexOf(fence, fence.length);
  if (end < 0) return undefined;
  const command = footer.slice(fence.length, end);
  const parts = command.split(" ");
  const id = parts[2];
  return (parts[0] === "publisher" || parts[0] === "octo-manager") &&
    (parts[1] === "ack" || parts[1] === "merge" || parts[1] === "read") &&
    id !== undefined &&
    /^[a-f0-9-]{8,36}$/u.test(id)
    ? id
    : undefined;
}
