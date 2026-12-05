import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { selectorText } from "@lanej/pi-components";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { defaultPaneKeybindings } from "../components/pane-keybindings.ts";
import { defaultDisplayRefresh, loadConfig } from "../config.ts";
import { stateDirectory } from "../config/state.ts";
import { ExecutionPhase } from "../execution/phase.ts";
import { readRuntimeStatus, statusLine, type RuntimeStatus } from "../execution/status.ts";
import { ExecutionStore, acceptedVerification, pendingDecision, type Execution } from "../execution/store.ts";
import { activeWorkerPanes, switchToWorkerPane, workerPaneCaller } from "../execution/worker-terminal.ts";
import { TaskDelivery } from "../planning/plan.ts";
import { runtimeWorkerState } from "../tasks/workers.ts";
import { HandoffPhase, type Discovery } from "./model.ts";
import { showSupervision, type SupervisionBead, type SupervisionPaneTarget } from "./supervision-panel.ts";

const statusKey = "studio-supervision";
const turnType = "studio:supervision";
const superviseTools = new Set(["recover_socrates_work", "ask_user_question", "read", "grep", "find", "ls"]);
const noticeSchema = z.object({
  discovery: z.uuid(),
  operation: z.uuid(),
  receipts: z.array(z.string()).min(1),
});

interface GoalStatus {
  state: "Queuing" | "Supervising" | "Attention needed" | "Complete";
  beads: SupervisionBead[];
  handoffNote?: string;
  total: number;
  complete: number;
  receipts: string[];
}

function latestGoalAttempt(
  attempts: readonly Execution[],
  project: string,
  revision: string,
  approval: string,
  bead: string,
): Execution | undefined {
  return attempts.findLast(
    (item) =>
      item.project === project &&
      item.bead?.id === bead &&
      item.bead.metadata["studio.graph"] === revision &&
      item.bead.metadata["studio.approval"] === approval,
  );
}

export function supervisionPaneScope(record: Discovery | undefined) {
  const handoff = record?.handoff;
  if (
    record === undefined ||
    handoff?.phase !== HandoffPhase.Complete ||
    handoff.supervision === undefined ||
    record.graph?.["root"] === undefined ||
    record.approved !== handoff.digest ||
    record.revision !== handoff.revision
  )
    return undefined;
  return {
    discovery: record.id,
    project: record.project,
    operation: handoff.operation,
    session: handoff.supervision.session,
    target: handoff.target,
    revision: handoff.revision,
    approval: handoff.digest,
    graph: record.graph,
  };
}

function scopedGoalRuntime(record: Discovery, snapshot: RuntimeStatus): RuntimeStatus {
  const scope = supervisionPaneScope(record);
  const attempts = new Map<string, Execution>();
  if (scope !== undefined) {
    for (const task of record.leadPlan.draft?.tasks ?? []) {
      const bead = scope.graph[task.key];
      if (bead === undefined || bead === scope.graph["root"]) continue;
      const attempt = latestGoalAttempt(snapshot.attempts, scope.target.id, scope.revision, scope.approval, bead);
      // A newer non-live attempt must not expose an older launch for the same bead.
      if (attempt !== undefined && (attempt.interactive ?? attempt.hostTerminal) !== undefined)
        attempts.set(attempt.id, attempt);
    }
  }
  return { ...snapshot, attempts: [...attempts.values()] };
}

