import type { AssessmentStore } from "../assessments/store.js";
import type { NotificationRepository } from "../notifications/repository.js";
import { actionNotice, type SafeNotice } from "../security/notifications.js";
import { SQLiteObservationRepository, type ObservationRepository } from "./observations.js";
import { PRLifecycle, terminalPR, prLifecycle } from "./states.js";
import { compact } from "./messages.js";
import { Subscriptions } from "./subscriptions.js";
import { RetirementStore, lifecycle, TrackingState } from "./retirement.js";
import { actionableFeedback } from "./review-signals.js";
import { resolveId } from "./identifiers.js";
import { CheckWatches, CheckWatchState, successfulCheck } from "./checks.js";
import { AgentInbox } from "./inbox.js";
import { actionContext } from "./evidence.js";
import type { ActionEventContext } from "./types.js";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  ActionState,
  DeliveryState,
  unfinished,
  type Action,
  type AgentRef,
  type AgentTarget,
  supportedTrackingTarget,
  type Delivery,
  type DeliveryAttempt,
  type ObservationInput,
  type PRObservation,
  type TrackedPR,
  type TrackingSnapshot,
} from "./types.js";
import type { TrackingConfig } from "./config.js";
import { selectProfile } from "./config.js";
import {
  createRepositoryRenameTable,
  migrateRepositoryRename,
  previousRepositoryName,
  trackedPRURL,
  type RepositoryRename,
} from "./repository-renames.js";
import { parseGitHubPR } from "../github/pr-identity.js";
import { alreadyReported, checkWatchFindings, closeProgress, findings } from "./policy.js";

import {
  actionProgress,
  blocker,
  deliveryOutcome,
  deliveryProgress,
  profile,
  stored,
  storedInteger,
  storedText,
} from "./persisted.js";

type Row = Record<string, unknown>;

export class TrackingStore {
  private readonly observations: ObservationRepository;
  private agentById: StatementSync | undefined;
  private prByIdentity: StatementSync | undefined;
  readonly subscriptions: Subscriptions;
  readonly retirement: RetirementStore;
  readonly inbox: AgentInbox;
  readonly checks: CheckWatches;

  constructor(
    private db: DatabaseSync,
    private now: () => number,
    private event: (
      kind: string,
      detail: string,
      prId: string,
      actionId?: string,
      context?: ActionEventContext,
    ) => void,
    notificationRepository: NotificationRepository,
    private assessments: AssessmentStore,
    private observedMerge: (pr: TrackedPR) => void,
  ) {
    createRepositoryRenameTable(db);
    db.exec(
      "CREATE INDEX IF NOT EXISTS deliveries_by_recipient ON deliveries(recipient_agent_id,id,action_id,state)",
    );
    this.observations = new SQLiteObservationRepository(db);
    this.subscriptions = new Subscriptions(db, now, (id) => this.agent(id), notificationRepository);
    this.inbox = new AgentInbox(notificationRepository);
    this.checks = new CheckWatches(db, now);
    this.retirement = new RetirementStore(db, now, this.checks, event);
    this.transaction(() => {
      const observations = new Map(this.prs().map((pr) => [pr.id, pr.observation]));
      for (const action of this.actions()) {
        if (!unfinished(action)) {
          continue;
        }

        const observation = observations.get(action.prId);
        if (observation && prLifecycle(observation.lifecycle) === PRLifecycle.Merged) {
          const progress = this.closeProgress(action, observation);
          if (progress) {
            this.saveAction(
              { ...action, progress, updatedAt: this.now() },
              `action_${progress.state}`,
            );
            this.cancelDeliveries(action.id, "PR merged");
          }

          continue;
        }

        if (
          unfinished(action) &&
          ((action.blocker.kind === "check_results" &&
            action.blocker.state === CheckWatchState.Superseded) ||
            (action.blocker.kind === "review_feedback" &&
              !actionableFeedback(action.blocker.feedback)))
        ) {
          this.saveAction(
            {
              ...action,
              progress: {
                state: ActionState.Superseded,
                at: this.now(),
                reason: "Informational update retained in observation history",
              },
              updatedAt: this.now(),
            },
            "action_superseded",
          );
          this.cancelDeliveries(action.id, "Informational update");
        }
      }
    });
  }

  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  agents(): AgentRef[] {
    return this.db
      .prepare("SELECT * FROM agent_refs ORDER BY rowid")
      .all()
      .map((r: Row) => this.agentRow(r));
  }

