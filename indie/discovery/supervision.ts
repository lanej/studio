import { loadConfig } from "../config.ts";
import { defaultPaneKeybindings } from "../components/pane-keybindings.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { selectorText } from "@lanej/pi-components";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { stateDirectory } from "../config/state.ts";
import { ExecutionPhase } from "../execution/phase.ts";
import {
  ExecutionStore,
  acceptedVerification,
  pendingDecision,
  type Execution,
} from "../execution/store.ts";
import { TaskDelivery } from "../planning/plan.ts";
import { runtimeWorkerState } from "../tasks/workers.ts";
import { HandoffPhase, type Discovery, type DiscoveryHandoff } from "./model.ts";
import { showSupervision, type SupervisionBead } from "./supervision-panel.ts";

const statusKey = "studio-supervision";
const supervisionPollMs = 1_500;
const noticeRetryMs = 10_000;
const turnType = "studio:supervision";

/**
 * Supervision requests start from the current operator/goal turn, not from the
 * discovery dialogue. The persisted approval and task receipts are authoritative.
 */
export function supervisionContext<
  T extends { readonly role: string; readonly customType?: string },
>(messages: readonly T[]): T[] {
  const start = messages.findLastIndex(
    (message) =>
      message.role === "user" || (message.role === "custom" && message.customType === turnType),
  );
  return start < 0 ? [] : messages.slice(start);
}

const superviseTools = new Set([
  "recover_morris_work",
  "ask_user_question",
  "read",
  "grep",
  "find",
  "ls",
]);
const noticeSchema = z.object({
  discovery: z.uuid(),
  operation: z.uuid(),
  dispatch: z.uuid().optional(),
  receipts: z.array(z.string()).min(1),
});

export function reserveSupervisionNotice(
  ownership: NonNullable<DiscoveryHandoff["supervision"]>,
  receipts: readonly string[],
  now: number,
) {
  if (ownership.dispatch !== undefined && ownership.dispatch.retryAt > now) {
    return undefined;
  }

  const pending = receipts.filter((receipt) => !ownership.received.includes(receipt));
  if (pending.length === 0) {
    return undefined;
  }

  ownership.dispatch = { id: crypto.randomUUID(), retryAt: now + noticeRetryMs };
  ownership.dispatched = [...new Set([...ownership.dispatched, ...pending])];
  return { dispatch: ownership.dispatch.id, receipts: pending };
}

interface GoalStatus {
  state: "Queuing" | "Supervising" | "Attention needed" | "Complete";
  beads: SupervisionBead[];
  handoffNote?: string;
  total: number;
  complete: number;
  receipts: string[];
}