export function supervisionStatus(record: Discovery, attempts: readonly Execution[]): GoalStatus | undefined {
  const handoff = record.handoff;
  if (handoff?.supervision === undefined) return undefined;
  const tasks = record.leadPlan.draft?.tasks ?? [];
  const total = tasks.length;
  if (handoff.phase !== HandoffPhase.Complete || record.graph === undefined || record.approved === undefined) {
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

  const { graph, approved } = record;
  const tally = { complete: 0, attention: false };
  const receipts = ["approved"];
  const beads = tasks.map((task): SupervisionBead => {
    const id = graph[task.key];
    const attempt =
      id === undefined ? undefined : latestGoalAttempt(attempts, handoff.target.id, handoff.revision, approved, id);
    const bead = { id, title: task.title };
    const prerequisites = task.blockedBy.map((key) => tasks.find((item) => item.key === key)?.title ?? key);
    const after = prerequisites.length === 0 ? undefined : `After ${prerequisites.join(", ")}`;
    if (attempt === undefined)
      return {
        ...bead,
        group: "Waiting",
        status: task.hold === true ? "On hold" : "Queued",
        detail: after,
      };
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
      const delivered = task.delivery !== TaskDelivery.PullRequest || typeof attempt.merged === "string";
      if (acceptedVerification(attempt) && reviewed !== undefined && attempt.integration !== undefined && delivered) {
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
      worker?.activity === "attention" ? "Needs attention" : worker?.activity === "waiting" ? "Waiting" : "In progress";
    if (group === "Needs attention") tally.attention = true;
    if (attempt.phase === ExecutionPhase.Parked || attempt.phase === ExecutionPhase.Uncertain)
      receipts.push(`settled:${attempt.id}:${attempt.phase}:${String(attempt.recoveries)}`);
    let detail: string | undefined;
    if (group === "Needs attention") {
      const exit = attempt.verification?.exitCode;
      const inspect = "Inspect the bead’s retained evidence in the Studio dashboard.";
      detail =
        attempt.reviewFinding ??
        (typeof exit === "number" && exit !== 0 ? `Verification exited ${String(exit)}. ${inspect}` : inspect);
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
    state: total > 0 && tally.complete === total ? "Complete" : tally.attention ? "Attention needed" : "Supervising",
    beads,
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

const goalPaneAdapters = {
  keys: async () => {
    const config = await loadConfig();
    return {
      ...config.keybindings.runtimeStatus,
      refreshMs: config.display.refresh.supervision_ms,
    };
  },
  caller: workerPaneCaller,
  panes: activeWorkerPanes,
  read: readRuntimeStatus,
  status: goal,
  show: showSupervision,
};

type GoalContext = Pick<ExtensionContext, "hasUI"> & {
  sessionManager: Pick<ExtensionContext["sessionManager"], "getSessionId">;
  ui: Pick<ExtensionContext["ui"], "custom" | "notify">;
};

export async function inspectSupervisionGoal(
  ctx: GoalContext,
  selected: () => Discovery | undefined,
  adapters = goalPaneAdapters,
  navigation = defaultPaneKeybindings.supervision,
): Promise<void> {
  const record = selected();
  if (record?.handoff?.supervision === undefined) {
    ctx.ui.notify("No supervision goal is active for the selected discovery.", "info");
    return;
  }
  if (!ctx.hasUI) return;

  const session = ctx.sessionManager.getSessionId();
  const scope = supervisionPaneScope(record);
  const controls = await adapters.keys().catch(() => undefined);
  const occupied = new Set([...navigation.close, ...navigation.up, ...navigation.down, ...navigation.refresh]);
  const workerPane = (controls?.workerPane ?? []).filter((key) => !occupied.has(key));
  const activate = (controls?.activate ?? []).filter((key) => !occupied.has(key));
  const keys = { ...navigation, workerPane, activate };
  const caller = keys.workerPane.length === 0 || scope === undefined ? undefined : await adapters.caller();
  const currentSelection = () => {
    if (ctx.sessionManager.getSessionId() !== session) return undefined;
    const current = selected();
    return current?.id === record.id ? current : undefined;
  };
  const sameScope = (current: Discovery | undefined) =>
    scope !== undefined && isDeepStrictEqual(scope, supervisionPaneScope(current));

  const target = await adapters.show(
    ctx,
    keys,
    async () => {
      const snapshot = caller === undefined ? undefined : await adapters.read().catch(() => undefined);
      const current = currentSelection();
      if (current === undefined) return undefined;
      const status = snapshot === undefined ? adapters.status(current) : supervisionStatus(current, snapshot.attempts);
      if (status === undefined) return undefined;
      const panes: SupervisionPaneTarget[] = [];
      if (snapshot !== undefined && sameScope(current)) {
        const scoped = scopedGoalRuntime(current, snapshot);
        const observed = await adapters.panes(scoped);
        if (sameScope(currentSelection())) {
          for (const attempt of scoped.attempts) {
            const pane = observed.get(attempt.id);
            if (pane !== undefined && attempt.bead !== undefined)
              panes.push({
                attempt: attempt.id,
                bead: attempt.bead.id,
                title: attempt.bead.title,
                role: attempt.phase === ExecutionPhase.Reviewing ? "Reviewer" : "Worker",
                pane,
              });
          }
        }
      }
      const queue = current.handoff?.supervision;
      return {
        ...status,
        title: current.title,
        root: current.graph?.["root"],
        noticePending: queue?.dispatched.some((receipt) => !queue.received.includes(receipt)) === true,
        panes,
      };
    },
    controls?.refreshMs ?? defaultDisplayRefresh.supervision_ms,
  );
  if (target === undefined || caller === undefined) return;
  try {
    await switchToWorkerPane(
      caller,
      target.attempt,
      target.pane,
      async () => {
        const snapshot = await adapters.read();
        const current = currentSelection();
        return current !== undefined && sameScope(current) ? scopedGoalRuntime(current, snapshot) : undefined;
      },
      () => sameScope(currentSelection()),
      adapters,
    );
  } catch (error) {
    ctx.ui.notify(statusLine(error instanceof Error ? error.message : String(error)), "warning");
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
  keys = defaultPaneKeybindings.supervision,
) {
  let active = false;
  let activeDiscovery: string | undefined;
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
    timer = setInterval(update, defaultDisplayRefresh.supervision_ms);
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
      await inspectSupervisionGoal(ctx, () => selected(ctx), goalPaneAdapters, keys);
    },
  });
  return { watch, active: () => active };
}