  private agentRow(r: Row): AgentRef {
    return {
      id: storedText(r["id"]),
      harness: storedText(r["harness"]),
      endpoint: storedText(r["endpoint"]),
      sessionId: storedText(r["session_id"]),
      ...(r["label"] === null ? {} : { label: storedText(r["label"]) }),
      ...(r["harness_version"] === null
        ? {}
        : {
            lastObservedRuntime: {
              version: storedText(r["harness_version"]),
              observedAt: storedInteger(r["version_observed_at_ms"]),
            },
          }),
    };
  }

  agent(id: string): AgentRef {
    const row = (this.agentById ??= this.db.prepare("SELECT * FROM agent_refs WHERE id=?")).get(id);
    if (!row) {
      throw new Error("Agent not found");
    }

    return this.agentRow(row);
  }

  sessionAgent(harness: string, sessionId: string, endpoint?: string): string {
    if (harness === "" || sessionId === "") {
      throw new Error("Invalid agent session context");
    }

    const rows = this.db
      .prepare(
        "SELECT id FROM agent_refs WHERE harness=? AND session_id=? AND (? IS NULL OR endpoint=?) LIMIT 2",
      )
      .all(harness, sessionId, endpoint ?? null, endpoint ?? null);
    if (rows.length !== 1) {
      throw new Error(
        rows.length === 0
          ? "Invalid agent session: not registered"
          : "Invalid agent session: ambiguous; specify --endpoint or --agent-id",
      );
    }

    return String(rows[0]?.["id"]);
  }

  registerAgent(t: AgentTarget): AgentRef {
    return this.transaction(() => this.register(t));
  }

  private register(t: AgentTarget): AgentRef {
    if (
      !supportedTrackingTarget(t) ||
      t.endpoint === "" ||
      t.sessionId === "" ||
      t.sessionId.length > 200 ||
      t.endpoint.length > 200 ||
      (t.label?.length ?? 0) > 200
    ) {
      throw new Error("Invalid or unsupported agent target");
    }

    this.db
      .prepare(
        "INSERT INTO agent_refs(id,harness,endpoint,session_id,label) VALUES(?,?,?,?,?) ON CONFLICT(harness,endpoint,session_id) DO NOTHING",
      )
      .run(randomUUID(), t.harness, t.endpoint, t.sessionId, t.label ?? null);
    const agent = this.agents().find(
      (a) => a.harness === t.harness && a.endpoint === t.endpoint && a.sessionId === t.sessionId,
    );
    if (!agent) {
      throw new Error("Agent registration was not persisted");
    }

    return agent;
  }

  runtime(id: string, version: string): void {
    this.db
      .prepare("UPDATE agent_refs SET harness_version=?,version_observed_at_ms=? WHERE id=?")
      .run(version, this.now(), id);
  }

  reconcileCachedRetirement(): void {
    this.transaction(() => {
      for (const pr of this.prs()) {
        if (
          pr.enabled &&
          pr.observation &&
          prLifecycle(pr.observation.lifecycle) === PRLifecycle.Merged
        ) {
          this.observedMerge(pr);
          this.retirement.cachedMergedInside(pr.id, pr.observation);
        }
      }
    });
  }

  prs(): TrackedPR[] {
    return this.db
      .prepare("SELECT * FROM tracked_prs ORDER BY rowid")
      .all()
      .map((r: Row) => this.trackedPR(r));
  }

  observationHead(prId: string): string | undefined {
    return this.observations.head(prId);
  }

  observationTitle(prId: string): string | undefined {
    return this.observations.title(prId);
  }

  referenceObservation(prId: string) {
    return this.observations.reference(prId);
  }

  prContexts(): Omit<TrackedPR, "observation">[] {
    return this.db
      .prepare("SELECT * FROM tracked_prs ORDER BY rowid")
      .all()
      .map((row) => this.decodePRContext(row));
  }

  private trackedPR(r: Row): TrackedPR {
    const observation = this.observations.latest(String(r["id"]));

    return {
      ...this.decodePRContext(r),
      ...(!observation ? {} : { observation }),
    };
  }

  private decodePRContext(r: Row): Omit<TrackedPR, "observation"> {
    return {
      id: storedText(r["id"]),
      url: storedText(r["url"]),
      originAgentId: storedText(r["origin_agent_id"]),
      ownerAgentId: storedText(r["owner_agent_id"]),
      enabled: storedInteger(r["enabled"]) !== 0,
      ...lifecycle(r),
      createdAt: storedInteger(r["created_at_ms"]),
      updatedAt: storedInteger(r["updated_at_ms"]),
      ...(r["last_refresh_error"] === null
        ? {}
        : {
            lastRefreshError: {
              at: storedInteger(r["last_refresh_error_at_ms"]),
              message: storedText(r["last_refresh_error"]),
            },
          }),
    };
  }