export function supervisionStatus(
  record: Discovery,
  attempts: readonly Execution[],
): GoalStatus | undefined {
  const handoff = record.handoff;
  if (handoff?.supervision === undefined) {
    return undefined;
  }

  const tasks = record.leadPlan.draft?.tasks ?? [];
  const total = tasks.length;
  if (
    handoff.phase !== HandoffPhase.Complete ||
    record.graph === undefined ||
    record.approved === undefined
  ) {
    return {
      state: "Queuing",
      beads: [],
      handoffNote:
        handoff.phase === HandoffPhase.Uncertain
          ? "Beads confirmation is uncertain. Reopen /plan-approve to reconcile the existing handoff."
          : "Waiting for Beads to confirm the approved graph.",
      total,
      complete: 0,
      receipts: [],
    };
  }

  const graph = record.graph;
  const tally = { complete: 0, attention: false };
  const receipts = ["approved"];
  const beads = tasks.map((task): SupervisionBead => {
    const id = graph[task.key];
    const attempt =
      id === undefined
        ? undefined
        : attempts.findLast(
            (item) =>
              item.project === handoff.target.id &&
              item.bead?.id === id &&
              item.bead.metadata["studio.graph"] === handoff.revision &&
              item.bead.metadata["studio.approval"] === record.approved,
          );
    const bead = { id, title: task.title };
    const prerequisites = task.blockedBy.map(
      (key) => tasks.find((item) => item.key === key)?.title ?? key,
    );
    const after = prerequisites.length === 0 ? undefined : `After ${prerequisites.join(", ")}`;
    if (attempt === undefined) {
      return {
        ...bead,
        group: "Waiting",
        status: task.hold === true ? "On hold" : "Queued",
        detail: after,
      };
    }

    const decision = pendingDecision(attempt);
    if (decision !== undefined) {
      receipts.push(`decision:${attempt.id}:${decision.id}`);
      tally.attention = true;

      return {
        ...bead,
        group: "Needs attention",
        status: "Decision pending",
        detail: decision.question,
      };
    }

    if (attempt.phase === ExecutionPhase.Complete) {
      receipts.push(`settled:${attempt.id}:${attempt.phase}`);
      const reviewed = attempt.integrationReview ?? attempt.review;
      const delivered =
        task.delivery !== TaskDelivery.PullRequest || typeof attempt.merged === "string";
      if (
        acceptedVerification(attempt) &&
        reviewed !== undefined &&
        attempt.integration !== undefined &&
        delivered
      ) {
        tally.complete++;

        return {
          ...bead,
          group: "Verified",
          status: "Reviewed and integrated",
          detail: `Commit ${attempt.integration.slice(0, 8)}${attempt.pr === undefined ? "" : ` · ${attempt.pr}`}`,
        };
      }

      tally.attention = true;
      const missing = [
        ...(!acceptedVerification(attempt) ? ["verification"] : []),
        ...(reviewed === undefined ? ["independent review"] : []),
        ...(attempt.integration === undefined ? ["integration"] : []),
        ...(!delivered ? ["pull request merge"] : []),
      ];

      return {
        ...bead,
        group: "Needs attention",
        status: "Missing evidence",
        detail: missing.join(", "),
      };
    }

    const worker = runtimeWorkerState(attempt);
    const group =
      worker?.activity === "attention"
        ? "Needs attention"
        : worker?.activity === "waiting"
          ? "Waiting"
          : "In progress";
    if (group === "Needs attention") {
      tally.attention = true;
    }

    if (attempt.phase === ExecutionPhase.Parked || attempt.phase === ExecutionPhase.Uncertain) {
      receipts.push(`settled:${attempt.id}:${attempt.phase}:${String(attempt.recoveries)}`);
    }

    let detail: string | undefined;
    if (group === "Needs attention") {
      const exit = attempt.verification?.exitCode;
      const inspect = "Inspect the bead’s retained evidence in the Studio dashboard.";
      detail =
        attempt.reviewFinding ??
        (typeof exit === "number" && exit !== 0
          ? `Verification exited ${String(exit)}. ${inspect}`
          : inspect);
    } else if (attempt.phase === ExecutionPhase.Queued) {
      detail = after;
    } else if (worker?.role === "Reviewer") {
      detail = attempt.reviewer?.model;
    } else if (worker?.role === "Worker" && group === "In progress") {
      detail = attempt.worker?.model;
    }

    return { ...bead, group, status: worker?.phase ?? attempt.phase, detail };
  });

  return {
    state:
      total > 0 && tally.complete === total
        ? "Complete"
        : tally.attention
          ? "Attention needed"
          : "Supervising",
    beads,
    total,
    complete: tally.complete,
    receipts,
  };
}

function goal(record: Discovery): GoalStatus | undefined {
  const directory = stateDirectory();
  if (!existsSync(join(directory, "runtime.sqlite"))) {
    return supervisionStatus(record, []);
  }

  const store = new ExecutionStore(directory, true);
  try {
    return supervisionStatus(record, store.attempts());
  } finally {
    store.close();
  }
}

function retainedReceipts(ctx: ExtensionContext, record: Discovery): Set<string> {
  const retained = new Set<string>();
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "custom_message" || entry.customType !== turnType) {
      continue;
    }

    const notice = noticeSchema.safeParse(entry.details);
    if (
      notice.success &&
      notice.data.discovery === record.id &&
      notice.data.operation === record.handoff?.operation &&
      notice.data.dispatch === record.handoff.supervision?.dispatch?.id
    ) {
      for (const receipt of notice.data.receipts) {
        retained.add(receipt);
      }
    }
  }
  return retained;
}

