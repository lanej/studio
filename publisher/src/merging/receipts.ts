import { shortId } from "../tracking/identifiers.js";
import { CheckWatchState } from "../tracking/checks.js";
import type { AgentMessage } from "../tracking/inbox.js";
import type { TrackingService } from "../tracking/service.js";
import {
  ActionState,
  usesNativePullInbox,
  type Action,
  type PRObservation,
  type TrackedPR,
} from "../tracking/types.js";
import {
  checkGate,
  feedbackKey,
  fingerprint,
  graphKey,
  pendingReviewReason,
  reviewGate,
} from "./policy.js";
import { currentMergeChecks } from "./checks.js";
import {
  ChainState,
  EntryState,
  isOwnerAssessmentWait,
  terminal,
  type MergeEntry,
} from "./contracts.js";
import type { MergeSnapshot } from "./github.js";
import type { MergeStore } from "./store.js";
import type {
  CheckBlocker,
  MessagePresentation,
  ReceiptTarget,
  RepositoryNextStep,
} from "./receipt-types.js";
import { NoticeSubjectKind } from "../security/notifications.js";
import type { NextStep } from "../repository/contracts.js";
import { activeBlocker, blockerPrompt, mergeBlocker, observedCheckBlocker } from "./blockers.js";
import { actionNextStep, nextStepDefaults } from "../notifications/next-steps.js";

// Timing and provider diagnostics may arrive late without changing merge eligibility.
function eligibilityChecks(evidence: PRObservation["checks"] | undefined) {
  if (evidence === undefined || evidence.state === "unavailable") {
    return evidence;
  }

  return {
    ...evidence,
    value: evidence.value.map((check) => ({
      ...check,
      durationMs: undefined,
      errorOutput: undefined,
    })),
  };
}

// Observation time alone does not invalidate the decision. Evidence and authority do.
export function receiptContext(store: MergeStore, pr: TrackedPR): string {
  const o = pr.observation;
  const renamedURL = store.tracking.renamedPRURL(pr.url);

  return fingerprint([
    pr.trackingEpoch,
    pr.ownerAgentId,
    o?.headSha,
    o?.targetBase,
    o?.lifecycle,
    o?.mergeability,
    eligibilityChecks(o?.checks),
    eligibilityChecks(o?.workflows),
    o?.reviews,
    !o ? undefined : feedbackKey(o),
    graphKey(store.dependencies(), pr.id),
    ...(renamedURL === undefined ? [] : [renamedURL]),
  ]);
}

function publicReason(reason: string): string {
  return reason.startsWith("Readiness unavailable:") ? "readiness unavailable" : reason;
}

function recordReadinessInstructions(url: string, head: string): string {
  return `When this commit has been reviewed and merging is authorized, record readiness with \`publisher pr ready ${url} --head ${head}\`. Publisher will recheck eligibility before merging.`;
}

export class ReceiptMerges {
  constructor(
    private store: MergeStore,
    private tracking: TrackingService,
    private inspect: (
      prId: string,
      observation: PRObservation,
      checks: readonly string[],
    ) => Promise<MergeSnapshot>,
    private now: () => number,
    private repositoryInstructions?: (message: AgentMessage) => string | undefined,
    private repositoryNextStep?: RepositoryNextStep,
  ) {}

  private selection(message: AgentMessage) {
    if (!message.applicable) {
      return undefined;
    }

    const actionId =
      message.actionId === "" ? this.store.readinessAction(message.id) : message.actionId;
    if (actionId === undefined) {
      return undefined;
    }

    return this.candidate(this.tracking.store.action(actionId));
  }

  private candidate(action: Action) {
    const blocker = action.blocker;
    if (
      ![ActionState.Open, ActionState.Acknowledged, ActionState.Working].includes(
        action.progress.state,
      ) ||
      blocker.kind !== "check_results"
    ) {
      return undefined;
    }

    const pr = this.tracking.store.pr(action.prId);
    if (
      blocker.state !== CheckWatchState.Completed ||
      !/^[a-f0-9]{40}([a-f0-9]{24})?$/u.test(blocker.headSha) ||
      blocker.headSha !== pr.observation?.headSha ||
      pr.observation.lifecycle !== "open" ||
      blocker.checks.length === 0 ||
      blocker.checks.some((c) => !["success", "neutral", "skipped"].includes(c.conclusion))
    ) {
      return undefined;
    }

    return { action, pr, head: blocker.headSha };
  }

