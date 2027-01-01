import { managedQueuePolicy } from "./managed.js";
import type { ScheduledTask, WorkScheduler } from "../scheduling/work.js";
import { performanceScope } from "../diagnostics/scope.js";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { MessagePresentation } from "../merging/receipt-types.js";
import { resolveId } from "../tracking/identifiers.js";
import {
  CodexConnection,
  DeliveryError,
  codexSocketPath,
  type QueueConnection,
  type QueuedMessage,
} from "../agents/codex.js";
import { DeliveryState, type AgentRef } from "../tracking/types.js";
import type { AgentMessage } from "../tracking/inbox.js";
import type { TrackingService } from "../tracking/service.js";
import type { SubmissionStore } from "../submissions/store.js";
import { DigestStore } from "./store.js";
import {
  DigestState as State,
  terminal,
  type Digest,
  type DigestRevision,
  type QueueTransport,
} from "./types.js";
import { renderDigest } from "./render.js";

const recipientConcurrency = 4;
// Confirmed queue admission needs bounded external housekeeping; new inputs wake immediately.
const queuedInspectionDelay = 60 * 1000;
// Archived sessions retain unknown queue/receipt state and are probed at least every fifteen minutes.
const archivedInspectionDelay = 15 * 60 * 1000;

interface ReconciliationInputs {
  pending: AgentMessage[];
  presentations: Map<string, MessagePresentation | undefined>;
  legacy: AgentMessage[];
  active: Digest | undefined;
  cleanup: Digest[];
}

export interface DigestOptions {
  // Broad input key; scoped wakeups invalidate recipient checks independently. Omission keeps full discovery on explicit passes.
  inputRevision?: () => string;
  presentation?: (message: AgentMessage) => MessagePresentation;
  ownerFeedbackCovered?: (message: AgentMessage) => boolean;
  connect?: (agent: AgentRef, socket: string) => QueueConnection;
  // Override queue inspection deadlines; input wakeups remain immediate.
  intervalMs?: number;
}

export class DigestService {
  private scheduled: ScheduledTask | undefined;
  private started = false;
  private agents = new Map<string, AgentRef>();
  private discovery: Promise<void> | undefined;
  private recoveryRevision: string | undefined;
  private queued = new Map<string, { agent: AgentRef; urgent: boolean }>();
  private running = new Map<string, Promise<void>>();
  private idleWaiters = new Set<{
    resolve: () => void;
    reject: (error: unknown) => void;
  }>();
  private generation = 0;
  private stopped = false;
  private inputDirty = false;
  private dirtyPRs = new Set<string>();
  private dirtyRecipients = new Set<string>();
  private connections = new Set<QueueConnection>();
  private checks = new Map<
    string,
    {
      signature: string;
      at: number;
      failures: number;
      error?: string;
      inputRevision?: string;
    }
  >();

  constructor(
    readonly store: DigestStore,
    private tracking: TrackingService,
    private submissions: SubmissionStore,
    private directory: string,
    private now: () => number = Date.now,
    private options: DigestOptions = {},
  ) {
    this.queuePolicy = managedQueuePolicy(tracking.store, store, tracking.config);
    store.recover();
  }

  private readonly queuePolicy: ReturnType<typeof managedQueuePolicy>;
  managed = (agentId: string): boolean => this.queuePolicy.managed(agentId);
  managedBatch = (agentIds: readonly string[]): ReadonlySet<string> =>
    this.queuePolicy.managedBatch(agentIds);

  hookRecoveryAllowed(agentId: string): boolean {
    if (!this.managed(agentId)) {
      return true;
    }

    const active = this.store.active(agentId);

    return (
      active?.state === State.Unavailable &&
      !this.running.has(agentId) &&
      !this.store.hasEvent(active.id, "queue_enqueue_started") &&
      this.store.cleanup(agentId).length === 0
    );
  }

  start(scheduler: WorkScheduler): void {
    if (this.started || this.stopped) {
      return;
    }

    this.scheduled = scheduler.task("digest-scheduling", () => {
      if (this.discovery) {
        return this.discovery.then(() => this.nextDeadline());
      }

      const inputsChanged = this.inputDirty;
      const prIds = [...this.dirtyPRs];
      const recipientIds = [...this.dirtyRecipients];
      this.inputDirty = false;
      this.dirtyPRs.clear();
      this.dirtyRecipients.clear();

      return this.requestDiscovery(inputsChanged, prIds, recipientIds).then(() =>
        this.nextDeadline(),
      );
    });
    this.started = true;
    this.wake();
  }

  flush(): Promise<void> {
    if (!this.started) {
      return this.requestDiscovery().then(() => this.waitIdle());
    }

    this.generation++;
    this.inputDirty = true;
    this.dirtyPRs.clear();
    this.dirtyRecipients.clear();
    this.scheduled?.runNow();
    return this.waitIdle();
  }

