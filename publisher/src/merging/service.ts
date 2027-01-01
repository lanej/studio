import { type WorkScheduler, type ScheduledTask } from "../scheduling/work.js";
import { setImmediate } from "node:timers/promises";
import { ReceiptMerges, receiptContext } from "./receipts.js";
import { MergeDeclined } from "./async-merge.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { GitHubHTTPError, GitHubRateLimitError } from "../github/reads.js";
import { GitHubObservationChangedError } from "../tracking/github.js";
import type { TrackingService } from "../tracking/service.js";
import type { ConflictStore } from "../repairs/cases.js";
import { resolveId } from "../tracking/identifiers.js";
import { mergeProvider, type MergeProvider, type MergeSnapshot } from "./github.js";
import { preparer, type Preparer } from "./preparation.js";
import { MergeStore } from "./store.js";
import {
  EffectNotStarted,
  ChainState,
  EntryState,
  ownerAssessmentRequired,
  OperationState,
  CommandSchema,
  Sha,
  checked,
  terminal,
  type MergeCommand,
  type MergeEntry,
  type MergeOperation,
  type PreparationProfile,
} from "./contracts.js";
import { checkGate, fingerprint, graphKey, readyFor } from "./policy.js";

export interface MergeOptions {
  issueGate?: (url: string) => boolean;
  repositoryNextStep?: import("./receipt-types.js").RepositoryNextStep;
  repositoryInstructions?: (
    message: import("../tracking/inbox.js").AgentMessage,
  ) => string | undefined;
  provider?: MergeProvider;
  prepare?: Preparer;
  // No argument identifies roster-wide input; a PR argument identifies only that PR's reference input.
  referenceInputRevision?: (prId?: string) => string;
}

export class MergeService {
  private task: ScheduledTask | undefined;
  private work: Promise<void> | undefined;
  private abort = new AbortController();
  private provider: MergeProvider;
  private prepare: Preparer;
  private referenceInputRevision: ((prId?: string) => string) | undefined;
  private scannedRevision: string | undefined;
  private scannedInputs = new Map<string, string>();

  constructor(
    readonly store: MergeStore,
    private tracking: TrackingService,
    profiles: Record<string, PreparationProfile>,
    directory: string,
    cases: ConflictStore,
    private now: () => number,
    options: MergeOptions = {},
  ) {
    this.profiles = profiles;
    this.referenceInputRevision = options.referenceInputRevision;
    this.provider = options.provider ?? mergeProvider;
    const root = join(directory, "merge-workspaces");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.prepare = options.prepare ?? preparer(root, cases);
    this.issueGate = options.issueGate ?? (() => true);
    store.recover();
    this.receipts = new ReceiptMerges(
      store,
      tracking,
      (id, observation, checks) =>
        this.snapshot(
          id,
          AbortSignal.any([this.abort.signal, AbortSignal.timeout(15000)]),
          observation,
          checks,
        ),
      now,
      options.repositoryInstructions,
      options.repositoryNextStep,
    );
  }

  readonly receipts: ReceiptMerges;
  private profiles: Record<string, PreparationProfile>;
  private issueGate: (url: string) => boolean;

  start(scheduler: WorkScheduler): void {
    this.task = scheduler.task("merging", async () => {
      await this.tick();
      const now = this.now();
      const entries = this.store.unfinishedEntries();
      const operations = this.store.unfinishedOperations();
      const readiness = this.store.readinessCandidates();
      if (entries.length === 0 && operations.length === 0 && readiness.size === 0) {
        return undefined;
      }

      const deadlines: number[] = [];
      for (const entry of entries) {
        if (
          entry.nextAt > now &&
          entry.nextAt < Number.MAX_SAFE_INTEGER &&
          (this.active(entry) || this.manualClosure(entry)) &&
          !this.store.busy(entry.prId)
        ) {
          deadlines.push(entry.nextAt);
        }
      }
      for (const operation of operations) {
        if (
          operation.state === OperationState.Running &&
          operation.requestId !== undefined &&
          operation.nextCheckAt !== undefined &&
          operation.nextCheckAt > now
        ) {
          deadlines.push(operation.nextCheckAt);
        }
      }
      for (const id of readiness) {
        const at = this.store.noticeReadiness(id)?.retryAt;
        if (at !== undefined && at > now) {
          deadlines.push(at);
        }
      }
      return deadlines.length === 0 ? undefined : Math.min(...deadlines);
    });
    this.task.wake();
  }