  private policyKey(pr: TrackedPR): string {
    const entry = this.store.entries(pr.id).find((e) => !terminal(e.state));
    if (!entry) {
      const names = [
        ...new Set(
          pr.observation ? currentMergeChecks(pr.observation).map((check) => check.name) : [],
        ),
      ];
      const inferred = this.store.inferredChecks(pr, names);
      return fingerprint(JSON.stringify(names) === JSON.stringify(inferred) ? null : inferred);
    }

    const blocker = activeBlocker(entry);

    return fingerprint([
      entry.id,
      entry.method,
      this.store.expectedChecks(entry, pr),
      entry.noCi,
      entry.autoMerge,
      entry.state,
      entry.ready?.source,
      entry.ready?.head,
      entry.ready?.feedback,
      this.store.chain(entry.chainId).state,
      this.store.busy(pr.id),
      ...(blocker === undefined ? [] : [mergeBlocker(blocker)]),
    ]);
  }

  presentation = (message: AgentMessage): MessagePresentation => {
    const prId =
      message.workflowPRId ??
      message.participantPRId ??
      (message.actionId === "" ? undefined : this.tracking.store.action(message.actionId).prId);
    const taskInstructions =
      prId === undefined ? undefined : this.store.agentInstructions(prId, message.recipientAgentId);
    const readiness = this.readinessPresentation(message);
    const action =
      message.applicable && message.ownerActionAllowed === true && message.notice !== undefined
        ? actionNextStep(message.notice, message.checkRepairAllowed)
        : undefined;
    const instructions = [
      readiness.instructions,
      this.repositoryInstructions?.(message),
      taskInstructions,
    ]
      .filter((value) => value !== undefined && value !== "")
      .join("\n");

    return {
      ...readiness,
      ...this.workflowNextStep(message),
      ...(action === undefined || prId === undefined
        ? {}
        : { nextAction: this.nextStep(prId, message.recipientAgentId, action) }),
      ...(instructions === "" ? {} : { instructions }),
    };
  };

  private nextStep(prId: string, agentId: string, state: NextStep): string {
    return this.repositoryNextStep?.(prId, agentId, state) ?? nextStepDefaults[state];
  }

  private blockedNextStep(prId: string, agentId: string, state: NextStep): string {
    return blockerPrompt(state, (key) => this.repositoryNextStep?.(prId, agentId, key));
  }

  private workflowNextStep(
    message: AgentMessage,
  ): Pick<MessagePresentation, "summary" | "nextStep"> {
    const { notice, workflowPRId } = message;
    if (!message.applicable || workflowPRId === undefined || notice?.kind !== "merge") {
      return {};
    }

    const state = notice.mergeState;
    if (state === EntryState.WaitingOwner && notice.assessment === "pending") {
      const nextStep = this.repositoryNextStep?.(
        workflowPRId,
        message.recipientAgentId,
        "owner_review_required",
      );
      return nextStep === undefined ? {} : { summary: "Owner assessment required", nextStep };
    }

    if (
      state !== EntryState.WaitingOwner &&
      state !== EntryState.Blocked &&
      state !== EntryState.Uncertain
    ) {
      return {};
    }

    const pr = this.tracking.store.pr(workflowPRId);
    const isOwner = notice.role === "owner" && pr.ownerAgentId === message.recipientAgentId;
    if (state === EntryState.Uncertain) {
      return isOwner
        ? {
            summary: "Merge outcome unconfirmed",
            nextStep: this.nextStep(pr.id, message.recipientAgentId, "merge_uncertain"),
          }
        : { summary: "Merge outcome unconfirmed" };
    }

    const entry = this.store.noticeEntry(message.id);
    const [key, reason] = this.store.describeBlocker(
      pr,
      entry?.state === state ? entry.detail : "",
    );

    return {
      summary: `Merge blocked · ${reason}`,
      ...(isOwner && pr.observation?.lifecycle === "open"
        ? { nextStep: this.blockedNextStep(pr.id, message.recipientAgentId, key) }
        : {}),
    };
  }

