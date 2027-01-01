import type { Api, Model } from "@earendil-works/pi-ai";
import {
  estimateTokens,
  type AgentSession,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { StudioConfig } from "../config.ts";
import { processFailure } from "../process.ts";
import {
  applyOmissions,
  cacheExpired,
  cacheExpiresAt,
  requestLifetime,
  sameRoute,
  selectOmissions,
  type Omission,
  type Omissions,
} from "../sessions/idle-trim.ts";
import type { DelegateActivity } from "./activity.ts";
import type { Attempt } from "./contracts.ts";
import { contextSize, trimEffect } from "../sessions/idle-status.ts";
import { save } from "./store.ts";

function route(session: AgentSession): Model<Api> | undefined {
  const model = session.model;
  const api: unknown = model?.api;
  return model && typeof api === "string" ? { ...model, api } : undefined;
}

export function parkSpecialist(session: AgentSession, record: Attempt, config: StudioConfig) {
  const model = route(session);
  if (!model) {
    return;
  }

  const last = session.messages.findLast((item) => item.role === "assistant");
  const ttlMs = requestLifetime(model, config.idleTrim);
  const observed = last && sameRoute(model, last) ? { message: last, ttlMs } : undefined;
  record.cache =
    observed && ttlMs !== undefined ? { timestamp: observed.message.timestamp, ttlMs } : undefined;
  record.idle ??= {};
  const status = record.idle;
  const now = Date.now();
  const expiry = config.idleTrim.enabled
    ? cacheExpiresAt(session.sessionManager.getBranch(), model, config.idleTrim, observed)
    : undefined;
  const candidates: Omissions =
    expiry !== undefined
      ? specialistReads(session, record, model, "", config.idleTrim, expiry)
      : new Map();
  status.trimAt =
    expiry !== undefined && trimEffect(candidates, new Set(record.omittedReads))
      ? expiry
      : undefined;
  const idle = config.idleCompaction;
  const usage = idle.enabled ? session.getContextUsage() : undefined;
  const due = now + idle.idleMs;
  const willTrim = status.trimAt !== undefined && status.trimAt <= due;
  const shrinks =
    willTrim &&
    usage !== undefined &&
    contextSize(applyOmissions(session.messages, candidates)) * 100 <
      idle.minimumContextPercent * usage.contextWindow;
  status.compactAt =
    usage?.percent != null && usage.percent >= idle.minimumContextPercent && !shrinks
      ? due
      : undefined;
}

// Snapshot reads always resolve the same blob. Keep the original call and its ID,
// so the specialist can recover the exact text with its existing read tool.
function snapshotReads(branch: readonly SessionEntry[], ids: ReadonlySet<string>): Omissions {
  const edited = new Set(
    branch.flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : [])),
  );
  const omissions = new Map<string, Omission>();
  for (const entry of branch) {
    if (entry.type !== "message" || !ids.has(entry.id) || edited.has(entry.id)) {
      continue;
    }

    const original = entry.message;
    if (original.role !== "toolResult" || original.toolName !== "read" || original.isError) {
      continue;
    }

    const part = original.content[0];
    if (part?.type !== "text" || original.content.length !== 1) {
      continue;
    }

    omissions.set(original.toolCallId, {
      entryId: entry.id,
      original,
      text: part.text,
      replacement: {
        ...original,
        content: [
          {
            type: "text",
            text: "[Older file read omitted. Repeat the same read on the pinned snapshot to retrieve it.]",
          },
        ],
      },
    });
  }
  return omissions;
}

export function specialistReads(
  session: Pick<AgentSession, "messages" | "sessionManager">,
  record: Attempt,
  model: Model<Api>,
  prompt: string,
  config: StudioConfig["idleTrim"],
  now: number,
): Omissions {
  if (!config.enabled) {
    return new Map();
  }

  const branch = session.sessionManager.getBranch();
  const last = session.messages.findLast((item) => item.role === "assistant");
  const observed =
    last && record.cache?.timestamp === last.timestamp
      ? { message: last, ttlMs: record.cache.ttlMs }
      : undefined;
  const held = snapshotReads(branch, new Set(record.omittedReads));
  if (!cacheExpired(branch, model, config, observed, now)) {
    return held;
  }

  const selected = selectOmissions(
    [...session.messages, { role: "user", content: prompt, timestamp: now }],
    branch,
    session.sessionManager.getCwd(),
    new Set(["read"]),
    held,
  );
  return snapshotReads(branch, new Set([...selected.values()].map((item) => item.entryId)));
}

// A parked specialist has no running host. Apply the idle policies once when a
// new turn actually needs that history, before the runner submits the prompt.
export async function prepareResume(
  session: AgentSession,
  agent: DelegateActivity,
  prompt: string,
  config: StudioConfig,
  signal: AbortSignal,
) {
  const model = route(session);
  if (!model || signal.aborted) {
    return;
  }

  const record = agent.attempt;
  record.idle ??= {};
  const status = record.idle;
  status.compactAt = status.trimAt = undefined;
  const now = Date.now();
  const omissions: Omissions = specialistReads(
    session,
    record,
    model,
    prompt,
    config.idleTrim,
    now,
  );
  const idle = config.idleCompaction;
  const elapsed = now - (record.updatedAt ?? now);
  if (idle.enabled && elapsed >= idle.idleMs) {
    const usage = session.getContextUsage();
    const history = session.sessionManager
      .getBranch()
      .findLast((entry) => entry.type === "message")?.id;
    if (
      history !== undefined &&
      history !== record.lastIdleAttempt &&
      usage?.percent != null &&
      usage.percent >= idle.minimumContextPercent
    ) {
      const retained = applyOmissions(session.messages, omissions).reduce(
        (total, item) => total + estimateTokens(item),
        0,
      );
      if (
        omissions.size === 0 ||
        retained * 100 >= idle.minimumContextPercent * usage.contextWindow
      ) {
        agent.activity = "Compacting";
        record.lastIdleAttempt = history;
        save(record);
        const cancel = () => {
          session.abortCompaction();
        };
        signal.addEventListener("abort", cancel, { once: true });
        try {
          const before = contextSize(session.messages);
          await session.compact(
            "Preserve the assignment, pinned revision, evidence and file paths, findings, operator questions and outstanding work.",
          );
          status.compacted = { before, after: contextSize(session.messages), at: Date.now() };
          record.omittedReads = undefined;
          return;
        } catch (error) {
          agent.notice = "Idle compaction failed. " + processFailure(error).message;
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      }
    }
  }

  status.trimmed = trimEffect(omissions, new Set(record.omittedReads)) ?? status.trimmed;
  record.omittedReads = Array.from(omissions.values(), (item) => item.entryId);
  if (omissions.size === 0) {
    return;
  }

  const previous = session.agent.transformContext;
  session.agent.transformContext = async (messages, abort) =>
    applyOmissions(previous ? await previous(messages, abort) : messages, omissions);
}
