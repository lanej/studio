import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { selectorText } from "@lanej/pi-components";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { stateDirectory } from "../attempts.ts";
import { ExecutionPhase } from "../execution/phase.ts";
import { ExecutionStore, acceptedVerification, pendingDecision, type Execution } from "../execution/store.ts";
import { TaskDelivery } from "../planning/plan.ts";
import { showTask } from "../ui.ts";
import { HandoffPhase, type Discovery } from "./model.ts";

const statusKey = "studio-supervision";
const turnType = "studio:supervision";
const superviseTools = new Set(["recover_socrates_work", "ask_user_question", "read", "grep", "find", "ls"]);
const noticeSchema = z.object({ discovery: z.uuid(), operation: z.uuid(), receipts: z.array(z.string()).min(1) });

interface GoalStatus {
  state: "Queuing" | "Supervising" | "Attention needed" | "Complete";
  lines: string[];
  total: number;
  complete: number;
  receipts: string[];
}

export function supervisionStatus(record: Discovery, attempts: readonly Execution[]): GoalStatus | undefined {
  const handoff = record.handoff;
  if (handoff?.supervision === undefined) return undefined;
  const tasks = record.leadPlan.draft?.tasks ?? [];
  const total = tasks.length;
  if (handoff.phase !== HandoffPhase.Complete || record.graph === undefined || record.approved === undefined) {
    return {
      state: "Queuing",
      lines: [
        handoff.phase === HandoffPhase.Uncertain
          ? "Beads confirmation is uncertain. Reopen /plan-approve to reconcile the existing handoff."
          : "Waiting for Beads to confirm the approved graph.",
      ],
      total,
      complete: 0,
      receipts: [],
    };
  }

  const graph = record.graph;
  const tally = { complete: 0, attention: false };
  const receipts = ["approved"];
  const lines = tasks.map((task) => {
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
    const label = id === undefined ? task.title : `${task.title} · ${id}`;
    if (attempt === undefined) return `${label} · ${task.hold === true ? "Held" : "Queued"}`;
    const decision = pendingDecision(attempt);
    if (decision !== undefined) {
      receipts.push(`decision:${attempt.id}:${decision.id}`);
      tally.attention = true;
      return `${label} · Operator decision needed`;
    }
    if (attempt.phase === ExecutionPhase.Complete) {
      receipts.push(`settled:${attempt.id}:${attempt.phase}`);
      const reviewed = attempt.integrationReview ?? attempt.review;
      const delivered = task.delivery !== TaskDelivery.PullRequest || typeof attempt.merged === "string";
      if (acceptedVerification(attempt) && reviewed !== undefined && attempt.integration !== undefined && delivered) {
        tally.complete++;
        return `${label} · Verified and integrated ${attempt.integration.slice(0, 8)}`;
      }
      tally.attention = true;
      return `${label} · Completion receipts are incomplete`;
    }
    if (attempt.phase === ExecutionPhase.Parked || attempt.phase === ExecutionPhase.Uncertain) {
      tally.attention = true;
      receipts.push(`settled:${attempt.id}:${attempt.phase}:${String(attempt.recoveries)}`);
    }
    return `${label} · ${attempt.phase}`;
  });
  return {
    state: total > 0 && tally.complete === total ? "Complete" : tally.attention ? "Attention needed" : "Supervising",
    lines,
    total,
    complete: tally.complete,
    receipts,
  };
}

function goal(record: Discovery): GoalStatus | undefined {
  const directory = stateDirectory();
  if (!existsSync(join(directory, "runtime.sqlite"))) return supervisionStatus(record, []);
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
    if (entry.type !== "custom_message" || entry.customType !== turnType) continue;
    const notice = noticeSchema.safeParse(entry.details);
    if (notice.success && notice.data.discovery === record.id && notice.data.operation === record.handoff?.operation) {
      for (const receipt of notice.data.receipts) retained.add(receipt);
    }
  }
  return retained;
}