  private readinessPresentation(message: AgentMessage): MessagePresentation {
    const selected = this.selection(message);
    if (!selected) {
      return this.waitingOwnerPresentation(message);
    }

    const { action, pr, head } = selected;
    if (!pr.observation || feedbackKey(pr.observation) === undefined) {
      const [state, reason] = mergeBlocker(
        (pr.observation && pendingReviewReason(pr.observation)) ??
          "Complete review evidence is required",
      );
      const pending = state === "pending_review";

      return {
        summary: `Checks complete · ${reason}`,
        status: pending ? "blocked" : "review_unavailable",
        head,
        ...(pr.ownerAgentId === message.recipientAgentId
          ? { nextStep: this.nextStep(pr.id, message.recipientAgentId, state) }
          : {}),
      };
    }

    const cached = this.store.noticeReadiness(pr.id);
    if (
      !cached ||
      cached.inspectionError !== undefined ||
      cached.target.actionId !== action.id ||
      cached.target.context !== receiptContext(this.store, pr) ||
      cached.policy !== this.policyKey(pr) ||
      cached.retryAt <= this.now()
    ) {
      return { defer: true };
    }

    if (cached.eligible) {
      return this.readyPresentation(pr, message, cached.target, cached.checkedAt);
    }

    const feedbackAssessment = cached.reason === "Review feedback requires owner assessment";
    const [state, reason] = this.store.describeBlocker(pr, cached.reason, cached.checkBlocker);
    const nextStep =
      pr.ownerAgentId === message.recipientAgentId
        ? this.blockedNextStep(pr.id, message.recipientAgentId, state)
        : undefined;
    const checksPassed =
      action.blocker.kind === "check_results" &&
      action.blocker.checks.every((check) => check.conclusion === "success");
    const namedCheck = state === "required_check_failed" || state === "required_check_missing";
    const completion = checksPassed ? "Checks passed" : "Checks complete";
    const summary = namedCheck ? reason : `${completion} · ${reason}`;

    return {
      head,
      status: feedbackAssessment ? "feedback_assessment" : "blocked",
      ...(nextStep === undefined ? {} : { nextStep }),
      summary,
      ...(feedbackAssessment
        ? {
            instructions:
              message.recipientAgentId === pr.ownerAgentId
                ? `Review and address current feedback or record its accepted disposition, then attest with \`publisher pr ready ${pr.url} --head ${pr.observation.headSha}\`. For a shell without a registered session identity, add \`--agent-id ${pr.ownerAgentId}\`.`
                : "The PR owner must assess current feedback and attest readiness for this head.",
          }
        : {}),
    };
  }

  private waitingOwnerPresentation(message: AgentMessage): MessagePresentation {
    const notice = message.notice;
    if (
      !message.applicable ||
      notice?.mergeState !== EntryState.WaitingOwner ||
      notice.subject?.kind !== NoticeSubjectKind.MergeEntry ||
      notice.head === undefined
    ) {
      return {};
    }

    const entry = this.store.entryById(notice.subject.id);
    if (
      entry?.autoMerge !== true ||
      entry.prId !== message.workflowPRId ||
      !isOwnerAssessmentWait(entry) ||
      this.store.chain(entry.chainId).state !== ChainState.Active
    ) {
      return {};
    }

    const pr = this.tracking.store.pr(entry.prId);
    if (
      !pr.enabled ||
      pr.ownerAgentId !== message.recipientAgentId ||
      pr.observation?.lifecycle !== "open" ||
      pr.observation.headSha !== notice.head
    ) {
      return {};
    }

    return { instructions: recordReadinessInstructions(pr.url, notice.head) };
  }

  private readyPresentation(
    pr: TrackedPR,
    message: AgentMessage,
    target: ReceiptTarget,
    checkedAt: number,
  ): MessagePresentation {
    const isOwner = message.recipientAgentId === pr.ownerAgentId;
    const entry = this.store.entries(pr.id).find((item) => !terminal(item.state));
    const autoMerge = entry?.autoMerge === true;
    const blocked = activeBlocker(entry);
    if (blocked !== undefined) {
      const [state, reason] = this.store.describeBlocker(pr, blocked);

      return {
        summary: `Merge blocked · ${reason}`,
        status: "blocked",
        head: target.head,
        ...(isOwner
          ? { nextStep: this.blockedNextStep(pr.id, message.recipientAgentId, state) }
          : {}),
      };
    }

    const waitingForOwner = autoMerge && this.store.ownerAssessment(pr) === undefined;
    let nextStep = isOwner ? nextStepDefaults.ready : "Waiting for the PR owner to request merge";
    if (waitingForOwner) {
      nextStep = isOwner
        ? nextStepDefaults.owner_review_required
        : "Auto-merge is waiting for the PR owner's review";
    } else if (autoMerge) {
      nextStep = "Publisher will recheck eligibility before merging";
    }

    const state = waitingForOwner ? "owner_review_required" : autoMerge ? undefined : "ready";
    const configured =
      state === undefined
        ? undefined
        : this.repositoryNextStep?.(pr.id, message.recipientAgentId, state);

    return {
      summary: "Ready",
      status: "ready",
      head: target.head,
      checkedAt,
      nextStep: configured ?? nextStep,
      ...(isOwner ? { mergeTarget: target } : {}),
      ...(waitingForOwner && isOwner
        ? { instructions: recordReadinessInstructions(pr.url, target.head) }
        : {}),
    };
  }