export function registerSupervision(
  pi: ExtensionAPI,
  selected: (ctx: ExtensionContext) => Discovery | undefined,
  change: (id: string, update: (row: Discovery) => void) => void,
  busy: () => boolean,
  keys = defaultPaneKeybindings.supervision,
) {
  let active = false;
  let activeDiscovery: string | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastStatus: string | undefined;
  let generation = 0;
  const stop = () => {
    generation++;
    clearInterval(timer);
    timer = undefined;
    lastStatus = undefined;
    active = false;
    activeDiscovery = undefined;
  };
  const refresh = async (ctx: ExtensionContext, watching: number) => {
    if (!ctx.hasUI) {
      return;
    }

    const selection = selected(ctx);
    const enabled =
      selection?.handoff?.supervision !== undefined && (await loadConfig()).runtime.enabled;
    if (watching !== generation) {
      return;
    }

    const record = selected(ctx);
    if (
      record?.id !== selection?.id ||
      record?.handoff?.operation !== selection?.handoff?.operation
    ) {
      return;
    }

    const ownership = record?.handoff?.supervision;
    const result = ownership === undefined || record === undefined ? undefined : goal(record);
    if (
      record !== undefined &&
      ownership?.session === ctx.sessionManager.getSessionId() &&
      ownership.dispatched.some((receipt) => !ownership.received.includes(receipt))
    ) {
      const retained = retainedReceipts(ctx, record);
      const received = ownership.dispatched.filter(
        (receipt) => retained.has(receipt) && !ownership.received.includes(receipt),
      );
      if (received.length > 0) {
        change(record.id, (row) => {
          const current = row.handoff?.supervision;
          if (
            row.handoff?.operation !== record.handoff?.operation ||
            current?.session !== ownership.session ||
            current.dispatch?.id !== ownership.dispatch?.id
          ) {
            return;
          }

          for (const receipt of received) {
            if (!current.received.includes(receipt)) {
              current.received.push(receipt);
            }
          }
          if (current.dispatch !== undefined) {
            current.dispatch.retryAt = 0;
          }
        });
      }
    }

    const status =
      result === undefined
        ? undefined
        : `${!enabled && result.state !== "Complete" ? "Supervision paused" : result.state} · ${String(result.complete)}/${String(result.total)} verified`;
    if (lastStatus !== status) {
      ctx.ui.setStatus(statusKey, status);
      lastStatus = status;
    }

    if (
      !record ||
      !ownership ||
      !result ||
      !enabled ||
      result.state === "Queuing" ||
      ownership.session !== ctx.sessionManager.getSessionId() ||
      busy() ||
      !ctx.isIdle() ||
      ctx.hasPendingMessages()
    ) {
      return;
    }

    const operation = record.handoff?.operation;
    const latest = selected(ctx)?.handoff?.supervision;
    if (operation === undefined || latest?.session !== ownership.session) {
      return;
    }

    const now = Date.now();
    if (
      (latest.dispatch !== undefined && latest.dispatch.retryAt > now) ||
      result.receipts.every((receipt) => latest.received.includes(receipt))
    ) {
      return;
    }

    let notice: ReturnType<typeof reserveSupervisionNotice>;
    change(record.id, (row) => {
      const current = row.handoff?.supervision;
      if (row.handoff?.operation !== operation || current?.session !== ownership.session) {
        return;
      }

      notice = reserveSupervisionNotice(current, result.receipts, now);
    });
    if (notice !== undefined) {
      pi.sendMessage(
        {
          customType: turnType,
          display: true,
          details: { discovery: record.id, operation, ...notice },
          content: [
            `Studio supervision · ${result.state}`,
            `Approved graph ${record.title} · ${String(result.complete)}/${String(result.total)} verified.`,
            ...result.beads.map(({ title, id, status }) =>
              [title, id, status]
                .filter(Boolean)
                .map((part) => selectorText(part ?? ""))
                .join(" · "),
            ),
          ].join("\n"),
        },
        { triggerTurn: true },
      );
    }
  };
  const watch = (ctx: ExtensionContext, approving = false) => {
    const watching = ++generation;
    clearInterval(timer);
    timer = undefined;
    if (!ctx.hasUI) {
      return;
    }

    let refreshing = false;
    const refreshOnce = async () => {
      if (refreshing) {
        return;
      }

      refreshing = true;
      try {
        await refresh(ctx, watching);
      } catch {
        if (watching !== generation) {
          return;
        }

        const status = "Supervision · status unavailable";
        if (lastStatus !== status) {
          ctx.ui.setStatus(statusKey, status);
          lastStatus = status;
        }
      } finally {
        refreshing = false;
      }
    };
    const update = () => {
      void refreshOnce().catch((error: unknown) => {
        console.error(error);
      });
    };
    update();
    if (!approving && selected(ctx)?.handoff?.supervision === undefined) {
      return;
    }

    timer = setInterval(update, supervisionPollMs);
    timer.unref();
  };
  pi.on("session_start", (_event, ctx) => {
    watch(ctx);
  });
  pi.on("session_tree", (_event, ctx) => {
    watch(ctx);
  });
  pi.on("session_shutdown", stop);
  pi.on("before_agent_start", async (event, ctx) => {
    active = event.messageType === "custom" && event.message.customType === turnType;
    activeDiscovery = undefined;
    const record = selected(ctx);
    const ownership = record?.handoff?.supervision;
    if (event.messageType === "custom" && active) {
      const notice = noticeSchema.safeParse(event.message.details);
      if (
        notice.success &&
        record?.id === notice.data.discovery &&
        record.handoff?.operation === notice.data.operation &&
        ownership?.session === ctx.sessionManager.getSessionId() &&
        notice.data.dispatch === ownership.dispatch?.id
      ) {
        const retained = retainedReceipts(ctx, record);
        if (
          notice.data.receipts.every(
            (receipt) =>
              ownership.dispatched.includes(receipt) &&
              !ownership.received.includes(receipt) &&
              !retained.has(receipt),
          )
        ) {
          activeDiscovery = record.id;
        }
      }
    } else if (
      record !== undefined &&
      record.handoff?.phase === HandoffPhase.Complete &&
      ownership?.session === ctx.sessionManager.getSessionId() &&
      (await loadConfig()).runtime.enabled &&
      selected(ctx)?.handoff?.operation === record.handoff.operation &&
      goal(record)?.state !== "Complete"
    ) {
      active = true;
      activeDiscovery = record.id;
    }

    if (active) {
      return {
        systemPrompt:
          activeDiscovery === undefined
            ? `${event.systemPrompt}\n\nThis supervision notice belongs to a different or obsolete handoff. End the turn without acting.`
            : `${event.systemPrompt}\n\nStudio is supervising the approved handoff · ${record?.title ?? "Unknown goal"} · discovery ${record?.id ?? "unknown"} · root bead ${record?.graph?.["root"] ?? "unknown"}. Prior discovery dialogue is excluded from this model turn. First read the approved specification, plan and current execution receipts with recover_morris_work; the saved discovery and Beads records, not conversation summaries, are authoritative. Apply bounded corrections only when current evidence authorizes them. Leave implementation to Producer and report completion from verified receipts. If work is progressing, report a short status and yield.`,
      };
    }

    return undefined;
  });
  pi.on("context", (event) => {
    if (!active) {
      return undefined;
    }

    // A stale notice retains its own turn for diagnosis, but cannot use recovery tools.
    return { messages: supervisionContext(event.messages) };
  });
  pi.on("tool_call", (event, ctx) => {
    if (
      active &&
      (activeDiscovery === undefined ||
        selected(ctx)?.id !== activeDiscovery ||
        !superviseTools.has(event.toolName) ||
        (event.toolName === "recover_morris_work" &&
          Reflect.get(event.input, "action") === "revise"))
    ) {
      return {
        block: true,
        reason: "The supervision turn uses the approved handoff and its bounded recovery actions.",
      };
    }

    return undefined;
  });
  pi.on("agent_settled", () => {
    active = false;
    activeDiscovery = undefined;
  });
  pi.registerCommand("goal", {
    description: "Inspect the selected Studio supervision goal",
    async handler(argument, ctx) {
      if (argument.trim() !== "") {
        throw new Error("Use /goal to inspect the selected handoff");
      }

      const record = selected(ctx);
      if (record?.handoff?.supervision === undefined) {
        ctx.ui.notify("No supervision goal is active for the selected discovery.", "info");
        return;
      }

      const { supervision_ms: refreshMs } = (await loadConfig()).display.refresh;
      await showSupervision(
        ctx,
        () => {
          const current = selected(ctx);
          if (current === undefined || current.id !== record.id) {
            return undefined;
          }

          const status = goal(current);
          if (status === undefined) {
            return undefined;
          }

          const queue = current.handoff?.supervision;

          return {
            ...status,
            title: current.title,
            root: current.graph?.["root"],
            noticePending:
              queue !== undefined &&
              status.receipts.some((receipt) => !queue.received.includes(receipt)),
          };
        },
        keys,
        refreshMs,
      );
    },
  });
  return { watch, active: () => active };
}