  private requestDiscovery(
    inputsChanged = true,
    prIds: readonly string[] = [],
    recipientIds: readonly string[] = [],
  ): Promise<void> {
    if (this.stopped) {
      return Promise.resolve();
    }

    this.discovery ??= performanceScope(this.directory, "digest-discovery", () =>
      this.discover(inputsChanged, prIds, recipientIds),
    )
      .catch((error: unknown) => {
        if (this.started) {
          if (inputsChanged) {
            this.inputDirty = true;
          } else {
            for (const prId of prIds) {
              this.dirtyPRs.add(prId);
            }
            for (const agentId of recipientIds) {
              this.dirtyRecipients.add(agentId);
            }
          }
        }

        for (const waiter of this.idleWaiters) {
          waiter.reject(error);
        }
        this.idleWaiters.clear();
        throw error;
      })
      .finally(() => {
        this.discovery = undefined;
        this.schedule();
        if (this.hasInputChanges()) {
          this.scheduled?.wake();
        }

        this.settleIdle();
      });
    return this.discovery;
  }

  // Ownership or subscription changes need an unscoped wake so former recipients receive cleanup.
  wake(prId?: string): void {
    if (!this.started || this.stopped) {
      return;
    }

    this.generation++;
    if (prId === undefined) {
      this.inputDirty = true;
      this.dirtyPRs.clear();
      this.dirtyRecipients.clear();
    } else if (!this.inputDirty) {
      this.dirtyPRs.add(prId);
    }

    this.scheduled?.wake();
  }

  wakeRecipient(agentId: string): void {
    if (!this.started || this.stopped) {
      return;
    }

    this.generation++;
    if (!this.inputDirty) {
      this.dirtyRecipients.add(agentId);
    }

    this.scheduled?.wake();
  }

  private hasInputChanges(): boolean {
    return this.inputDirty || this.dirtyPRs.size > 0 || this.dirtyRecipients.size > 0;
  }

  private nextDeadline(): number | undefined {
    if (!this.started || this.stopped) {
      return undefined;
    }

    if (this.hasInputChanges()) {
      return this.now();
    }

    let at = Infinity;
    for (const [agentId, check] of this.checks) {
      if (!this.running.has(agentId) && !this.queued.has(agentId)) {
        at = Math.min(at, check.at);
      }
    }
    return Number.isFinite(at) ? at : undefined;
  }

  private schedule(): void {
    this.scheduled?.at(this.nextDeadline());
  }

  applicable(message: AgentMessage): boolean {
    return message.applicable && this.options.ownerFeedbackCovered?.(message) !== true;
  }

  private pending(
    agentId: string,
    presentations?: Map<string, MessagePresentation | undefined>,
  ): AgentMessage[] {
    const pending: AgentMessage[] = [];
    let after = 0;
    for (;;) {
      const page = this.tracking.store.inbox.list(agentId, after, false, true);
      for (const message of page.messages) {
        // Legacy arrivals after discovery must receive independent recovery IDs before a digest can receipt them.
        if (message.notice && this.applicable(message)) {
          const presentation = this.options.presentation?.(message);
          if (presentation?.defer !== true) {
            presentations?.set(message.id, presentation);
            pending.push(message);
          }
        }

        if (pending.length === 20) {
          return pending;
        }
      }
      if (!page.hasMore) {
        return pending;
      }

      after = page.nextSequence;
    }
  }

  private legacy(agentId: string): AgentMessage[] {
    const messages: AgentMessage[] = [];
    let after = 0;
    for (;;) {
      const page = this.tracking.store.inbox.uncovered(agentId, after);
      messages.push(...page.messages);
      if (!page.hasMore) {
        return messages;
      }

      after = page.nextSequence;
    }
  }

  private inputs(agentId: string): ReconciliationInputs {
    const presentations = new Map<string, MessagePresentation | undefined>();

    return {
      pending: this.pending(agentId, presentations),
      presentations,
      legacy: this.legacy(agentId),
      active: this.store.active(agentId),
      cleanup: this.store.cleanup(agentId),
    };
  }

  private signature(agent: AgentRef, inputs: ReconciliationInputs): string {
    return createHash("sha256")
      .update(
        JSON.stringify([
          [agent.harness, agent.endpoint, agent.sessionId],
          inputs.pending.map((value) => [
            value.id,
            value.checkRepairAllowed,
            inputs.presentations.get(value.id),
          ]),
          inputs.legacy.map((value) => [value.id, value.acknowledgedAt, this.applicable(value)]),
          inputs.active?.id,
          inputs.active?.revision,
          inputs.active?.state,
          inputs.active?.transport,
          inputs.cleanup.map((value) => [value.id, value.transport]),
          this.tracking.config.endpoints[agent.endpoint],
        ]),
      )
      .digest("hex");
  }