  private prRow(id: string) {
    if (id.startsWith("https://github.com/")) {
      id = this.currentURL(id);
    }

    const row = (this.prByIdentity ??= this.db.prepare(
      "SELECT * FROM tracked_prs WHERE rowid=(SELECT min(rowid) FROM (SELECT rowid FROM tracked_prs WHERE id=? UNION ALL SELECT rowid FROM tracked_prs WHERE url=?))",
    )).get(id, id);
    if (!row) {
      throw new Error("Tracked PR not found");
    }

    return row;
  }

  prContext(id: string): Omit<TrackedPR, "observation"> {
    return this.decodePRContext(this.prRow(id));
  }

  pr(id: string): TrackedPR {
    return this.trackedPR(this.prRow(id));
  }

  currentURL(url: string): string {
    return trackedPRURL(this.db, url);
  }

  renamedPRURL(url: string): string | undefined {
    const { owner, repository } = parseGitHubPR(url);

    return this.db
      .prepare("SELECT 1 FROM tracked_repository_aliases WHERE current_name=? LIMIT 1")
      .get(`${owner}/${repository}`)
      ? url
      : undefined;
  }

  prContextByURL(url: string): Omit<TrackedPR, "observation"> | undefined {
    const row = this.db.prepare("SELECT * FROM tracked_prs WHERE url=?").get(this.currentURL(url));
    return row ? this.decodePRContext(row) : undefined;
  }

  migrateRepository(rename: RepositoryRename): number {
    return this.transaction(() => {
      const migrated = migrateRepositoryRename(this.db, rename);
      if (migrated > 0) {
        this.event(
          "repository_renamed",
          `${rename.from} became ${rename.to} (${String(rename.repositoryId)})`,
          "",
        );
      }

      return migrated;
    });
  }

  track(url: string, target: AgentTarget): TrackedPR {
    return this.transaction(() => {
      const { owner, repository, pull } = parseGitHubPR(url);
      const name = `${owner.toLowerCase()}/${repository.toLowerCase()}`;
      const renamed = previousRepositoryName(this.db, name);
      if (renamed !== undefined) {
        throw new Error(`Enroll with the current URL: https://github.com/${renamed}/pull/${pull}`);
      }

      const existing = this.prContextByURL(url);
      const agent = this.register(target);
      if (existing) {
        if (existing.ownerAgentId !== agent.id) {
          throw new Error("PR already has another owner; use assign");
        }

        if (!existing.enabled || existing.state === TrackingState.Archived) {
          this.retirement.resumeInside(existing.id);
          this.event("pr_retracked", "Tracking resumed", existing.id);
          for (const a of this.actions().filter(
            (a) => a.prId === existing.id && a.progress.state === ActionState.Open,
          )) {
            this.enqueue(a);
          }
        }

        return this.pr(existing.id);
      }

      const id = randomUUID(),
        at = this.now();
      this.db
        .prepare(
          "INSERT INTO tracked_prs(id,url,origin_agent_id,owner_agent_id,enabled,created_at_ms,updated_at_ms) VALUES(?,?,?,?,1,?,?)",
        )
        .run(id, this.currentURL(url), agent.id, agent.id, at, at);
      this.event("pr_tracked", "PR enrolled", id);
      return this.pr(id);
    });
  }

  actions(prId?: string): Action[] {
    const rows =
      prId === undefined
        ? this.db.prepare("SELECT * FROM actions ORDER BY rowid").all()
        : this.db.prepare("SELECT * FROM actions WHERE pr_id=? ORDER BY rowid").all(prId);
    return rows.map((row) => this.trackedAction(row));
  }

  unfinishedActions(): Action[] {
    return this.db
      .prepare(
        "SELECT * FROM actions WHERE state IN ('open','acknowledged','working') ORDER BY rowid",
      )
      .all()
      .map((row) => this.trackedAction(row));
  }

  private trackedAction(r: Row): Action {
    return {
      id: storedText(r["id"]),
      prId: storedText(r["pr_id"]),
      openedObservationId: storedInteger(r["opened_observation_id"]),
      ownerAgentId: storedText(r["owner_agent_id"]),
      sourceKey: storedText(r["source_key"]),
      blocker: stored(blocker, r["blocker_json"]),
      summary: storedText(r["summary"]),
      evidenceUrl: storedText(r["evidence_url"]),
      profile: stored(profile, r["profile_json"]),
      progress: stored(actionProgress, r["progress_json"]),
      createdAt: storedInteger(r["created_at_ms"]),
      updatedAt: storedInteger(r["updated_at_ms"]),
    };
  }