  async refresh(): Promise<void> {
    const candidates = this.store.readinessCandidates();
    for (const id of candidates) {
      const metadata = this.tracking.store.prContext(id);
      let pr: TrackedPR = metadata;
      if (!pr.enabled) {
        continue;
      }

      const prior = this.store.noticeReadiness(pr.id);
      const entries = this.store.entries(pr.id);
      const head = entries.some((entry) => entry.state === EntryState.Merged)
        ? this.tracking.store.observationHead(pr.id)
        : undefined;
      const merged = entries.some(
        (entry) => entry.state === EntryState.Merged && entry.ready?.head === head,
      );
      if (merged) {
        if (prior) {
          this.store.notice(pr, "entry", `ready:${prior.target.actionId}`, "merged", "", false);
        }

        continue;
      }

      const authorized = entries.find((entry) => !terminal(entry.state));
      if (
        this.store.busy(pr.id) ||
        (authorized?.ready &&
          authorized.state === EntryState.WaitingChecks &&
          this.store.chain(authorized.chainId).state === ChainState.Active &&
          (authorized.autoMerge || authorized.receiptId !== undefined))
      ) {
        continue;
      }

      const readinessRecipients = this.tracking.store.subscriptions
        .list(pr)
        .filter((participant) => {
          const agent = this.tracking.store.agent(participant.agentId);

          return (
            usesNativePullInbox(agent.harness) ||
            this.tracking.config.endpoints[agent.endpoint]?.delivery === "queue"
          );
        })
        .map((participant) => participant.agentId)
        .sort();
      if (readinessRecipients.length === 0) {
        continue;
      }

      const selected = this.tracking.store
        .actions(pr.id)
        .toReversed()
        .map((action) => this.candidate(action))
        .find((candidate) => candidate !== undefined);
      if (
        !selected ||
        !selected.pr.observation ||
        feedbackKey(selected.pr.observation) === undefined
      ) {
        const prior = this.store.noticeReadiness(pr.id);
        if (prior) {
          this.store.notice(pr, "entry", `ready:${prior.target.actionId}`, "retired", "", false);
        }

        continue;
      }

      if (
        !selected.pr.enabled ||
        selected.pr.ownerAgentId !== pr.ownerAgentId ||
        selected.pr.trackingEpoch !== pr.trackingEpoch
      ) {
        continue;
      }

      pr = selected.pr;
      const old = this.store.noticeReadiness(pr.id);
      const context = receiptContext(this.store, pr);
      const policyKey = this.policyKey(pr);
      if (
        old?.target.actionId === selected.action.id &&
        old.target.context === context &&
        old.policy === policyKey &&
        (old.inspectionError !== undefined ||
          JSON.stringify(old.recipients) === JSON.stringify(readinessRecipients)) &&
        old.retryAt > this.now()
      ) {
        continue;
      }

      const target: ReceiptTarget = {
        prId: pr.id,
        actionId: selected.action.id,
        ownerId: pr.ownerAgentId,
        epoch: pr.trackingEpoch,
        head: selected.pr.observation.headSha,
        context,
        policy: policyKey,
        method: "squash",
      };
      target.method = authorized?.method ?? "squash";
      const dependencyBlocked = this.store
        .dependencies()
        .some(
          (d) =>
            d.dependentId === pr.id &&
            (this.store.tracking.pr(d.prerequisiteId).observation?.lifecycle !== "merged" ||
              d.preparation !== undefined),
        );
      const entryBlocker = activeBlocker(authorized);
      let checkBlocker: CheckBlocker | undefined;
      let reason = entryBlocker ?? "dependency requirements remain",
        eligible = false;
      try {
        if (!dependencyBlocked && entryBlocker === undefined) {
          const expectedChecks = authorized
            ? this.store.expectedChecks(authorized, pr)
            : this.store.inferredChecks(
                pr,
                currentMergeChecks(selected.pr.observation).map((check) => check.name),
              );
          const snapshot = await this.inspect(pr.id, selected.pr.observation, expectedChecks);
          const fresh = this.tracking.store.pr(pr.id);
          const existing = this.store.entries(pr.id).find((e) => !terminal(e.state));
          target.method = existing?.method ?? snapshot.methods[0] ?? "squash";
          const assessment = this.store.ownerAssessment(fresh);
          const policy = {
            method: target.method,
            checks: existing
              ? this.store.expectedChecks(existing, fresh)
              : this.store.inferredChecks(
                  fresh,
                  currentMergeChecks(snapshot.observation).map((check) => check.name),
                ),
            noCi: existing?.noCi ?? false,
            ...(!assessment ? {} : { ready: assessment }),
          };
          reason =
            receiptContext(this.store, fresh) !== context || this.policyKey(fresh) !== policyKey
              ? "PR changed; waiting for current evidence"
              : existing &&
                  (this.store.chain(existing.chainId).state !== ChainState.Active ||
                    this.store.busy(pr.id))
                ? "merge policy is paused or already busy"
                : (checkGate(policy, snapshot) ?? "");
          if (reason === "GitHub review gate: REVIEW_REQUIRED") {
            reason = "awaiting review";
          } else if (reason === "GitHub review gate: CHANGES_REQUESTED") {
            reason = "review changes requested";
          } else if (reason === "PR is a draft") {
            reason = "draft";
          }

          if (snapshot.observation.headSha === target.head) {
            checkBlocker = observedCheckBlocker(reason, snapshot.observation);
          }

          eligible = reason === "";
        }
      } catch (error) {
        // A failed read is not evidence that eligibility changed. Keep the last
        // decision for deduplication, but suppress its offer until revalidated.
        const sameDecision =
          old?.target.actionId === target.actionId &&
          old.target.context === context &&
          old.policy === policyKey;
        this.store.saveNoticeReadiness({
          ...(sameDecision
            ? old
            : {
                target,
                policy: policyKey,
                generation: (old?.generation ?? 0) + 1,
                recipients: readinessRecipients,
                eligible: false,
                reason: "readiness unavailable",
              }),
          checkedAt: this.now(),
          retryAt: this.now() + 300000,
          inspectionError:
            error instanceof Error ? error.message.slice(0, 1000) : "eligibility read failed",
        });
        return;
      }
      const semantic = fingerprint([
        target,
        policyKey,
        eligible,
        publicReason(reason),
        checkBlocker,
      ]);
      const changed =
        old === undefined ||
        semantic !==
          fingerprint([
            old.target,
            old.policy,
            old.eligible,
            publicReason(old.reason),
            old.checkBlocker,
          ]);
      const generation = !old ? 1 : old.generation + (changed ? 1 : 0);
      this.store.transaction(() => {
        if (old && old.target.actionId !== target.actionId) {
          this.store.notice(pr, "entry", `ready:${old.target.actionId}`, "retired", "", false);
        }

        const number = new URL(pr.url).pathname.split("/").at(-1) ?? "";
        if (changed || JSON.stringify(old.recipients) !== JSON.stringify(readinessRecipients)) {
          this.store.notice(
            pr,
            "entry",
            `ready:${target.actionId}`,
            `${String(generation)}:${semantic}`,
            `[PR #${number}](${pr.url}) · ${eligible ? "Ready" : `Checks complete · ${publicReason(reason)}`}`,
            true,
            readinessRecipients,
            eligible ? undefined : reason,
            checkBlocker,
          );
        }

        for (const action of this.tracking.store
          .actions()
          .filter((action) => action.prId === pr.id)) {
          if (this.candidate(action)) {
            this.tracking.store.replaceCompletionNotifications(action.id, readinessRecipients);
          }
        }
        this.store.saveNoticeReadiness({
          target,
          policy: policyKey,
          checkedAt: this.now(),
          generation,
          recipients: readinessRecipients,
          retryAt: this.now() + 300000,
          eligible,
          reason,
          ...(checkBlocker === undefined ? {} : { checkBlocker }),
        });
      });
      return; // One optional eligibility inspection per scheduler tick.
    }
  }