  private canSkipDiscovery(agentId: string, revision: string | undefined): boolean {
    const previous = this.checks.get(agentId);

    return (
      revision !== undefined && previous?.inputRevision === revision && previous.at > this.now()
    );
  }

  private async discoverRecipients(
    prIds: readonly string[],
    recipientIds: readonly string[],
  ): Promise<void> {
    const recipients = new Map<string, AgentRef>();
    for (const agentId of recipientIds) {
      recipients.set(agentId, this.tracking.store.agent(agentId));
    }
    for (const prId of prIds) {
      const pr = this.tracking.store.prContext(prId);
      for (const participant of this.tracking.store.subscriptions.list(pr)) {
        const agent = this.tracking.store.agent(participant.agentId);
        recipients.set(agent.id, agent);
      }
    }
    for (const agent of recipients.values()) {
      await setImmediate();
      if (this.stopped) {
        break;
      }

      this.agents.set(agent.id, agent);
      // Keep signatures and retry history, but invalidate the broad-revision shortcut for this recipient.
      const previous = this.checks.get(agent.id);
      if (previous) {
        delete previous.inputRevision;
      }

      if (!this.managed(agent.id)) {
        continue;
      }

      this.queued.set(agent.id, {
        agent,
        urgent: this.pending(agent.id).length > 0,
      });
    }
  }

  private async discover(
    inputsChanged: boolean,
    prIds: readonly string[],
    recipientIds: readonly string[],
  ): Promise<void> {
    if (!inputsChanged) {
      await this.discoverRecipients(prIds, recipientIds);
      for (const [agentId, check] of this.checks) {
        const agent = this.agents.get(agentId);
        if (
          agent &&
          check.at <= this.now() &&
          !this.running.has(agentId) &&
          !this.queued.has(agentId)
        ) {
          this.queued.set(agentId, { agent, urgent: false });
        }
      }
      this.pump();
      return;
    }

    const recoveryRevision = this.options.inputRevision?.();
    let revision = recoveryRevision;
    if (recoveryRevision === undefined || recoveryRevision !== this.recoveryRevision) {
      this.tracking.store.prepareSafeRecovery();
      this.recoveryRevision = recoveryRevision;
      // Recovery can create notices; eligibility must use its resulting revision.
      revision = this.options.inputRevision?.();
    }

    this.agents = new Map(this.tracking.store.agents().map((agent) => [agent.id, agent]));
    for (const agentId of this.checks.keys()) {
      if (!this.agents.has(agentId)) {
        this.checks.delete(agentId);
      }
    }
    for (const agent of this.agents.values()) {
      // Unchanged recipients need neither a database probe nor an event-loop yield.
      if (this.canSkipDiscovery(agent.id, revision)) {
        continue;
      }

      await setImmediate();
      if (this.stopped) {
        break;
      }

      // Awaited work can admit local or external writes. Refresh before using the snapshot again.
      revision = this.options.inputRevision?.();
      if (this.canSkipDiscovery(agent.id, revision)) {
        continue;
      }

      if (!this.managed(agent.id)) {
        continue;
      }

      this.queued.set(agent.id, {
        agent,
        urgent: this.pending(agent.id).length > 0,
      });
    }
    this.pump();
  }

  private pump(): void {
    if (this.stopped) {
      this.queued.clear();
      return;
    }

    while (this.running.size < recipientConcurrency && this.queued.size > 0) {
      const available = [...this.queued.values()].filter(
        (value) => !this.running.has(value.agent.id),
      );
      const next = available.find((value) => value.urgent) ?? available[0];
      if (!next) {
        break;
      }

      this.queued.delete(next.agent.id);
      const work = performanceScope(this.directory, "digest-reconciliation", () =>
        this.reconcileAgent(next.agent),
      )
        .catch((error: unknown) => {
          const previous = this.checks.get(next.agent.id);
          this.checks.set(next.agent.id, {
            signature: previous?.signature ?? "",
            at: this.now() + 5000,
            failures: (previous?.failures ?? 0) + 1,
          });
          this.store.event(next.agent.id, undefined, "queue_inspection_unavailable", {
            reason:
              error instanceof Error ? error.message.slice(0, 1000) : "Queue reconciliation failed",
          });
        })
        .finally(() => {
          this.running.delete(next.agent.id);
          this.pump();
          this.schedule();
          this.settleIdle();
        });
      this.running.set(next.agent.id, work);
    }
  }