  action(id: string): Action {
    const query = this.db.prepare("SELECT * FROM actions WHERE id=?");
    let row = query.get(id);
    if (!row) {
      const resolved = resolveId(
        id,
        this.db
          .prepare("SELECT id FROM actions")
          .all()
          .map((value) => String(value["id"])),
      );
      if (resolved !== undefined) {
        row = query.get(resolved);
      }
    }

    if (!row) {
      throw new Error("Action not found");
    }

    return this.trackedAction(row);
  }

  private saveAction(a: Action, kind: string): void {
    this.db
      .prepare(
        `INSERT INTO actions(id,pr_id,opened_observation_id,owner_agent_id,kind,source_key,blocker_json,summary,evidence_url,profile_json,state,progress_json,resolved_observation_id,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET owner_agent_id=excluded.owner_agent_id,profile_json=excluded.profile_json,state=excluded.state,progress_json=excluded.progress_json,resolved_observation_id=excluded.resolved_observation_id,updated_at_ms=excluded.updated_at_ms`,
      )
      .run(
        a.id,
        a.prId,
        a.openedObservationId,
        a.ownerAgentId,
        a.blocker.kind,
        a.sourceKey,
        JSON.stringify(a.blocker),
        a.summary,
        a.evidenceUrl,
        JSON.stringify(a.profile),
        a.progress.state,
        JSON.stringify(a.progress),
        a.progress.state === ActionState.Resolved ? a.progress.observationId : null,
        a.createdAt,
        a.updatedAt,
      );
    const actor =
      kind === "action_progress" && "agentId" in a.progress
        ? this.agent(a.progress.agentId)
        : undefined;
    const context = actionContext({
      state: a.progress.state,
      prUrl: this.pr(a.prId).url,
      ...(!actor
        ? {}
        : {
            actorAgentId: actor.id,
            actorHarness: actor.harness,
            actorSessionId: actor.sessionId,
            ...(actor.label === undefined ? {} : { actorLabel: actor.label }),
          }),
    });
    this.event(kind, a.summary, a.prId, a.id, context);
  }

  deliveries(): Delivery[] {
    return this.db
      .prepare("SELECT * FROM deliveries ORDER BY rowid")
      .all()
      .map((r: Row) => this.deliveryRow(r));
  }

  deliveryCandidates(): (Delivery & { messageRecorded: boolean })[] {
    return this.db
      .prepare(
        "SELECT d.*,m.delivery_id IS NOT NULL AS message_recorded FROM deliveries d LEFT JOIN delivery_messages m ON m.delivery_id=d.id WHERE d.state IN ('pending','uncertain','delivered') AND m.acknowledged_at_ms IS NULL ORDER BY d.rowid",
      )
      .all()
      .map((r: Row) => ({
        ...this.deliveryRow(r),
        messageRecorded: r["message_recorded"] === 1,
      }));
  }

  private deliveryRow(r: Row): Delivery {
    return {
      id: storedText(r["id"]),
      actionId: storedText(r["action_id"]),
      recipientAgentId: storedText(r["recipient_agent_id"]),
      retryCount: storedInteger(r["retry_count"]),
      progress: stored(deliveryProgress, r["progress_json"]),
      createdAt: storedInteger(r["created_at_ms"]),
      updatedAt: storedInteger(r["updated_at_ms"]),
    };
  }

  attempts(): DeliveryAttempt[] {
    return this.db
      .prepare("SELECT * FROM delivery_attempts ORDER BY rowid")
      .all()
      .map((r: Row) => ({
        deliveryId: storedText(r["delivery_id"]),
        number: storedInteger(r["number"]),
        startedAt: storedInteger(r["started_at_ms"]),
        ...(r["harness_version"] === null
          ? {}
          : { harnessVersion: storedText(r["harness_version"]) }),
        outcome: stored(deliveryOutcome, r["outcome_json"]),
      }));
  }

  saveDelivery(d: Delivery, kind: string): void {
    this.db
      .prepare(
        "INSERT INTO deliveries(id,action_id,recipient_agent_id,state,progress_json,next_attempt_at_ms,created_at_ms,updated_at_ms,retry_count) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,progress_json=excluded.progress_json,next_attempt_at_ms=excluded.next_attempt_at_ms,updated_at_ms=excluded.updated_at_ms,retry_count=excluded.retry_count",
      )
      .run(
        d.id,
        d.actionId,
        d.recipientAgentId,
        d.progress.state,
        JSON.stringify(d.progress),
        d.progress.state === DeliveryState.Pending ? d.progress.nextAttemptAt : null,
        d.createdAt,
        d.updatedAt,
        d.retryCount ?? 0,
      );
    const a = this.action(d.actionId);
    this.event(kind, d.id, a.prId, a.id);
  }