  wake(): void {
    this.task?.wake();
  }

  checkpointable(): boolean {
    return (
      this.work === undefined &&
      !this.store
        .unfinishedEntries()
        .some(
          (entry) =>
            entry.state === EntryState.Preparing ||
            entry.state === EntryState.Merging ||
            entry.state === EntryState.Uncertain,
        ) &&
      this.store
        .operations()
        .every(
          (operation) =>
            operation.state === OperationState.Succeeded ||
            operation.state === OperationState.Failed,
        )
    );
  }

  async close(): Promise<void> {
    this.task?.close();
    this.abort.abort();
    await this.work;
  }

  command(value: unknown): unknown {
    const input = checked(CommandSchema, value);
    if (this.abort.signal.aborted) {
      throw new Error("Coordinator is stopping");
    }

    return this.dispatch(input);
  }

  private dispatch(input: MergeCommand): unknown {
    switch (input.op) {
      case "auto_merge":
        if (input.inherit === true) {
          return this.store.useDefault(
            input.pr,
            input.actorId,
            input.requestId,
            input.instructions,
          );
        }

        return this.store.autoMerge(
          input.pr,
          input.actorId,
          input.enabled,
          input.requestId,
          input.instructions,
        );
      case "queue":
        return this.store.queue(input.input);
      case "inspect":
        return this.store.inspect(input.id);
      case "references":
        return {
          references: this.store
            .refs()
            .filter(
              (ref) => input.pr === undefined || ref.prId === this.store.tracking.pr(input.pr).id,
            ),
        };
      case "dependencies":
        return {
          dependencies: this.store
            .dependencies()
            .filter(
              (edge) =>
                input.pr === undefined || edge.dependentId === this.store.tracking.pr(input.pr).id,
            ),
        };
      case "confirm": {
        const profile = input.profile === undefined ? undefined : this.profiles[input.profile];
        if (input.profile !== undefined && !profile) {
          throw new Error("Unknown configured preparation profile");
        }

        return this.store.confirm(
          input.pr,
          input.prerequisite,
          input.actorId,
          input.reason,
          input.referenceId,
          profile,
        );
      }
      case "remove":
        return this.store.removeDependency(input.id, input.actorId);
      case "decide":
        return this.store.decide(input.id, input.actorId, input.decision);
      case "policy":
        return this.store.configure(input.pr, input.actorId, input.checks, input.noCi);
      case "ready":
        return this.store.ready(input.pr, input.actorId, input.head);
      case "pause":
        return this.store.control(input.id, ChainState.Paused);
      case "resume":
        return this.store.control(input.id, ChainState.Active);
      case "cancel":
        return this.store.control(input.id, ChainState.Cancelled);
      case "reconcile": {
        const ids = this.store.operations().map((op) => op.id),
          id = resolveId(input.id, ids),
          operation = this.store.operations().find((op) => op.id === id);
        if (!operation || operation.state !== OperationState.Uncertain) {
          throw new Error("Uncertain operation not found");
        }

        this.store.saveOperation({
          ...operation,
          detail: "Reconciliation requested",
          updatedAt: this.now(),
        });
        this.reconcileRequested.add(operation.id);

        return {
          id: operation.id,
          state: operation.state,
          detail: "Reconciliation queued; no operation will be replayed",
        };
      }
    }
  }

  private reconcileRequested = new Set<string>();

  tick(): Promise<void> {
    if (this.work) {
      return this.work;
    }

    if (this.abort.signal.aborted) {
      return Promise.resolve();
    }

    this.work = this.run().finally(() => {
      this.work = undefined;
    });
    return this.work;
  }