export function registerSupervision(
  pi: ExtensionAPI,
  selected: (ctx: ExtensionContext) => Discovery | undefined,
  change: (id: string, update: (row: Discovery) => void) => void,
  busy: () => boolean,
) {
  let active = false;
  let activeDiscovery: string | undefined;
  let inspecting = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastStatus: string | undefined;
  const stop = () => {
    clearInterval(timer);
    timer = undefined;
    lastStatus = undefined;
    active = false;
    activeDiscovery = undefined;
  };
  const refresh = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    const record = selected(ctx);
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
      if (received.length > 0)
        change(record.id, (row) => {
          const current = row.handoff?.supervision;
          if (row.handoff?.operation !== record.handoff?.operation || current?.session !== ownership.session) return;
          for (const receipt of received) {
            if (!current.received.includes(receipt)) current.received.push(receipt);
          }
        });
    }
    const status =
      result === undefined
        ? undefined
        : `${result.state} · ${String(result.complete)}/${String(result.total)} verified`;
    if (lastStatus !== status) {
      ctx.ui.setStatus(statusKey, status);
      lastStatus = status;
    }
    if (
      !record ||
      !ownership ||
      !result ||
      result.state === "Queuing" ||
      ownership.session !== ctx.sessionManager.getSessionId() ||
      busy() ||
      inspecting ||
      !ctx.isIdle() ||
      ctx.hasPendingMessages()
    )
      return;
    const receipts = result.receipts.filter((receipt) => !ownership.dispatched.includes(receipt));
    const operation = record.handoff?.operation;
    if (receipts.length === 0 || operation === undefined) return;
    const reservation = { accepted: false };
    change(record.id, (row) => {
      const current = row.handoff?.supervision;
      if (
        row.handoff?.operation !== operation ||
        current?.session !== ownership.session ||
        receipts.some((receipt) => current.dispatched.includes(receipt))
      )
        return;
      current.dispatched.push(...receipts);
      reservation.accepted = true;
    });
    if (reservation.accepted)
      pi.sendMessage(
        {
          customType: turnType,
          display: true,
          details: { discovery: record.id, operation, receipts },
          content: [
            `Studio supervision · ${result.state}`,
            `Approved graph ${record.title} · ${String(result.complete)}/${String(result.total)} verified.`,
            ...result.lines,
          ].join("\n"),
        },
        { triggerTurn: true },
      );
  };
  const watch = (ctx: ExtensionContext, approving = false) => {
    clearInterval(timer);
    timer = undefined;
    if (!ctx.hasUI) return;
    const update = () => {
      try {
        refresh(ctx);
      } catch {
        const status = "Supervision · status unavailable";
        if (lastStatus !== status) {
          ctx.ui.setStatus(statusKey, status);
          lastStatus = status;
        }
      }
    };
    update();
    if (!approving && selected(ctx)?.handoff?.supervision === undefined) return;
    timer = setInterval(update, 1500);
    timer.unref();
  };
  pi.on("session_start", (_event, ctx) => {
    watch(ctx);
  });
  pi.on("session_shutdown", stop);
  pi.on("before_agent_start", (event, ctx) => {
    active = event.messageType === "custom" && event.message.customType === turnType;
    activeDiscovery = undefined;
    if (event.messageType === "custom" && active) {
      const notice = noticeSchema.safeParse(event.message.details);
      const record = selected(ctx);
      const ownership = record?.handoff?.supervision;
      if (
        notice.success &&
        record?.id === notice.data.discovery &&
        record.handoff?.operation === notice.data.operation &&
        ownership?.session === ctx.sessionManager.getSessionId()
      ) {
        const retained = retainedReceipts(ctx, record);
        if (
          notice.data.receipts.every(
            (receipt) =>
              ownership.dispatched.includes(receipt) && !ownership.received.includes(receipt) && !retained.has(receipt),
          )
        ) {
          activeDiscovery = record.id;
        }
      }
    }
    if (active)
      return {
        systemPrompt:
          activeDiscovery === undefined
            ? `${event.systemPrompt}\n\nThis supervision notice belongs to a different or obsolete handoff. End the turn without acting.`
            : `${event.systemPrompt}\n\nA Studio supervision event started this turn. Inspect the approved handoff with recover_socrates_work. Use existing bounded corrections or resume when evidence authorizes them. Ask the operator about consequential changes. Never execute worker changes yourself, revise scope, or claim completion beyond the recorded receipts. If work is already progressing, give a short status and yield.`,
      };
    return undefined;
  });
  pi.on("tool_call", (event, ctx) => {
    if (
      active &&
      (activeDiscovery === undefined ||
        selected(ctx)?.id !== activeDiscovery ||
        !superviseTools.has(event.toolName) ||
        (event.toolName === "recover_socrates_work" && Reflect.get(event.input, "action") === "revise"))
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
      if (argument.trim() !== "") throw new Error("Use /goal to inspect the selected handoff");
      const record = selected(ctx);
      const result = record === undefined ? undefined : goal(record);
      if (result === undefined) {
        ctx.ui.notify("No supervision goal is active for the selected discovery.", "info");
        return;
      }
      inspecting = true;
      try {
        const queue = record?.handoff?.supervision;
        const unconfirmed = queue?.dispatched.some((receipt) => !queue.received.includes(receipt)) === true;
        await showTask(
          ctx,
          [
            `Supervision goal · ${result.state}`,
            `${selectorText(record?.title ?? "")} · ${String(result.complete)}/${String(result.total)} verified`,
            "",
            ...result.lines.map(selectorText),
            ...(unconfirmed ? ["", "Lead notification receipt is unconfirmed."] : []),
          ].join("\n"),
        );
      } finally {
        inspecting = false;
      }
    },
  });
  return { watch, active: () => active };
}