  saveAttempt(a: DeliveryAttempt): void {
    this.db
      .prepare(
        "INSERT INTO delivery_attempts(delivery_id,number,started_at_ms,harness_version,outcome,outcome_json) VALUES(?,?,?,?,?,?) ON CONFLICT(delivery_id,number) DO UPDATE SET harness_version=excluded.harness_version,outcome=excluded.outcome,outcome_json=excluded.outcome_json",
      )
      .run(
        a.deliveryId,
        a.number,
        a.startedAt,
        a.harnessVersion ?? null,
        a.outcome.state,
        JSON.stringify(a.outcome),
      );
  }

  replaceUnsentDelivery(delivery: Delivery, reason: string): void {
    this.transaction(() => {
      const at = this.now();
      this.saveDelivery(
        { ...delivery, progress: { state: DeliveryState.Cancelled, at, reason }, updatedAt: at },
        "delivery_cancelled",
      );
      this.enqueueFor(this.action(delivery.actionId), delivery.recipientAgentId);
    });
  }

  private enqueue(a: Action): void {
    for (const participant of this.subscriptions.list(this.pr(a.prId))) {
      this.enqueueFor(a, participant.agentId);
    }
  }

  private enqueueFor(a: Action, recipientAgentId: string): void {
    if (
      this.deliveries().some(
        (d) =>
          d.actionId === a.id &&
          d.recipientAgentId === recipientAgentId &&
          d.progress.state !== DeliveryState.Cancelled,
      )
    ) {
      return;
    }

    const at = this.now();
    this.saveDelivery(
      {
        id: this.inbox.newMessageId(),
        actionId: a.id,
        recipientAgentId,
        progress: { state: DeliveryState.Pending, nextAttemptAt: at },
        createdAt: at,
        updatedAt: at,
      },
      "delivery_pending",
    );
  }

  noticeForAction(action: Action, recipient: string): SafeNotice {
    const pr = this.pr(action.prId),
      item = this.assessments.latest(action.id);
    const current =
      item !== undefined &&
      item.state !== "superseded" &&
      item.input.epoch === pr.trackingEpoch &&
      item.input.headSha === pr.observation?.headSha &&
      item.input.sourceKey === action.sourceKey;
    const status = !current
      ? undefined
      : item.state === "completed"
        ? "completed"
        : item.state === "failed" || item.state === "interrupted"
          ? "unavailable"
          : "pending";

    return {
      ...actionNotice(action, pr.url, status),
      ...(current ? { assessmentId: item.id, head: item.input.headSha } : {}),
      role: recipient === action.ownerAgentId ? "owner" : "observer",
    };
  }

  prepareSafeRecovery(): void {
    this.transaction(() => {
      this.inbox.recoverWorkflows();
      const messages = new Map(
        this.inbox.legacyActionMessages().map((message) => [message.id, message]),
      );
      if (messages.size === 0) {
        return;
      }

      for (const delivery of this.deliveries()) {
        const message = messages.get(delivery.id);
        if (!message) {
          continue;
        }

        const action = this.action(delivery.actionId),
          pr = this.pr(action.prId);
        const id = this.inbox.newMessageId(),
          at = this.now();
        const uncertain =
          delivery.progress.state === DeliveryState.Uncertain ||
          delivery.progress.state === DeliveryState.Delivered ||
          this.attempts().some(
            (attempt) =>
              attempt.deliveryId === delivery.id &&
              (attempt.outcome.state === "accepted" ||
                attempt.outcome.state === "uncertain" ||
                attempt.outcome.state === "sending"),
          );
        if (!uncertain) {
          this.saveDelivery(
            {
              ...delivery,
              progress: {
                state: DeliveryState.Cancelled,
                at,
                reason: "Legacy notification retired by security policy",
              },
              updatedAt: at,
            },
            "legacy_notification_retired",
          );
        }

        this.saveDelivery(
          {
            id,
            actionId: action.id,
            recipientAgentId: delivery.recipientAgentId,
            progress: { state: DeliveryState.Pending, nextAttemptAt: at },
            createdAt: at,
            updatedAt: at,
          },
          "safe_recovery_pending",
        );
        const notice = {
          ...actionNotice(action, pr.url),
          role:
            delivery.recipientAgentId === action.ownerAgentId
              ? ("owner" as const)
              : ("observer" as const),
        };
        this.inbox.freezeNotice(id, notice);
        this.inbox.record(id, this.inbox.render(id, notice));
        this.inbox.markReplacement(delivery.id, id);
      }
    });
  }