  inboxReadyHead(message: AgentMessage): string | undefined {
    if (
      message.workflowPRId === undefined ||
      this.store.readinessAction(message.id) === undefined ||
      !usesNativePullInbox(this.tracking.store.agent(message.recipientAgentId).harness)
    ) {
      return undefined;
    }

    return this.presentation(message).mergeTarget?.head;
  }

  requestFromInbox(id: string, agentId: string, url: string, head: string) {
    const agent = this.tracking.store.agent(agentId);
    const pr = this.tracking.store.pr(url);
    const message = this.tracking.store.inbox.get(id);
    if (
      !usesNativePullInbox(agent.harness) ||
      pr.ownerAgentId !== agentId ||
      message?.recipientAgentId !== agentId ||
      message.workflowPRId !== pr.id ||
      this.store.readinessAction(message.id) === undefined ||
      !/^[a-f0-9]{40}([a-f0-9]{24})?$/u.test(head)
    ) {
      throw new Error("Invalid inbox merge receipt or ownership");
    }

    const dispatchId = `${agent.harness}-inbox:${message.id}:${head}`;
    const previous = this.store.receiptRequest(dispatchId);
    if (previous) {
      if (!previous.current) {
        return {
          state: "blocked",
          pr: url,
          reason: "A newer owner decision superseded this merge request",
        };
      }

      return this.result(previous.entry);
    }

    const target = this.presentation(message).mergeTarget;
    if (target?.prId !== pr.id || target.head !== head) {
      return {
        state: "blocked",
        pr: url,
        reason: "This inbox notice does not authorize the expected head",
      };
    }

    this.tracking.store.acknowledgeMessageInside(message.id, agentId);
    return this.request(target, dispatchId, agentId);
  }