  private active(entry: MergeEntry, op?: MergeOperation): boolean {
    const current = this.store.entryById(entry.id);
    const authority = (value: MergeEntry) =>
      fingerprint([
        value.autoMerge,
        value.checks,
        value.noCi,
        value.method,
        value.ready,
        value.preparationHold,
        value.receiptId,
        value.receiptContext,
      ]);
    if (!current || authority(current) !== authority(entry)) {
      return false;
    }

    const pr = this.store.tracking.pr(entry.prId);

    return (
      this.issueGate(pr.url) &&
      !this.abort.signal.aborted &&
      pr.enabled &&
      (entry.autoMerge || entry.receiptId !== undefined) &&
      this.store.chain(entry.chainId).state === ChainState.Active &&
      (op === undefined ||
        ((entry.receiptId === undefined ||
          receiptContext(this.store, pr) === entry.receiptContext) &&
          pr.trackingEpoch === op.epoch &&
          pr.ownerAgentId === op.ownerId &&
          pr.observation?.headSha === op.head &&
          pr.observation.targetBase?.ref === op.baseRef &&
          pr.observation.targetBase.sha === op.baseSha &&
          graphKey(this.store.dependencies(), pr.id) === op.graph))
    );
  }

  private async run(): Promise<void> {
    const revision = this.referenceInputRevision?.();
    if (
      revision === undefined ||
      revision !== this.scannedRevision ||
      [...this.scannedInputs].some(
        ([id, previous]) => this.referenceInputRevision?.(id) !== previous,
      )
    ) {
      const prs = this.store.tracking.prContexts();
      const enabled = prs.filter((pr) => pr.enabled);
      const ids = new Set(enabled.map((pr) => pr.id));
      for (const id of this.scannedInputs.keys()) {
        if (!ids.has(id)) {
          this.scannedInputs.delete(id);
        }
      }
      for (const pr of enabled) {
        const input = this.referenceInputRevision?.(pr.id);
        if (input !== undefined && input === this.scannedInputs.get(pr.id)) {
          continue;
        }

        await setImmediate();
        if (this.abort.signal.aborted) {
          return;
        }

        const observation = this.store.tracking.referenceObservation(pr.id);
        this.store.scan({ ...pr, ...(!observation ? {} : { observation }) }, prs);
        if (input !== undefined) {
          this.scannedInputs.set(pr.id, input);
        }
      }
      this.scannedRevision = revision;
    }

    for (const operation of this.store
      .unfinishedOperations()
      .filter(
        (op) => op.state === OperationState.Uncertain && this.reconcileRequested.has(op.id),
      )) {
      this.reconcileRequested.delete(operation.id);
      await this.reconcile(operation);
    }
    for (const operation of this.store
      .unfinishedOperations()
      .filter(
        (op) =>
          op.state === OperationState.Running &&
          op.requestId !== undefined &&
          (op.nextCheckAt ?? 0) <= this.now(),
      )) {
      await this.pollMerge(operation);
    }
    for (const entry of this.store
      .unfinishedEntries()
      .filter(
        (entry) =>
          !terminal(entry.state) && entry.nextAt <= this.now() && !this.store.busy(entry.prId),
      )) {
      if (await this.reconcileManualClosure(entry)) {
        continue;
      }

      if (!this.active(entry)) {
        continue;
      }

      try {
        await this.advance(entry);
      } catch (error) {
        const fresh = this.store.entryById(entry.id);
        if (!fresh || this.store.busy(entry.prId)) {
          continue;
        }

        if (error instanceof GitHubObservationChangedError) {
          if (!terminal(fresh.state) && this.active(entry)) {
            this.retryInspection(fresh);
          }

          continue;
        }

        const delay =
          error instanceof GitHubRateLimitError
            ? Math.max(this.now() + 60000, error.retryAtMs)
            : this.now() + 60000;
        this.store.state(
          fresh,
          EntryState.Blocked,
          error instanceof Error ? error.message : "Merge evaluation unavailable",
          {
            nextAt: entry.receiptId === undefined ? delay : Number.MAX_SAFE_INTEGER,
          },
        );
      }
    }
    this.store.completeChains();
    await this.receipts.refresh();
  }