  notifyAssessment(
    action: Action,
    status: SafeNotice["assessment"],
    assessment: { id: string; head: string },
  ): void {
    const deliveries = this.deliveries().filter((delivery) => delivery.actionId === action.id);
    const pr = this.pr(action.prId);
    for (const participant of this.subscriptions.list(pr)) {
      const role = participant.agentId === action.ownerAgentId ? "owner" : "observer";
      const previous = deliveries.filter(
        (delivery) => delivery.recipientAgentId === participant.agentId,
      );
      // A fresh head can invalidate the assessment while the comment revision stays the same.
      if (
        action.blocker.kind === "review_feedback" &&
        status !== "pending" &&
        previous.some((delivery) => {
          const message = this.inbox.get(delivery.id);
          const notice = message?.notice;

          return (
            message?.acknowledgedAt !== undefined &&
            notice?.assessment === "completed" &&
            notice.assessmentId !== undefined &&
            notice.assessmentId !== assessment.id &&
            notice.role === role
          );
        }) &&
        !previous.some((delivery) => this.inbox.notice(delivery.id)?.assessmentId === assessment.id)
      ) {
        continue;
      }

      const at = this.now(),
        id = this.inbox.newMessageId();
      this.saveDelivery(
        {
          id,
          actionId: action.id,
          recipientAgentId: participant.agentId,
          progress: { state: DeliveryState.Pending, nextAttemptAt: at },
          createdAt: at,
          updatedAt: at,
        },
        "assessment_notification_pending",
      );
      const notice: SafeNotice = {
        ...actionNotice(action, pr.url, status),
        assessmentId: assessment.id,
        ...(/^[a-f0-9]{40,64}$/u.test(assessment.head) ? { head: assessment.head } : {}),
        role,
      };
      this.inbox.freezeNotice(id, notice);
      this.inbox.record(id, this.inbox.render(id, notice));
      for (const old of previous) {
        if (this.inbox.isReplaced(old.id)) {
          continue;
        }

        this.inbox.supersede(old.id, id);
      }
    }
  }

  cancelAssessmentNotices(assessmentId: string): void {
    for (const delivery of this.deliveries()) {
      if (
        delivery.progress.state === DeliveryState.Cancelled ||
        this.inbox.notice(delivery.id)?.assessmentId !== assessmentId
      ) {
        continue;
      }

      this.saveDelivery(
        {
          ...delivery,
          progress: {
            state: DeliveryState.Cancelled,
            at: this.now(),
            reason: "Assessment superseded",
          },
          updatedAt: this.now(),
        },
        "assessment_notification_superseded",
      );
    }
  }

  participants(id: string) {
    return this.subscriptions.list(this.pr(id));
  }

  subscribe(id: string, target: AgentTarget) {
    return this.transaction(() => {
      const pr = this.pr(id),
        agent = this.register(target);
      if (this.subscriptions.addInside(pr, agent.id)) {
        for (const action of this.actions().filter((a) => a.prId === pr.id && unfinished(a))) {
          this.enqueueFor(action, agent.id);
        }
        this.subscriptions.publishInside(pr);
        this.event(
          "pr_subscribed",
          `${compact(agent.label ?? agent.harness, 120)} joined as observer`,
          pr.id,
        );
      }

      return this.participants(pr.id);
    });
  }

  unsubscribe(id: string, agentId: string) {
    return this.transaction(() => {
      const pr = this.pr(id),
        full = resolveId(
          agentId,
          this.agents().map((a) => a.id),
        );
      if (full === undefined) {
        throw new Error("Agent not found");
      }

      if (this.subscriptions.removeInside(pr, full)) {
        for (const delivery of this.deliveries().filter(
          (d) =>
            d.recipientAgentId === full &&
            this.action(d.actionId).prId === pr.id &&
            d.progress.state !== DeliveryState.Cancelled,
        )) {
          this.saveDelivery(
            {
              ...delivery,
              progress: {
                state: DeliveryState.Cancelled,
                at: this.now(),
                reason: "Agent unsubscribed",
              },
              updatedAt: this.now(),
            },
            "delivery_cancelled",
          );
        }
        this.subscriptions.publishInside(pr);
        this.event(
          "pr_unsubscribed",
          `${compact(this.agent(full).label ?? this.agent(full).harness, 120)} stopped listening`,
          pr.id,
        );
      }

      return this.participants(pr.id);
    });
  }

  replaceCompletionNotifications(actionId: string, recipients: readonly string[]): void {
    if (!this.db.isTransaction) {
      this.transaction(() => {
        this.replaceCompletionNotifications(actionId, recipients);
      });
      return;
    }

    const action = this.action(actionId);
    if (
      action.blocker.kind !== "check_results" ||
      action.blocker.state !== CheckWatchState.Completed ||
      !action.blocker.checks.every(successfulCheck)
    ) {
      throw new Error("Invalid completion replacement");
    }

    this.cancelDeliveries(actionId, "Replaced by an immutable readiness notice", true, recipients);
  }

