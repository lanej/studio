import { isDefaultPublisherState } from "../paths.js";
import { EntryState } from "../merging/contracts.js";
import type { MessagePresentation, ReceiptTarget } from "../merging/receipt-types.js";
import {
  noticeView,
  renderReference,
  validPR,
  type NoticeReference,
  type NoticeView,
  type SafeNotice,
} from "../security/notifications.js";
import { validIssue } from "../github/issue-identity.js";
import type { AgentMessage } from "../tracking/inbox.js";
import { actionNextStep, nextStepDefaults } from "./next-steps.js";

export function quoteReceiptArgument(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

export function receiptCommand(verb: "merge", id: string, directory: string): string {
  const args = isDefaultPublisherState(directory)
    ? id
    : `${id} --state ${quoteReceiptArgument(directory)}`;
  return `publisher ${verb} ${args}`;
}

export const notificationGuidance =
  "Publisher records delivery automatically. For informational Publisher notices, stay silent unless there is a task-relevant result, a blocker, or an authorized follow-up to report. Do not send a receipt confirmation or repeat the notice. Inspect linked evidence when needed; existing task authorization still applies.";

export function isMergeUpdate(body: string): boolean {
  return body.split("\n").some((line) => line.startsWith("**Merged** · ["));
}

function objectLabel(url: string) {
  const [, owner = "", repo = "", , number = ""] = new URL(url).pathname.split("/");
  const repository = `${owner}/${repo}`;
  const short = `#${number}`;
  return { repository, label: `${repository} ${short}`, short };
}

function heading(view: NoticeView, nextAction?: string): string {
  const outcome = view.merged ? "**Merged**" : (nextAction ?? view.title);
  const url = view.group.url;
  if (url === undefined) {
    return view.merged ? outcome : `${view.group.label} · ${outcome}`;
  }

  if (view.mergedChainPRs !== undefined) {
    let previousRepo: string | undefined;
    const links = view.mergedChainPRs.map((member) => {
      const { repository, label, short } = objectLabel(member);
      const shown = repository === previousRepo ? short : label;
      previousRepo = repository;
      return renderReference({ label: shown, url: member });
    });
    return `${outcome} · ${links.join(", ")} · Chain complete`;
  }

  const link = renderReference({ label: objectLabel(url).label, url });
  const chain =
    view.merged && view.mergedChainSize !== undefined
      ? ` · All ${String(view.mergedChainSize)} PRs in the chain merged`
      : "";
  return `${outcome} · ${link}${chain}`;
}

export function renderDirectNotice(
  notice: SafeNotice,
  checkRepairAllowed = false,
  configuredAction?: string | false,
): string {
  const view = noticeView(notice, "");
  if (configuredAction === false) {
    return heading(view);
  }

  const action = actionNextStep(notice, checkRepairAllowed);

  return heading(
    view,
    action === undefined ? undefined : (configuredAction ?? nextStepDefaults[action]),
  );
}

export function renderMergeNotice(notice: SafeNotice, summary: string, nextStep?: string): string {
  const view = noticeView(notice, "");
  const line = heading({ ...view, title: summary });
  return nextStep === undefined ? line : `${line} · ${nextStep}`;
}

export function renderTerminalNotice(body: string): string {
  return Bun.stripANSI(body)
    .split("\n")
    .filter(
      (line) =>
        messageReceiptId(line) === undefined &&
        !/^\[octo-(?:delivery:[a-f0-9-]+|digest:[a-f0-9-]+:\d+)\]$/u.test(line) &&
        !/^Merge updates were addressed to this session as (?:the PR owner|a PR subscriber|a PR owner or subscriber)\.$/u.test(
          line,
        ),
    )
    .map((line) => {
      let previousRepo: string | undefined;

      return line
        .replace(/[\p{Cc}\p{Cf}]/gu, "")
        .replaceAll("**", "")
        .replaceAll(
          /\[([\w./ #·-]+)\]\((https:\/\/github\.com\/[^)\s]+)\)/gu,
          (markdown, label: string, url: string) => {
            const destination = validPR(url) ?? validIssue(url);
            if (destination === undefined) {
              return markdown;
            }

            const object = objectLabel(destination);
            const shown =
              label === object.short && previousRepo === object.repository
                ? object.short
                : object.label;
            previousRepo = object.repository;
            return `\u001b]8;;${destination}\u001b\\${shown}\u001b]8;;\u001b\\`;
          },
        );
    })
    .join("\n");
}

const signalPriority = [
  "conflict",
  "check_failed",
  "changes_requested",
  "feedback_assessment",
  "review_feedback",
  "blocked",
  "review_unavailable",
  "ready",
  "checks_completed",
  "checks_passed",
] as const;

type PRSignal = (typeof signalPriority)[number];

const nextActions: Record<PRSignal, string | undefined> = {
  conflict: "Waiting for the PR owner to resolve the conflict",
  check_failed: "Inspect failed checks",
  changes_requested: "Waiting for the PR owner to address the requested changes",
  feedback_assessment: undefined,
  review_feedback: "Waiting for the PR owner to address the feedback",
  blocked: undefined,
  review_unavailable: undefined,
  ready: "Inspect readiness evidence",
  checks_completed: "Check merge readiness",
  checks_passed: "Check merge readiness",
};

function prSignal(value: string): value is PRSignal {
  return Object.hasOwn(nextActions, value);
}

interface DigestEntry extends NoticeView {
  revision?: { head: string; signal: PRSignal };
  nextAction?: string;
  nextStep?: string;
  ownerAssessmentHead?: string;
}

export interface DigestGroup {
  reference: NoticeReference;
  entries: DigestEntry[];
  instructions: string[];
}

function presentDigestEntry(
  view: NoticeView,
  notice: SafeNotice,
  shown: MessagePresentation | undefined,
  message: AgentMessage,
): DigestEntry {
  const entry: DigestEntry = view;
  const status = shown?.status;
  if (shown?.nextStep !== undefined) {
    entry.nextStep = shown.nextStep;
  }

  if (
    notice.mergeState === EntryState.WaitingOwner &&
    notice.assessment === "pending" &&
    notice.head !== undefined
  ) {
    entry.ownerAssessmentHead = notice.head;
  }

  if (
    status === undefined &&
    shown?.summary !== undefined &&
    (shown.nextStep !== undefined || notice.kind === "merge")
  ) {
    entry.title = shown.summary;
  }

  if (status !== undefined) {
    entry.title = {
      ready: "Ready",
      review_unavailable: "Checks complete · review status unavailable",
      blocked: shown?.summary ?? "Merge blocked · Blocker details unavailable",
      feedback_assessment:
        shown?.summary ?? "Checks complete · Review feedback requires owner assessment",
    }[status];
  }

  const action =
    status === undefined && message.ownerActionAllowed !== false
      ? actionNextStep(notice, message.checkRepairAllowed)
      : undefined;
  if (action !== undefined) {
    entry.nextAction = shown?.nextAction ?? nextStepDefaults[action];
  }

  const signal = status ?? notice.kind;
  const head = shown?.head ?? notice.head;
  if (
    entry.group.url !== undefined &&
    validPR(entry.group.url) !== undefined &&
    !entry.merged &&
    prSignal(signal) &&
    head !== undefined &&
    /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(head)
  ) {
    entry.revision = { head, signal };
  }

  return entry;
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
    const view = noticeView(notice, message.actionId);
    const shown = presentation?.(message);
    const entry = presentDigestEntry(view, notice, shown, message);
    const key =
      entry.group.url ?? (notice.kind === "issue" ? notice.subject?.id : undefined) ?? "octo";
    let group = groups.get(key);
    if (!group) {
      group = { reference: entry.group, entries: [], instructions: [] };
      groups.set(key, group);
    }

    group.entries.push(entry);
    for (const instruction of shown?.instructions?.split("\n") ?? []) {
      if (instruction !== "" && !group.instructions.includes(instruction)) {
        group.instructions.push(instruction);
      }
    }
  }
  return [...groups.values()];
}

function withCount(label: string, count: number): string {
  return count === 1 ? label : `${label} (${String(count)})`;
}

interface SignalCount {
  title: string;
  count: number;
  nextAction: string | undefined;
  nextStep: string | undefined;
}

function renderRevisionLine(
  reference: string,
  signals: ReadonlyMap<PRSignal, SignalCount>,
): string | undefined {
  const ordered = signalPriority.flatMap((signal) => {
    const item = signals.get(signal);
    return item ? [{ signal, ...item }] : [];
  });
  const first = ordered[0];
  if (first === undefined) {
    return undefined;
  }

  if (ordered.length === 1) {
    const line = withCount(`${first.nextAction ?? first.title} · ${reference}`, first.count);
    return first.nextStep === undefined ? line : `${line} · ${first.nextStep}`;
  }

  const reasons = ordered.map(({ signal, title, count }) =>
    withCount(signal === "ready" && first.signal !== "ready" ? "Readiness reported" : title, count),
  );
  const next = first.nextStep ?? first.nextAction ?? nextActions[first.signal];
  return [reference, ...reasons, ...(next === undefined ? [] : [next])].join(" · ");
}

function summarizeDigestEntries(entries: DigestEntry[], coveredMerges: ReadonlySet<string>) {
  const standalone = new Map<string, number>();
  const revisions = new Map<string, Map<PRSignal, SignalCount>>();
  const readyHeads = new Set(
    entries.flatMap((entry) =>
      entry.revision?.signal === "ready" && entry.nextStep !== undefined
        ? [entry.revision.head]
        : [],
    ),
  );
  for (const entry of entries) {
    if (entry.ownerAssessmentHead !== undefined && readyHeads.has(entry.ownerAssessmentHead)) {
      continue;
    }

    if (
      entry.merged &&
      entry.mergedChainSize === undefined &&
      entry.group.url !== undefined &&
      coveredMerges.has(entry.group.url)
    ) {
      continue;
    }

    if (entry.revision === undefined) {
      const headingText = heading(entry, entry.nextAction);
      const line =
        entry.nextStep === undefined ? headingText : `${headingText} · ${entry.nextStep}`;
      standalone.set(line, (standalone.get(line) ?? 0) + 1);
      continue;
    }

    const { head, signal } = entry.revision;
    let signals = revisions.get(head);
    if (!signals) {
      signals = new Map();
      revisions.set(head, signals);
    }

    const previous = signals.get(signal);
    signals.set(signal, {
      title: entry.title,
      count: (previous?.count ?? 0) + 1,
      nextAction: entry.nextAction ?? previous?.nextAction,
      nextStep: entry.nextStep ?? previous?.nextStep,
    });
  }
  return { standalone, revisions };
}

function renderGroup(group: DigestGroup, coveredMerges: ReadonlySet<string>): string {
  const { standalone, revisions } = summarizeDigestEntries(group.entries, coveredMerges);
  const url = group.reference.url;
  const lines = [...standalone].map(([line, count]) => withCount(line, count));
  if (url === undefined) {
    return lines.join("\n");
  }

  const link = renderReference({ label: objectLabel(url).label, url });
  const heads = [...revisions.keys()];
  for (const [head, signals] of revisions) {
    const prefix = head.slice(0, 8);
    const displayHead = heads.some((other) => other !== head && other.startsWith(prefix))
      ? head
      : prefix;
    const reference = heads.length > 1 ? `${link} @ ${displayHead}` : link;
    const line = renderRevisionLine(reference, signals);
    if (line !== undefined) {
      lines.push(line);
    }
  }
  return lines.join("\n");
}

export function renderDigest(
  messages: AgentMessage[],
  presentation?: (message: AgentMessage) => MessagePresentation,
): { body: string; messageIds: string[]; mergeTarget?: ReceiptTarget } {
  const candidates = messages.slice(0, 20);
  const presentations = new Map(candidates.map((message) => [message.id, presentation?.(message)]));

  function commonMergeTarget(rows: AgentMessage[]): ReceiptTarget | undefined {
    let selected: ReceiptTarget | undefined;
    for (const row of rows) {
      const current = presentations.get(row.id)?.mergeTarget;
      if (!current) {
        continue;
      }

      if (selected && JSON.stringify(selected) !== JSON.stringify(current)) {
        return undefined;
      }

      selected = current;
    }
    return selected;
  }

  function renderBody(rows: AgentMessage[]): string {
    const groups = digestGroups(rows, (message) => presentations.get(message.id) ?? {});
    const coveredMerges = new Set(
      groups.flatMap(({ entries }) => entries.flatMap((entry) => entry.mergedChainPRs ?? [])),
    );

    return groups
      .map((group) => renderGroup(group, coveredMerges))
      .filter((line) => line !== "")
      .join("\n");
  }

  const selected: AgentMessage[] = [];
  let body = "";
  for (const message of candidates) {
    const nextBody = renderBody([...selected, message]);
    if (Buffer.byteLength(nextBody) > 6000) {
      break;
    }

    selected.push(message);
    body = nextBody;
  }

  if (selected.length === 0) {
    throw new Error("No notification fits the digest size bound");
  }

  const mergeTarget = commonMergeTarget(selected);

  return {
    body,
    messageIds: selected.map((message) => message.id),
    ...(!mergeTarget ? {} : { mergeTarget }),
  };
}

// Marker and legacy command receipts both require an exact body match.
export function messageReceiptId(body: string): string | undefined {
  const footer = (body.split("\n").findLast((line) => line.trim() !== "") ?? "").replace(
    /^Ack: /u,
    "",
  );
  const marker = /^<!-- publisher-receipt:([a-f0-9-]{8,36}) -->$/u.exec(footer)?.[1];
  if (marker !== undefined) {
    return marker;
  }

  const fence = footer.match(/^`+/u)?.[0];
  if (fence === undefined) {
    return undefined;
  }

  const end = footer.indexOf(fence, fence.length);
  if (end < 0) {
    return undefined;
  }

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