  private waitIdle(): Promise<void> {
    if (
      !this.hasInputChanges() &&
      !this.discovery &&
      this.running.size === 0 &&
      this.queued.size === 0
    ) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      this.idleWaiters.add({ resolve, reject });
    });
  }

  private settleIdle(): void {
    if (this.hasInputChanges() || this.discovery || this.running.size > 0 || this.queued.size > 0) {
      return;
    }

    for (const waiter of this.idleWaiters) {
      waiter.resolve();
    }
    this.idleWaiters.clear();
  }

  private async reconcileAgent(agent: AgentRef): Promise<void> {
    const inputRevision = this.options.inputRevision?.();
    if (!this.managed(agent.id)) {
      this.checks.delete(agent.id);
      return;
    }

    const generation = this.generation;
    const inputs = this.inputs(agent.id);
    if (
      inputs.pending.length === 0 &&
      !inputs.active &&
      inputs.cleanup.length === 0 &&
      inputs.legacy.length === 0
    ) {
      this.store.clearArchivedInspection(agent.id);
      const revision = inputRevision;
      if (revision === undefined) {
        this.checks.delete(agent.id);
      } else {
        this.checks.set(agent.id, {
          signature: "",
          at: Infinity,
          failures: 0,
          inputRevision: revision,
        });
      }

      return;
    }

    const signature = this.signature(agent, inputs),
      previous = this.checks.get(agent.id) ?? this.store.archivedInspection(agent.id);
    if (previous?.signature === signature && previous.at > this.now()) {
      if (inputRevision !== undefined) {
        this.checks.set(agent.id, { ...previous, inputRevision });
      }

      return;
    }

    let failures = 0;
    let failure: string | undefined;
    let delay = this.options.intervalMs ?? 1000;
    let archived = false;
    try {
      await this.sync(agent);
      if (previous?.error !== undefined && !this.store.active(agent.id)) {
        this.store.event(agent.id, undefined, "queue_inspection_recovered", {});
      }
    } catch (error) {
      failures = (previous?.signature === signature ? previous.failures : 0) + 1;
      archived = error instanceof DeliveryError && error.archived;
      delay = archived
        ? archivedInspectionDelay
        : Math.min(60000, 5000 * 2 ** Math.min(failures - 1, 4));
      const current = this.store.active(agent.id),
        reason = (error instanceof Error ? error.message : "Queue reconciliation failed").slice(
          0,
          1000,
        ),
        nextCheckAt = this.now() + delay;
      failure = reason;
      if (current) {
        const state =
          current.state === State.Ready || current.state === State.Unavailable
            ? State.Unavailable
            : State.Uncertain;
        if (current.state === state && current.error === reason) {
          this.store.defer(current, nextCheckAt);
        } else {
          this.store.save({ ...current, state, error: reason, nextCheckAt }, "digest_uncertain", {
            reason,
          });
        }
      } else if (previous?.error !== reason) {
        this.store.event(agent.id, undefined, "queue_inspection_unavailable", {
          reason,
        });
      }
    }
    const latest = this.inputs(agent.id),
      fresh = latest.active;
    // Cleanup on an older socket does not inspect the current queued membership.
    const cleanupRoute = inputs.cleanup[0]?.transport.socket;
    if (
      failure === undefined &&
      fresh?.state === State.Queued &&
      latest.cleanup.length === 0 &&
      (cleanupRoute === undefined || cleanupRoute === fresh.transport.socket)
    ) {
      delay = this.options.intervalMs ?? queuedInspectionDelay;
    }

    const idle = latest.pending.length === 0 && fresh === undefined && latest.cleanup.length === 0;
    const check = {
      signature:
        archived || (this.generation !== generation && failure === undefined)
          ? signature
          : this.signature(agent, latest),
      at: Math.max(
        failure === undefined && idle
          ? latest.legacy.length === 0
            ? Infinity
            : this.now() + 60000
          : this.now() + delay,
        fresh && (fresh.state === State.Uncertain || fresh.state === State.Unavailable)
          ? fresh.nextCheckAt
          : 0,
      ),
      failures,
      ...(inputRevision === undefined ? {} : { inputRevision }),
      ...(failure === undefined ? {} : { error: failure }),
    };
    this.checks.set(agent.id, check);
    if (archived && failure !== undefined) {
      this.store.saveArchivedInspection(agent.id, {
        version: 1,
        signature: check.signature,
        at: check.at,
        failures,
        error: failure,
      });
    } else {
      this.store.clearArchivedInspection(agent.id);
    }
  }

  private transport(agent: AgentRef): QueueTransport | undefined {
    const endpoint = this.tracking.config.endpoints[agent.endpoint];

    return endpoint?.delivery === "queue"
      ? { kind: "codex_queue", socket: codexSocketPath(endpoint.socket) }
      : undefined;
  }

  private draft(agent: AgentRef, transport: QueueTransport): Digest | undefined {
    const messages = this.pending(agent.id);
    if (messages.length === 0) {
      return undefined;
    }

    const render = () => renderDigest(messages, this.options.presentation);
    const active = this.store.active(agent.id);

    return !active
      ? this.store.create(agent.id, transport, render)
      : this.store.revise(active, render);
  }

  private async sync(agent: AgentRef): Promise<void> {
    const desired = this.transport(agent);
    let active = this.store.active(agent.id);
    const cleanup = this.store.cleanup(agent.id)[0];
    const route = cleanup?.transport ?? active?.transport ?? desired;
    if (!route) {
      return;
    }

    if (!active && desired?.socket === route.socket) {
      active = this.draft(agent, desired);
    }

    const connection =
      this.options.connect?.(agent, route.socket) ?? new CodexConnection(route.socket, "queue");
    this.connections.add(connection);
    try {
      const prepared = await connection.prepare(agent);
      if (prepared.version !== undefined) {
        this.tracking.store.runtime(agent.id, prepared.version);
      }

      const queued = await connection.queued(agent);
      const owned: {
        item: QueuedMessage;
        digest: Digest;
        version: DigestRevision;
      }[] = [];
      for (const item of queued) {
        const match = this.store.queuedRevision(agent.id, route.socket, item.clientId);
        if (match) {
          const { digest: known, version } = match;
          if (version.body !== item.body) {
            this.store.event(agent.id, known.id, "queue_content_conflict", {
              queueId: item.queueId,
            });
            if (active?.id === known.id || known.cleanupPending) {
              throw new Error("Managed queue content was edited outside Publisher");
            }

            continue;
          }

          if (terminal(known)) {
            await this.cancel(connection, agent, item, known.id, "received or cancelled digest");
          } else {
            owned.push({ item, digest: known, version });
          }

          continue;
        }

        const message = this.tracking.store.inbox.get(item.clientId);
        if (
          !message ||
          message.id !== item.clientId ||
          message.recipientAgentId !== agent.id ||
          message.body !== item.body
        ) {
          continue;
        }

        await this.cancel(
          connection,
          agent,
          item,
          active?.id,
          message.acknowledgedAt !== undefined
            ? "receipt already recorded"
            : !this.applicable(message)
              ? "notification superseded"
              : "collapse legacy notification",
        );
      }
      for (const digest of this.store.withdrawalDigests(agent.id, route.socket)) {
        await this.reconcileLegacyWithdrawals(connection, agent, digest.id, queued);
      }
      for (const previous of this.store
        .cleanup(agent.id)
        .filter((value) => value.transport.socket === route.socket)) {
        for (const observed of owned.filter((value) => value.digest.id === previous.id)) {
          await this.cancel(
            connection,
            agent,
            observed.item,
            previous.id,
            "receipt recorded during queue reconciliation",
          );
        }
        const withdrawals = this.withdrawals(previous.id);
        const attempt = this.latestQueueAttempt(previous.id);
        if (withdrawals.length === 0 && attempt === undefined) {
          this.store.save({ ...previous, cleanupPending: false }, "digest_cleanup_confirmed", {});
          continue;
        }

        const receipts = new Set(
          this.store.receipts(previous.id).map((receipt) => receipt.revision),
        );
        const versions = this.store.revisions(previous.id);
        const resolved = withdrawals.map((withdrawal) => {
          const version = versions.find((value) => value.dispatchId === withdrawal.clientId);
          if (!version) {
            throw new Error("Previous digest withdrawal is unconfirmed; not adding a replacement");
          }

          return { withdrawal, version };
        });
        const unreceived = new Map(
          resolved
            .map(({ version }) => version)
            .filter((version) => !receipts.has(version.revision))
            .map((version) => [version.dispatchId, version]),
        );
        const latest = versions.find((version) => version.dispatchId === attempt?.dispatchId);
        if (attempt && latest === undefined) {
          throw new Error("Invalid queue admission identity");
        }

        if (
          attempt &&
          latest &&
          !receipts.has(latest.revision) &&
          !this.confirmedWithdrawal(previous.id, latest.dispatchId, attempt.sequence)
        ) {
          unreceived.set(latest.dispatchId, latest);
        }

        const history: { ids: string[] } =
          unreceived.size === 0
            ? { ids: [] }
            : await connection.received(
                agent,
                [...unreceived.values()].map((version) => ({
                  id: version.dispatchId,
                  body: version.body,
                })),
              );
        for (const { withdrawal, version } of resolved) {
          if (!receipts.has(version.revision) && !history.ids.includes(version.dispatchId)) {
            throw new Error("Previous digest withdrawal is unconfirmed; not adding a replacement");
          }

          this.acknowledge(previous.id, version.revision, agent.id, version.body);
          unreceived.delete(version.dispatchId);
          this.store.event(agent.id, previous.id, "queue_cancel_reconciled", {
            queueId: withdrawal.queueId,
            revision: version.revision,
          });
        }
        if (latest && unreceived.has(latest.dispatchId)) {
          if (!history.ids.includes(latest.dispatchId)) {
            throw new Error(
              "Previous digest is missing from the queue without a receipt or confirmed withdrawal",
            );
          }

          this.acknowledge(previous.id, latest.revision, agent.id, latest.body);
        }

        this.store.save(
          { ...this.store.get(previous.id), cleanupPending: false },
          "digest_cleanup_confirmed",
          {},
        );
      }
      if (!active || active.transport.socket !== route.socket) {
        return;
      }

      active = this.store.get(active.id);
      if (terminal(active)) {
        return;
      }

      const activeId = active.id;
      const present = owned
        .filter((value) => value.digest.id === activeId)
        .sort((a, b) => b.version.revision - a.version.revision);
      const keep = present[0];
      for (const duplicate of present.slice(1)) {
        await this.cancel(
          connection,
          agent,
          duplicate.item,
          active.id,
          "duplicate digest queue entry",
        );
      }
      active = this.store.get(activeId);
      if (terminal(active)) {
        return;
      }

      const attempt = this.latestQueueAttempt(activeId);
      const dispatchId = attempt?.dispatchId;
      // rationale: A confirmed admission can disappear before its receipt is visible.
      const awaitingReceipt =
        attempt !== undefined &&
        (dispatchId === undefined ||
          (keep?.version.dispatchId !== dispatchId &&
            !this.confirmedWithdrawal(activeId, dispatchId, attempt.sequence)));
      if (attempt && (!keep || awaitingReceipt)) {
        const versions = this.store.revisions(active.id);
        const candidates = awaitingReceipt
          ? versions.filter((version) => version.dispatchId === dispatchId)
          : versions;
        const history = await connection.received(
          agent,
          candidates.map((version) => ({ id: version.dispatchId, body: version.body })),
        );
        const received = candidates.filter((version) => history.ids.includes(version.dispatchId));
        if (received.length > 0) {
          for (const version of received) {
            this.acknowledge(active.id, version.revision, agent.id, version.body);
          }
          return;
        }

        active = this.store.get(activeId);
        if (terminal(active)) {
          return;
        }

        if (awaitingReceipt) {
          throw new Error(
            "Previous digest is missing from the queue without a receipt or confirmed withdrawal",
          );
        }

        if (!desired || desired.socket !== route.socket || this.pending(agent.id).length === 0) {
          this.store.save(
            { ...active, state: State.Cancelled, nextCheckAt: this.now() },
            "digest_cancelled",
            {
              reason: "No pending queue entry; receipt was not observed",
              historyComplete: history.complete,
            },
          );
          return;
        }

        if (!history.complete) {
          throw new Error("Receipt history is incomplete; not replaying an uncertain digest");
        }

        if (this.pendingWithdrawal(active.id)) {
          throw new Error("Previous withdrawal is unconfirmed; not adding a replacement");
        }
      }

      active = this.store.get(activeId);
      if (terminal(active)) {
        return;
      }

      if (!keep && this.pendingWithdrawal(active.id) && this.pending(agent.id).length > 0) {
        throw new Error("Previous withdrawal is unconfirmed; not adding a replacement");
      }

      const messages = this.pending(agent.id),
        canSend = desired !== undefined && desired.socket === route.socket;
      if (!canSend || messages.length === 0) {
        if (keep) {
          await this.cancel(
            connection,
            agent,
            keep.item,
            active.id,
            !canSend ? "recipient transport changed" : "all messages superseded or received",
          );
        }

        const fresh = this.store.get(active.id);
        if (!terminal(fresh)) {
          this.store.save(
            { ...fresh, state: State.Cancelled, nextCheckAt: this.now() },
            "digest_cancelled",
            {
              reason: canSend ? "No applicable unread messages" : "Transport changed",
            },
          );
        }

        return;
      }

      active = this.store.revise(active, () => renderDigest(messages, this.options.presentation));
      let version = this.store.version(active.id, active.revision);
      if (keep && keep.version.revision === version.revision) {
        const hadError = active.error !== undefined;
        delete active.error;
        if (active.state !== State.Queued || active.queueId !== keep.item.queueId || hadError) {
          this.store.save(
            {
              ...active,
              state: State.Queued,
              queueId: keep.item.queueId,
              nextCheckAt: this.now() + (this.options.intervalMs ?? queuedInspectionDelay),
            },
            "digest_queue_observed",
            { revision: version.revision, queueId: keep.item.queueId },
          );
        }

        this.accepted(version, keep.item.queueId);
        return;
      }

      if (keep) {
        await this.cancel(connection, agent, keep.item, active.id, "replace digest revision");
        const withdrawn = this.store.get(active.id);
        if (terminal(withdrawn)) {
          return;
        }

        delete withdrawn.queueId;
        this.store.save({ ...withdrawn, state: State.Ready }, "digest_withdrawn", {
          oldRevision: keep.version.revision,
          nextRevision: version.revision,
        });
      }

      active = this.store.get(active.id);
      if (terminal(active)) {
        return;
      }

      const latest = this.pending(agent.id),
        currentTransport = this.transport(agent);
      if (latest.length === 0 || currentTransport?.socket !== route.socket) {
        this.store.save(
          { ...active, state: State.Cancelled, nextCheckAt: this.now() },
          "digest_cancelled",
          {
            reason: "Membership or transport changed during withdrawal",
          },
        );
        return;
      }

      active = this.store.revise(active, () => renderDigest(latest, this.options.presentation));
      version = this.store.version(active.id, active.revision);
      const operation = "queue_enqueue";
      this.store.save(
        { ...active, state: State.Enqueueing, nextCheckAt: this.now() },
        operation + "_started",
        {
          revision: version.revision,
          dispatchId: version.dispatchId,
        },
      );
      const result = await connection.enqueueQueued(agent, version.dispatchId, version.body);
      if (result.clientId !== version.dispatchId || result.body !== version.body) {
        throw new Error("Queue admission did not confirm this digest revision");
      }

      const queueId = result.queueId;
      const fresh = this.store.get(active.id);
      delete fresh.error;
      if (!terminal(fresh)) {
        this.store.save(
          {
            ...fresh,
            state: State.Queued,
            queueId,
            nextCheckAt: this.now() + (this.options.intervalMs ?? queuedInspectionDelay),
          },
          operation + "_confirmed",
          { revision: version.revision, queueId },
        );
      } else {
        this.store.event(agent.id, active.id, operation + "_confirmed_after_receipt", {
          revision: version.revision,
          queueId,
        });
      }

      this.accepted(version, queueId);
    } finally {
      connection.close();
      this.connections.delete(connection);
    }
  }

  private async reconcileLegacyWithdrawals(
    connection: QueueConnection,
    agent: AgentRef,
    digestId: string,
    queued: QueuedMessage[],
  ): Promise<void> {
    const legacy = this.withdrawals(digestId).flatMap((withdrawal) => {
      const message = this.tracking.store.inbox.get(withdrawal.clientId);

      return message &&
        message.id === withdrawal.clientId &&
        message.recipientAgentId === agent.id &&
        !queued.some((item) => item.queueId === withdrawal.queueId)
        ? [{ withdrawal, message }]
        : [];
    });
    if (legacy.length === 0) {
      return;
    }

    const unread = legacy.filter((value) => value.message.acknowledgedAt === undefined);
    const history: { ids: string[] } =
      unread.length === 0
        ? { ids: [] }
        : await connection.received(
            agent,
            unread.map(({ message }) => ({ id: message.id, body: message.body })),
          );
    for (const { withdrawal, message } of legacy) {
      if (message.acknowledgedAt === undefined && !history.ids.includes(message.id)) {
        continue;
      }

      this.tracking.store.transaction(() => {
        this.tracking.store.acknowledgeMessageInside(message.id, agent.id);
        this.store.event(agent.id, digestId, "queue_cancel_reconciled", {
          queueId: withdrawal.queueId,
          clientId: message.id,
        });
      });
    }
  }

  private pendingWithdrawal(id: string): boolean {
    return this.withdrawals(id).length > 0;
  }

  private latestQueueAttempt(id: string): { sequence: number; dispatchId?: string } | undefined {
    const attempt = this.store.events(id, ["queue_enqueue_started"], 1)[0];
    if (!attempt) {
      return undefined;
    }

    const detail = attempt.detail;
    if (
      typeof detail === "object" &&
      detail !== null &&
      "dispatchId" in detail &&
      typeof detail.dispatchId === "string"
    ) {
      return { sequence: attempt.sequence, dispatchId: detail.dispatchId };
    }

    return { sequence: attempt.sequence };
  }

  private confirmedWithdrawal(id: string, dispatchId: string, attemptSequence: number): boolean {
    const withdrawals = new Set<string>();
    for (const { sequence, kind, detail } of this.store.events(id, [
      "queue_cancel_started",
      "queue_cancel_confirmed",
      "queue_cancel_reconciled",
    ])) {
      if (
        sequence <= attemptSequence ||
        typeof detail !== "object" ||
        detail === null ||
        !("queueId" in detail) ||
        typeof detail.queueId !== "string"
      ) {
        continue;
      }

      if (kind === "queue_cancel_started") {
        if ("clientId" in detail && detail.clientId === dispatchId) {
          withdrawals.add(detail.queueId);
        }
      } else if (withdrawals.has(detail.queueId)) {
        return true;
      }
    }
    return false;
  }

  private withdrawals(id: string): { queueId: string; clientId: string }[] {
    const pending = new Map<string, { queueId: string; clientId: string }>();
    for (const event of this.store.events(id, [
      "queue_cancel_started",
      "queue_cancel_confirmed",
      "queue_cancel_reconciled",
    ])) {
      if (
        event.kind !== "queue_cancel_started" &&
        event.kind !== "queue_cancel_confirmed" &&
        event.kind !== "queue_cancel_reconciled"
      ) {
        continue;
      }

      if (
        typeof event.detail !== "object" ||
        event.detail === null ||
        !("queueId" in event.detail) ||
        typeof event.detail.queueId !== "string"
      ) {
        throw new Error("Invalid withdrawal journal");
      }

      if (event.kind === "queue_cancel_started") {
        if (!("clientId" in event.detail) || typeof event.detail.clientId !== "string") {
          throw new Error("Invalid withdrawal identity");
        }

        pending.set(event.detail.queueId, {
          queueId: event.detail.queueId,
          clientId: event.detail.clientId,
        });
      } else {
        pending.delete(event.detail.queueId);
      }
    }
    return [...pending.values()];
  }

  private async cancel(
    connection: QueueConnection,
    agent: AgentRef,
    item: QueuedMessage,
    digestId: string | undefined,
    reason: string,
  ): Promise<void> {
    const value = digestId === undefined ? undefined : this.store.get(digestId),
      detail = { queueId: item.queueId, clientId: item.clientId, reason };
    if (value && !terminal(value)) {
      this.store.save({ ...value, state: State.Withdrawing }, "queue_cancel_started", detail);
    } else {
      this.store.event(agent.id, digestId, "queue_cancel_started", detail);
    }

    try {
      const deleted = await connection.cancelQueued(agent, item.queueId);
      if (!deleted) {
        throw new Error("Queue entry is no longer pending; reconcile receipt");
      }

      this.store.event(agent.id, digestId, "queue_cancel_confirmed", {
        queueId: item.queueId,
        reason,
      });
    } catch (error) {
      this.store.event(agent.id, digestId, "queue_cancel_uncertain", {
        queueId: item.queueId,
        reason,
        error: error instanceof Error ? error.message : "Cancellation failed",
      });
      throw error;
    }
  }

  private accepted(version: DigestRevision, queueId: string): void {
    this.tracking.store.transaction(() => {
      for (const id of version.messageIds) {
        const message = this.tracking.store.inbox.get(id);
        if (!message) {
          throw new Error("Digest member disappeared");
        }

        if (message.submissionId !== undefined) {
          const notice = this.submissions.notices(true).find((value) => value.id === id);
          if (notice && notice.state !== "accepted") {
            this.submissions.saveNotice(
              notice,
              "accepted",
              "Included in an agent digest",
              this.now() + 30000,
            );
          }
        } else if (message.applicable) {
          const delivery = this.tracking.store.deliveries().find((value) => value.id === id);
          if (
            delivery &&
            (delivery.progress.state !== DeliveryState.Delivered ||
              delivery.progress.queueId !== queueId)
          ) {
            this.tracking.store.saveDelivery(
              {
                ...delivery,
                progress: {
                  state: DeliveryState.Delivered,
                  at: this.now(),
                  queueId,
                  note: "Included in one queued digest; receipt pending.",
                },
                updatedAt: this.now(),
              },
              "delivery_delivered",
            );
          }
        }
      }
    });
  }

  acknowledge(id: string, number: number, agentId: string, expectedBody?: string): AgentMessage[] {
    const value = this.store.get(id);
    const resolvedAgentId = resolveId(
      agentId,
      this.tracking.store.agents().map((agent) => agent.id),
    );
    if (value.agentId !== resolvedAgentId) {
      throw new Error("Digest belongs to another agent");
    }

    const version = this.store.version(value.id, number);
    if (expectedBody !== undefined && expectedBody !== version.body) {
      throw new Error("Invalid digest text; does not match the stored revision");
    }

    const messages = this.store.transaction(() => {
      const items = version.messageIds.map((messageId) =>
        this.tracking.store.acknowledgeMessageInside(messageId, value.agentId),
      );
      this.store.receiveInside(value, number);
      return items;
    });
    this.checks.delete(value.agentId);
    return messages;
  }

  inspect(id: string, number?: number) {
    const value = this.store.get(id);

    return {
      digest: value,
      revision: this.store.version(value.id, number ?? value.revision),
      revisions: this.store.revisions(value.id).map((version) => version.revision),
      receipts: this.store.receipts(value.id),
      events: this.store.events(value.id, undefined, 100),
    };
  }

  checkpointable(): boolean {
    return (
      !this.discovery &&
      this.running.size === 0 &&
      this.queued.size === 0 &&
      !this.hasInputChanges() &&
      this.connections.size === 0 &&
      this.store
        .list()
        .every((value) => value.state !== State.Enqueueing && value.state !== State.Withdrawing)
    );
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.inputDirty = false;
    this.dirtyPRs.clear();
    this.dirtyRecipients.clear();
    this.queued.clear();
    this.scheduled?.close();
    for (const connection of this.connections) {
      connection.close();
    }
    await this.discovery;
    await Promise.all(this.running.values());
    this.settleIdle();
  }
}