  private cancelDeliveries(
    actionId: string,
    reason: string,
    includeDelivered = false,
    recipients?: readonly string[],
  ): void {
    for (const d of this.deliveries().filter(
      (d) =>
        d.actionId === actionId &&
        (recipients === undefined || recipients.includes(d.recipientAgentId)) &&
        [
          ...(includeDelivered ? [DeliveryState.Delivered] : []),
          DeliveryState.Pending,
          DeliveryState.Sending,
          DeliveryState.Uncertain,
          DeliveryState.Unavailable,
        ].includes(d.progress.state),
    )) {
      this.saveDelivery(
        {
          ...d,
          progress: { state: DeliveryState.Cancelled, at: this.now(), reason },
          updatedAt: this.now(),
        },
        "delivery_cancelled",
      );
    }
  }

  assign(id: string, target: AgentTarget): TrackedPR {
    return this.transaction(() => {
      const p = this.pr(id),
        agent = this.register(target);
      if (p.ownerAgentId === agent.id) {
        return p;
      }

      this.db
        .prepare("UPDATE tracked_prs SET owner_agent_id=?,updated_at_ms=? WHERE id=?")
        .run(agent.id, this.now(), p.id);
      for (const a of this.actions().filter((a) => a.prId === p.id && unfinished(a))) {
        this.cancelDeliveries(a.id, "Ownership reassigned", true);
        const next = {
          ...a,
          ownerAgentId: agent.id,
          progress: { state: ActionState.Open } as const,
          updatedAt: this.now(),
        };
        this.saveAction(next, "action_reassigned");
        if (p.enabled) {
          this.enqueue(next);
        }
      }
      this.subscriptions.publishInside(this.pr(p.id));
      this.event("pr_assigned", "Ownership reassigned", p.id);
      return this.pr(p.id);
    });
  }

  untrack(id: string): TrackedPR {
    return this.transaction(() => {
      const p = this.pr(id);
      this.retirement.disableInside(p.id);
      for (const a of this.actions().filter((a) => a.prId === p.id)) {
        this.cancelDeliveries(a.id, "PR untracked");
      }
      this.checks.cancel(p.id);
      this.event("pr_untracked", "Tracking disabled", p.id);
      return this.pr(p.id);
    });
  }

  observe(
    id: string,
    input: ObservationInput,
    config: TrackingConfig,
    expectedEpoch?: number,
  ): TrackedPR {
    return this.transaction(() => {
      const p = this.pr(id);
      if (!p.enabled || (expectedEpoch !== undefined && p.trackingEpoch !== expectedEpoch)) {
        return p;
      }

      const o = this.observations.append(p.id, input);
      this.db
        .prepare(
          "UPDATE tracked_prs SET last_refresh_error=NULL,last_refresh_error_at_ms=NULL,updated_at_ms=? WHERE id=?",
        )
        .run(this.now(), p.id);
      this.event("pr_observed", `Observed head ${o.headSha}`, p.id);
      for (const a of this.actions(p.id).filter(unfinished)) {
        const progress = this.closeProgress(a, o);
        if (progress) {
          this.saveAction({ ...a, progress, updatedAt: this.now() }, `action_${progress.state}`);
          this.cancelDeliveries(a.id, "Action no longer outstanding");
        }
      }
      const observedFindings = findings(o, p.url);
      const watches = this.checks.observe(
        o,
        p.state === TrackingState.Archived ||
          (p.state === TrackingState.Draining && !terminalPR(o.lifecycle)),
      );
      const existing = this.actions(p.id);
      const reported = [...existing, ...observedFindings];
      const checkResults = watches.flatMap((watch) =>
        checkWatchFindings(watch, o, p.url, reported),
      );
      for (const f of [...observedFindings, ...checkResults]) {
        if (alreadyReported(f, existing)) {
          continue;
        }

        const at = this.now(),
          a: Action = {
            id: randomUUID(),
            prId: p.id,
            openedObservationId: o.id,
            ownerAgentId: p.ownerAgentId,
            ...f,
            profile: selectProfile(f.blocker, config),
            progress: { state: ActionState.Open },
            createdAt: at,
            updatedAt: at,
          };
        this.saveAction(a, "action_opened");
        existing.push(a);
        this.enqueue(a);
      }
      if (prLifecycle(o.lifecycle) === PRLifecycle.Merged) {
        this.observedMerge({ ...p, observation: o });
      }

      this.retirement.observeInside(p.id, o);
      return this.pr(p.id);
    });
  }