  private retryInspection(entry: MergeEntry): void {
    this.store.state(
      entry,
      EntryState.WaitingChecks,
      "GitHub revisions changed during inspection. Retrying automatically.",
      {
        nextAt: this.now() + 60000,
      },
    );
  }

  private manualClosure(entry: MergeEntry) {
    if (
      this.abort.signal.aborted ||
      terminal(entry.state) ||
      entry.autoMerge ||
      entry.receiptId !== undefined ||
      entry.state === EntryState.Uncertain ||
      !entry.ready ||
      this.store.busy(entry.prId)
    ) {
      return undefined;
    }

    const current = this.store.entryById(entry.id);
    if (!current || fingerprint(current) !== fingerprint(entry)) {
      return undefined;
    }

    const pr = this.store.tracking.pr(entry.prId);
    if (
      !pr.enabled ||
      !pr.observation ||
      pr.observation.lifecycle === "open" ||
      this.store.chain(entry.chainId).state !== ChainState.Active
    ) {
      return undefined;
    }

    return { pr, observation: pr.observation, ready: entry.ready };
  }

  private async reconcileManualClosure(entry: MergeEntry): Promise<boolean> {
    const selected = this.manualClosure(entry);
    if (!selected) {
      return false;
    }

    const { pr, observation, ready } = selected;
    const unchanged = () => {
      const current = this.manualClosure(entry);

      return (
        current !== undefined &&
        current.pr.url === pr.url &&
        current.pr.ownerAgentId === pr.ownerAgentId &&
        current.pr.trackingEpoch === pr.trackingEpoch &&
        current.observation.id === observation.id &&
        current.observation.headSha === observation.headSha &&
        current.observation.lifecycle === observation.lifecycle
      );
    };
    if (!unchanged()) {
      return true;
    }

    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(15000)]);
    try {
      // Observing an external outcome does not grant authority to prepare, push or merge.
      const snapshot = !this.provider.readiness
        ? await this.provider.inspect(pr.url, signal)
        : await this.provider.readiness(pr.url, observation, signal);
      if (signal.aborted) {
        throw new Error("External merge inspection cancelled");
      }

      if (!unchanged()) {
        return true;
      }

      const observed = snapshot.observation;
      if (observed.headSha !== observation.headSha || observed.lifecycle === "open") {
        throw new Error("PR changed during external merge inspection");
      }

      checked(Sha, observed.headSha);
      if (observed.lifecycle === "merged") {
        if (snapshot.mergeCommit === undefined) {
          throw new Error("External merge commit is unconfirmed");
        }

        checked(Sha, snapshot.mergeCommit);
        if (observed.headSha === ready.head && pr.ownerAgentId === ready.ownerId) {
          this.store.state(entry, EntryState.Merged, "PR merged externally", {
            mergeCommit: snapshot.mergeCommit,
            nextAt: 0,
          });
        } else {
          this.store.state(
            entry,
            EntryState.Cancelled,
            "PR merged externally outside this assessment; entry cancelled",
            { nextAt: 0 },
          );
        }
      } else if (snapshot.mergeCommit === undefined) {
        this.store.state(
          entry,
          EntryState.Cancelled,
          "PR closed without merging; entry cancelled",
          { nextAt: 0 },
        );
      } else {
        throw new Error("External closure evidence is inconsistent");
      }
    } catch (error) {
      if (!unchanged()) {
        return true;
      }

      if (error instanceof GitHubObservationChangedError) {
        this.retryInspection(entry);
        this.tracking.requestRefresh(pr.id);
        return true;
      }

      this.store.state(
        entry,
        EntryState.Blocked,
        `External merge confirmation unavailable: ${error instanceof Error ? error.message : "Inspection failed"}`,
        {
          nextAt:
            error instanceof GitHubRateLimitError
              ? Math.max(this.now() + 60000, error.retryAtMs)
              : this.now() + 60000,
        },
      );
    }
    return true;
  }

  private async snapshot(
    prId: string,
    signal: AbortSignal = this.abort.signal,
    cached?: import("../tracking/types.js").PRObservation,
    expectedChecks?: readonly string[],
  ): Promise<MergeSnapshot> {
    const pr = this.store.tracking.pr(prId),
      epoch = pr.trackingEpoch;
    const result =
      cached && this.provider.readiness
        ? await this.provider.readiness(pr.url, cached, signal, expectedChecks)
        : await this.provider.inspect(pr.url, signal, expectedChecks);
    if (cached) {
      if (
        result.observation.headSha !== cached.headSha ||
        result.observation.targetBase?.ref !== cached.targetBase?.ref ||
        result.observation.targetBase?.sha !== cached.targetBase?.sha ||
        result.observation.lifecycle !== cached.lifecycle
      ) {
        throw new Error("PR changed during readiness inspection");
      }

      return result;
    }

    this.store.tracking.observe(pr.id, result.observation, this.tracking.config, epoch);
    return result;
  }

  private async advance(entry: MergeEntry): Promise<void> {
    const expectedGraph = graphKey(this.store.dependencies(), entry.prId);
    let pr = this.store.tracking.pr(entry.prId);
    const observation = pr.observation;
    if (
      entry.receiptId !== undefined &&
      (receiptContext(this.store, pr) !== entry.receiptContext ||
        this.store
          .dependencies()
          .some((d) => d.dependentId === pr.id && d.preparation !== undefined))
    ) {
      this.store.state(
        entry,
        EntryState.Blocked,
        "PR or dependency context changed since the merge notice",
        {
          nextAt: Number.MAX_SAFE_INTEGER,
        },
      );
      return;
    }

    if (!observation) {
      this.store.state(entry, EntryState.Waiting, "Waiting for initial tracking evidence", {
        nextAt: this.now() + 60000,
      });
      return;
    }

    if (observation.lifecycle !== "open") {
      const snapshot = await this.snapshot(pr.id);
      if (snapshot.observation.lifecycle === "merged" && snapshot.mergeCommit !== undefined) {
        this.store.state(entry, EntryState.Merged, "PR merged externally", {
          mergeCommit: snapshot.mergeCommit,
        });
      } else {
        this.store.state(entry, EntryState.Blocked, "PR closed without a confirmed merge", {
          nextAt: this.now() + 60000,
        });
      }

      return;
    }

    const dependencies = this.store.dependencies().filter((edge) => edge.dependentId === pr.id);
    const preparations: {
      profile: PreparationProfile;
      commit: string;
      key: string;
    }[] = [];
    for (const dependency of dependencies) {
      const upstream = this.store.tracking.pr(dependency.prerequisiteId);
      if (upstream.observation?.lifecycle !== "merged") {
        this.store.state(
          entry,
          EntryState.Waiting,
          `Waiting for prerequisite ${upstream.url} to merge`,
          {
            nextAt: this.now() + 60000,
          },
        );
        return;
      }

      const snapshot = await this.snapshot(upstream.id);
      if (snapshot.observation.lifecycle !== "merged" || snapshot.mergeCommit === undefined) {
        this.store.state(
          entry,
          EntryState.Blocked,
          `Prerequisite has no confirmed merge commit: ${upstream.url}`,
          {
            nextAt: this.now() + 60000,
          },
        );
        return;
      }

      if (dependency.preparation) {
        preparations.push({
          profile: dependency.preparation,
          commit: snapshot.mergeCommit,
          key: fingerprint([dependency.id, dependency.preparation, snapshot.mergeCommit]),
        });
      }
    }
    if (!this.active(entry)) {
      return;
    }

    const preparation = preparations.find(
      (item) =>
        entry.preparedKey !== fingerprint([item.key, observation.targetBase]) ||
        entry.preparedHead !== observation.headSha,
    );
    if (preparations.length > 1) {
      this.store.state(
        entry,
        EntryState.WaitingOwner,
        "Multiple preparation profiles require an owner-composed recipe",
        { nextAt: this.now() + 60000 },
      );
      return;
    }

    if (preparation) {
      if (entry.preparationHold === true) {
        return;
      }

      const snapshot = await this.snapshot(pr.id);
      if (!this.active(entry)) {
        return;
      }

      const key = fingerprint([preparation.key, snapshot.observation.targetBase]);
      await this.execute(entry, snapshot, expectedGraph, {
        profile: preparation.profile,
        commit: preparation.commit,
        key,
      });
      return;
    }

    if (!readyFor(entry, pr, this.store.dependencies())) {
      const patch: Partial<MergeEntry> = { nextAt: this.now() + 60000 };
      const changed = entry.ready !== undefined;
      if (changed) {
        const fresh = { ...entry };
        delete fresh.ready;
        this.store.saveEntry(fresh);
        entry = fresh;
      }

      this.store.state(entry, EntryState.WaitingOwner, ownerAssessmentRequired, patch);
      return;
    }

    if (entry.state === EntryState.WaitingChecks && entry.nextAt === 0) {
      entry = this.store.state(
        entry,
        EntryState.WaitingChecks,
        "Inspecting current GitHub merge eligibility",
      );
    }

    const checks = this.store.expectedChecks(entry, pr);
    const checkPolicy = fingerprint([...checks].sort());
    if (entry.receiptId !== undefined && fingerprint([...entry.checks].sort()) !== checkPolicy) {
      this.store.state(
        entry,
        EntryState.Blocked,
        "Check policy changed after receipt authorization",
        {
          nextAt: Number.MAX_SAFE_INTEGER,
        },
      );
      return;
    }

    const snapshot = await this.snapshot(pr.id, this.abort.signal, undefined, checks);
    pr = this.store.tracking.pr(pr.id);
    if (!this.active(entry)) {
      return;
    }

    if (!readyFor(entry, pr, this.store.dependencies())) {
      const fresh = { ...entry };
      delete fresh.ready;
      this.store.state(
        fresh,
        EntryState.WaitingOwner,
        "Head, target, ownership, or review feedback changed",
        {
          nextAt: this.now() + 60000,
        },
      );
      return;
    }

    if (fingerprint([...this.store.expectedChecks(entry, pr)].sort()) !== checkPolicy) {
      this.store.state(
        entry,
        EntryState.WaitingChecks,
        "Inferred check policy changed during eligibility inspection",
        {
          nextAt: this.now() + 60000,
        },
      );
      return;
    }

    const gate = checkGate({ ...entry, checks }, snapshot);
    if (gate !== undefined) {
      this.store.state(
        entry,
        entry.receiptId === undefined ? EntryState.WaitingChecks : EntryState.Blocked,
        gate,
        {
          nextAt: entry.receiptId === undefined ? this.now() + 60000 : Number.MAX_SAFE_INTEGER,
        },
      );
      return;
    }

    await this.execute(entry, snapshot, expectedGraph, undefined, checkPolicy);
  }

  private async execute(
    entry: MergeEntry,
    snapshot: MergeSnapshot,
    expectedGraph: string,
    preparation?: { profile: PreparationProfile; commit: string; key: string },
    checkPolicy?: string,
  ): Promise<void> {
    const pr = this.store.tracking.pr(entry.prId),
      target = snapshot.observation.targetBase;
    if (!target) {
      throw new Error("Target branch evidence missing");
    }

    const at = this.now();
    let operation: MergeOperation = {
      id: randomUUID(),
      epoch: pr.trackingEpoch,
      entryId: entry.id,
      prId: pr.id,
      kind: !preparation ? "merge" : "prepare",
      state: OperationState.Planned,
      phase: !preparation ? "merging" : "local",
      head: snapshot.observation.headSha,
      baseRef: target.ref,
      baseSha: target.sha,
      graph: expectedGraph,
      ownerId: pr.ownerAgentId,
      createdAt: at,
      updatedAt: at,
      detail: "Operation planned",
      ...(!preparation
        ? {}
        : {
            preparation: preparation.profile,
            prerequisiteCommit: preparation.commit,
            preparationKey: preparation.key,
          }),
    };
    this.store.transaction(() => {
      if (!this.active(entry, operation)) {
        throw new Error("Merge context changed before operation");
      }

      this.store.saveOperation(operation);
      this.store.state(
        entry,
        !preparation ? EntryState.Merging : EntryState.Preparing,
        !preparation ? "Head-pinned merge in flight" : "Running deterministic preparation",
      );
    });
    try {
      if (!this.active(entry, operation)) {
        throw new Error("Merge chain paused, cancelled, or context changed");
      }

      operation = { ...operation, state: OperationState.Running };
      this.store.saveOperation(operation);
      if (preparation) {
        const head = await this.prepare({
          url: pr.url,
          operation,
          signal: this.abort.signal,
          beforePush: (head, workspace) => {
            if (!this.active(entry, operation)) {
              throw new Error("Merge chain paused, cancelled, or context changed before push");
            }

            operation = {
              ...operation,
              phase: "pushing",
              resultHead: head,
              workspace,
              updatedAt: this.now(),
            };
            this.store.saveOperation(operation);
          },
        });
        operation = {
          ...operation,
          state: OperationState.Succeeded,
          resultHead: head,
          detail: "Preparation confirmed",
          updatedAt: this.now(),
        };
        this.store.saveOperation(operation);
        const fresh = { ...entry };
        delete fresh.ready;
        this.store.state(
          fresh,
          this.store.chain(entry.chainId).state === ChainState.Cancelled
            ? EntryState.Cancelled
            : EntryState.WaitingOwner,
          "Preparation finished; assess the resulting head",
          {
            preparedHead: head,
            preparedKey: preparation.key,
            nextAt: this.now() + 60000,
          },
        );
      } else {
        const result = await this.provider.merge(
          pr.url,
          operation.head,
          entry.method,
          this.abort.signal,
          () => {
            const current = this.store.tracking.pr(pr.id);
            try {
              if (
                this.active(entry, operation) &&
                readyFor(entry, current, this.store.dependencies()) &&
                fingerprint([...this.store.expectedChecks(entry, current)].sort()) === checkPolicy
              ) {
                return;
              }
            } catch {
              // Any unavailable policy evidence revokes authorization before the request is sent.
            }
            throw new EffectNotStarted("Merge context changed before GitHub dispatch");
          },
        );
        if (typeof result !== "string") {
          if (result.state === "pending") {
            this.store.saveOperation({
              ...operation,
              requestId: result.requestId,
              nextCheckAt: this.now() + 60000,
              updatedAt: this.now(),
              detail: "GitHub accepted asynchronous merge",
            });
            return;
          }

          if (result.state === "failed") {
            throw new MergeDeclined(result.reason);
          }

          if (result.state !== "merged") {
            throw new Error(result.reason);
          }
        }

        const sha = typeof result === "string" ? result : result.sha;
        operation = {
          ...operation,
          state: OperationState.Succeeded,
          mergeCommit: sha,
          detail: "GitHub confirmed merge",
          updatedAt: this.now(),
        };
        this.store.saveOperation(operation);
        this.store.state(entry, EntryState.Merged, "GitHub confirmed merge", {
          mergeCommit: sha,
        });
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Operation failed";
      const definite =
        operation.phase === "local" ||
        error instanceof EffectNotStarted ||
        error instanceof MergeDeclined ||
        (error instanceof GitHubHTTPError &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 409) ||
        error instanceof GitHubRateLimitError;
      operation = {
        ...operation,
        state: definite ? OperationState.Failed : OperationState.Uncertain,
        detail: detail.slice(0, 2000),
        updatedAt: this.now(),
      };
      this.store.saveOperation(operation);
      const fresh = { ...entry };
      delete fresh.ready;
      this.store.state(
        fresh,
        definite
          ? this.store.chain(entry.chainId).state === ChainState.Cancelled
            ? EntryState.Cancelled
            : EntryState.WaitingOwner
          : EntryState.Uncertain,
        detail,
        {
          nextAt: this.now() + 60000,
          ...(operation.kind === "prepare" && definite ? { preparationHold: true } : {}),
        },
      );
    }
  }

  private async pollMerge(operation: MergeOperation): Promise<void> {
    if (operation.requestId === undefined || !this.provider.result) {
      return;
    }

    const entry = this.store.entries().find((value) => value.id === operation.entryId);
    if (!entry) {
      return;
    }

    try {
      const result = await this.provider.result(
        this.store.tracking.pr(operation.prId).url,
        operation.requestId,
        this.abort.signal,
      );
      if (result.state === "pending") {
        this.store.saveOperation({
          ...operation,
          nextCheckAt: this.now() + 60000,
          updatedAt: this.now(),
        });
        return;
      }

      if (result.state === "merged") {
        this.store.transaction(() => {
          this.store.saveOperation({
            ...operation,
            state: OperationState.Succeeded,
            mergeCommit: result.sha,
            updatedAt: this.now(),
            detail: "GitHub confirmed asynchronous merge",
          });
          this.store.state(entry, EntryState.Merged, "GitHub confirmed merge", {
            mergeCommit: result.sha,
          });
        });
        return;
      }

      const uncertain = result.state === "enqueued";
      this.store.saveOperation({
        ...operation,
        state: uncertain ? OperationState.Uncertain : OperationState.Failed,
        detail: result.reason.slice(0, 2000),
        updatedAt: this.now(),
      });
      const fresh = { ...entry };
      delete fresh.ready;
      this.store.state(
        fresh,
        uncertain
          ? EntryState.Uncertain
          : this.store.chain(entry.chainId).state === ChainState.Cancelled
            ? EntryState.Cancelled
            : EntryState.WaitingOwner,
        result.reason,
        { nextAt: this.now() + 60000 },
      );
    } catch (error) {
      const missing = error instanceof GitHubHTTPError && error.status === 404;
      this.store.saveOperation({
        ...operation,
        state: missing ? OperationState.Uncertain : OperationState.Running,
        detail: error instanceof Error ? error.message.slice(0, 2000) : "Merge result unavailable",
        nextCheckAt:
          error instanceof GitHubRateLimitError
            ? Math.max(this.now() + 60000, error.retryAtMs)
            : this.now() + 60000,
        updatedAt: this.now(),
      });
      if (missing) {
        this.store.state(
          entry,
          EntryState.Uncertain,
          "Asynchronous merge result expired; reconcile the remote PR before proceeding",
        );
      }
    }
  }

  private async reconcile(operation: MergeOperation): Promise<void> {
    const entry = this.store.entries().find((entry) => entry.id === operation.entryId);
    if (!entry) {
      return;
    }

    try {
      const snapshot = await this.snapshot(operation.prId);
      if (
        operation.kind === "merge" &&
        snapshot.observation.lifecycle === "merged" &&
        snapshot.mergeCommit !== undefined
      ) {
        this.store.saveOperation({
          ...operation,
          state: OperationState.Succeeded,
          mergeCommit: snapshot.mergeCommit,
          updatedAt: this.now(),
          detail: "PR now merged; original merge attribution remains uncertain",
        });
        this.store.state(
          entry,
          EntryState.Merged,
          "Merged state confirmed after uncertain attempt",
          {
            mergeCommit: snapshot.mergeCommit,
          },
        );
      } else if (
        operation.kind === "prepare" &&
        operation.resultHead !== undefined &&
        snapshot.observation.headSha === operation.resultHead
      ) {
        this.store.saveOperation({
          ...operation,
          state: OperationState.Succeeded,
          updatedAt: this.now(),
          detail: "Prepared head confirmed on GitHub",
        });
        const fresh = { ...entry };
        delete fresh.ready;
        this.store.state(
          fresh,
          this.store.chain(entry.chainId).state === ChainState.Cancelled
            ? EntryState.Cancelled
            : EntryState.WaitingOwner,
          "Prepared head confirmed; owner readiness required",
          {
            preparedHead: operation.resultHead,
            ...(operation.preparationKey === undefined
              ? {}
              : { preparedKey: operation.preparationKey }),
            nextAt: this.now() + 60000,
          },
        );
      } else {
        this.store.state(
          entry,
          EntryState.Uncertain,
          "Remote outcome remains inconclusive; operation will not be replayed",
          { nextAt: this.now() + 60000 },
        );
      }
    } catch (error) {
      this.store.state(
        entry,
        EntryState.Uncertain,
        error instanceof Error ? error.message : "Reconciliation unavailable",
        { nextAt: this.now() + 60000 },
      );
    }
  }
}