  request(target: ReceiptTarget, dispatchId: string, agentId: string) {
    const previous = this.store.receiptRequest(dispatchId);
    if (previous) {
      return previous.current
        ? this.result(previous.entry)
        : {
            state: "blocked",
            pr: this.tracking.store.pr(previous.entry.prId).url,
            reason: "A newer owner decision superseded this merge request",
          };
    }

    const pr = this.tracking.store.pr(target.prId);
    if (pr.ownerAgentId !== agentId || target.ownerId !== agentId) {
      throw new Error("PR belongs to another owner");
    }

    if (
      !pr.enabled ||
      pr.trackingEpoch !== target.epoch ||
      pr.observation?.headSha !== target.head ||
      receiptContext(this.store, pr) !== target.context ||
      this.policyKey(pr) !== target.policy
    ) {
      return {
        state: "blocked",
        pr: pr.url,
        reason: "PR changed since this notice; inspect the current revision",
      };
    }

    const assessment = this.store.ownerAssessment(pr);
    const review = reviewGate(pr.observation, assessment);
    if (review !== undefined) {
      return { state: "blocked", pr: pr.url, reason: review };
    }

    if (this.store.noticeReadiness(pr.id)?.inspectionError !== undefined) {
      return {
        state: "blocked",
        pr: pr.url,
        reason: "Readiness unavailable; waiting for a successful inspection",
      };
    }

    let entry = this.store.entries(pr.id).find((e) => !terminal(e.state));
    if (
      entry &&
      (this.store.busy(pr.id) || this.store.chain(entry.chainId).state !== ChainState.Active)
    ) {
      return {
        state: "blocked",
        pr: pr.url,
        reason: "Existing merge operation or paused merge policy requires attention",
      };
    }

    if (!entry) {
      const o = pr.observation;
      this.store.queue(
        {
          requestId: `receipt:${dispatchId}`,
          actorId: agentId,
          entries: [
            {
              prUrl: pr.url,
              method: target.method,
              checks: [...new Set(currentMergeChecks(o).map((check) => check.name))],
            },
          ],
        },
        true,
        "inferred",
      );
      entry = { ...this.store.entry(pr.id), autoMerge: false };
      this.store.saveEntry(entry);
    }

    entry = this.store.ready(pr.id, agentId, target.head, {
      id: dispatchId,
      context: target.context,
    });
    this.store.saveReceiptRequest(dispatchId, entry);
    return this.result(entry);
  }

  private result(entry: MergeEntry) {
    return {
      state: entry.state === EntryState.WaitingChecks ? "queued" : entry.state,
      pr: this.tracking.store.pr(entry.prId).url,
      entry: shortId(entry.id),
      chain: shortId(entry.chainId),
      detail: entry.detail,
    };
  }
}