  private closeProgress(action: Action, observation: PRObservation) {
    const openedOnTerminalPR =
      action.blocker.kind === "review_feedback" &&
      terminalPR(this.observations.lifecycle(action.openedObservationId));

    return closeProgress(action, observation, this.now(), openedOnTerminalPR, () =>
      action.blocker.kind === "check_failed"
        ? this.observations.check(action.openedObservationId, action.blocker.sourceId)
        : undefined,
    );
  }

  refreshOutcome(
    id: string,
    outcome: "cancelled" | "retry_scheduled" | "recovered",
    message: string,
  ): void {
    this.event(`pr_refresh_${outcome}`, message.slice(0, 1000), this.prContext(id).id);
  }

  refreshError(id: string, message: string): void {
    this.transaction(() => {
      const p = this.pr(id);
      this.db
        .prepare(
          "UPDATE tracked_prs SET last_refresh_error=?,last_refresh_error_at_ms=? WHERE id=?",
        )
        .run(message, this.now(), p.id);
      this.event("pr_refresh_failed", message, p.id);
    });
  }

  progress(id: string, agentId: string, working: boolean): Action {
    return this.transaction(() => {
      const a = this.action(id);
      if (!unfinished(a)) {
        throw new Error("Action is closed");
      }

      if (a.ownerAgentId !== agentId) {
        throw new Error("Action belongs to another agent");
      }

      if (working && a.progress.state === ActionState.Open) {
        throw new Error("Acknowledge action before starting work");
      }

      if (
        a.progress.state === ActionState.Working ||
        (!working && a.progress.state === ActionState.Acknowledged)
      ) {
        return a;
      }

      const next: Action = {
        ...a,
        progress: {
          state: working ? ActionState.Working : ActionState.Acknowledged,
          at: this.now(),
          agentId,
        },
        updatedAt: this.now(),
      };
      this.saveAction(next, "action_progress");

      return next;
    });
  }

  acknowledgeMessage(id: string, agentId: string) {
    return this.transaction(() => this.acknowledgeMessageInside(id, agentId));
  }

  acknowledgeMessageInside(id: string, agentId: string) {
    if (!this.db.isTransaction) {
      throw new Error("Receipt requires a coordinator transaction");
    }

    const before = this.inbox.get(id),
      message = this.inbox.acknowledge(id, agentId);
    if (before?.acknowledgedAt === undefined) {
      if (message.workflowPRId !== undefined) {
        this.event("message_acknowledged", message.id, message.workflowPRId);
      } else if (message.participantPRId !== undefined) {
        this.event("message_acknowledged", message.id, message.participantPRId);
      } else if (message.submissionId === undefined && message.issueId === undefined) {
        const action = this.action(message.actionId);
        this.event("message_acknowledged", message.id, action.prId, action.id);
      } else {
        this.event("message_acknowledged", message.id, "");
      }
    }

    return message;
  }

  retryDelivery(id: string): Delivery {
    return this.transaction(() => {
      const d = this.deliveries().find((d) => d.id === id);
      if (!d) {
        throw new Error("Delivery not found");
      }

      const a = this.action(d.actionId);
      if (this.inbox.get(id)?.acknowledgedAt !== undefined) {
        throw new Error("Message already acknowledged");
      }

      if (
        !this.pr(a.prId).enabled ||
        !unfinished(a) ||
        !this.subscriptions.includes(a.prId, d.recipientAgentId)
      ) {
        throw new Error("Delivery no longer applicable");
      }

      if (![DeliveryState.Unavailable, DeliveryState.Uncertain].includes(d.progress.state)) {
        throw new Error("Only unavailable or uncertain deliveries can be retried");
      }

      const next = {
        ...d,
        retryCount: 0,
        progress: {
          state: DeliveryState.Pending,
          nextAttemptAt: this.now(),
        } as const,
        updatedAt: this.now(),
      };
      this.saveDelivery(next, "delivery_retry_requested");
      return next;
    });
  }

  reprofile(id: string, config: TrackingConfig): Action {
    return this.transaction(() => {
      const a = this.action(id);
      if (!unfinished(a)) {
        throw new Error("Action is closed");
      }

      const next = {
        ...a,
        profile: selectProfile(a.blocker, config),
        updatedAt: this.now(),
      };
      this.saveAction(next, "action_reprofiled");
      return next;
    });
  }

  snapshot(): TrackingSnapshot {
    return {
      prs: this.prs(),
      agents: this.agents(),
      actions: this.actions(),
      deliveries: this.deliveries(),
      attempts: this.attempts(),
      checkWatches: this.checks.list(),
    };
  }
}
