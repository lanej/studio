import { guidanceBinding } from "./guidance.ts";
import { Database } from "bun:sqlite";
import { isDeepStrictEqual } from "node:util";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { knownTaskStatus, TaskStatus, type Task, type TaskReview } from "../tasks/contracts.ts";
import { stateDirectory } from "../config/state.ts";
import { defaultVerificationTimeoutMs, selection } from "../config.ts";
import { verificationSchema } from "./verification-contract.ts";
import { beadSchema, owner } from "../tasks/service-contracts.ts";
import { sha } from "./delivery-record.ts";
import {
  worktreeReservation,
  worktreeAllocation,
} from "../vendor/task-runtime/worktree-contracts.ts";
import { ExecutionPhase } from "./phase.ts";
import { initializeUsage, readUsageSnapshot, recordUsage, type UsageSnapshot } from "./usage.ts";
import { attendanceSchema, RuntimeObservation } from "./observation.ts";
import {
  storedHandoffIntentSchema,
  type HandoffIntent,
  type RetainedHandoffIntent,
} from "./handoff-model.ts";
import {
  executionProfileFields,
  interactiveTargetSchema,
  projectSchema,
  storedProjectSchema,
  type RuntimeProject,
} from "./target.ts";

export { ExecutionPhase } from "./phase.ts";

export enum VerificationPhase {
  Launching = "launching",
  Running = "running",
  Complete = "complete",
}

export const operatorDecisionSchema = z.object({
  id: z.uuid(),
  question: z.string().trim().min(1).max(2000),
  at: z.string(),
  binding: z.object({
    project: z.uuid(),
    bead: z.string().min(1),
    revision: z.string().min(1),
    launchToken: z.uuid(),
    contract: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
  answer: z
    .object({
      text: z.string().min(1).max(4000),
      at: z.string(),
      by: z.literal("lead").optional(),
      evidence: z.string().min(1).max(2000).optional(),
    })
    .optional(),
  appliedHead: z.string().optional(),
});

export type OperatorDecision = z.infer<typeof operatorDecisionSchema>;

export const executionSchema = z.object({
  guidance: guidanceBinding.optional(),
  id: z.uuid(),
  project: z.uuid(),
  ...executionProfileFields,
  controller: selection.optional(),
  phase: z.enum(ExecutionPhase),
  beadDeletionPending: z.literal(true).optional(),
  beadDeletionOwner: z
    .object({ id: z.uuid(), pid: z.number().int().positive(), started: z.string() })
    .optional(),
  bead: beadSchema.optional(),
  revision: z.string().optional(),
  reservation: worktreeReservation.optional(),
  checkout: worktreeAllocation.optional(),
  resultRef: z
    .string()
    .regex(/^refs\/studio\/(?:graphs|results|projects)\/[a-zA-Z0-9-]+$/u)
    .optional(),
  integration: z.string().optional(),
  integrationReview: z.string().optional(),
  integrationExpected: z.string().optional(),
  base: z.string().optional(),
  publicationBase: z
    .object({
      remote: sha,
      prerequisites: z.array(z.object({ id: z.uuid(), before: sha, after: sha, commit: sha })),
    })
    .optional(),
  head: z.string().optional(),
  pid: z.number().int().positive().optional(),
  started: z.string().optional(),
  launchToken: z.uuid().optional(),
  launchSettled: z.boolean().default(false),
  attendance: attendanceSchema.optional(),
  interactive: interactiveTargetSchema.optional(),
  hostTerminal: interactiveTargetSchema.optional(),
  pane: z.number().int().nonnegative().optional(),
  workerSessionFile: z.string().optional(),
  recoveries: z.number().int().nonnegative().default(0),
  leadRetry: z.object({ evidence: z.string().min(1).max(2000), at: z.string() }).optional(),
  controllerSession: z.string().optional(),
  controllerSessionFile: z.string().optional(),
  readyNotice: z.object({ id: z.string(), head: z.string() }).optional(),
  manualMergeApproval: z
    .object({
      head: z.string(),
      notice: z.string(),
      pr: z.string(),
      agent: z.string(),
      actor: z.string(),
      at: z.string(),
    })
    .optional(),
  worker: selection.optional(),
  reviewer: selection.optional(),
  sessions: z.array(z.string()).default([]),
  owns: z.array(z.string()).default([]),
  check: z.array(z.string()).default([]),
  verifier: z
    .object({
      phase: z.enum(VerificationPhase),
      pid: z.number().int().positive().optional(),
      started: z.string().optional(),
      childPid: z.number().int().positive().optional(),
      childStarted: z.string().optional(),
    })
    .optional(),
  verification: verificationSchema.optional(),
  operatorDecisions: z.array(operatorDecisionSchema).max(8).optional(),
  summary: z.string().default(""),
  review: z.string().optional(),
  reviewFinding: z.string().optional(),
  reviewFeedback: z.array(z.string()).optional(),
  publication: z.string().optional(),
  pr: z.string().optional(),
  agent: z.string().optional(),
  url: z.string().optional(),
  events: z.array(z.string()).default([]),
  mergeReceipt: z.string().optional(),
  merged: z.string().optional(),
  heartbeatAt: z.number().default(0),
  message: z.string(),
});

export type Execution = z.infer<typeof executionSchema>;

export const latestDecision = (
  record: Pick<Execution, "operatorDecisions">,
): OperatorDecision | undefined => record.operatorDecisions?.at(-1);

export function pendingDecision(
  record: Pick<Execution, "operatorDecisions">,
): OperatorDecision | undefined {
  const latest = latestDecision(record);
  return !latest?.answer ? latest : undefined;
}

export const hasUnappliedAnswer = (record: Execution): boolean =>
  record.operatorDecisions?.some(
    (decision) => decision.answer !== undefined && decision.appliedHead === undefined,
  ) === true;
export const mergeOverrideSchema = z.object({
  enabled: z.boolean(),
  actor: z.string(),
  reason: z.string().min(1),
  at: z.string(),
});

export type MergeOverride = z.infer<typeof mergeOverrideSchema>;

export const supervisorSchema = z.object({
  id: z.uuid(),
  pid: z.number().int().positive(),
  started: z.string(),
  stop: z.boolean().default(false),
  interactiveDispatch: z.literal(true).optional(),
  workerSession: z.string().min(1).optional(),
});

export type Supervisor = z.infer<typeof supervisorSchema>;

export const allocationOwnerSchema = z.object({
  id: z.uuid(),
  attempt: z.uuid(),
  pid: z.number().int().positive(),
  started: z.string(),
});

export type AllocationOwner = z.infer<typeof allocationOwnerSchema>;

/** Match the local review to the task's current Beads owner on each inspection. */
export function activeTaskReviews(
  project: string | undefined,
  tasks: readonly Task[],
  directory = stateDirectory(),
): Map<string, TaskReview> {
  const result = new Map<string, TaskReview>();
  const path = join(directory, "runtime.sqlite");
  if (project === undefined || !existsSync(path)) {
    return result;
  }

  const db = new Database(path, { readonly: true });
  try {
    const attempt = db.query("SELECT record FROM records WHERE kind='attempt' AND id=?");
    const ownerPrefix = owner("");
    for (const task of tasks) {
      const assignee = task.assignee;
      if (
        knownTaskStatus(task.status) !== TaskStatus.InProgress ||
        assignee === undefined ||
        !assignee.startsWith(ownerPrefix)
      ) {
        continue;
      }

      const row = attempt.get(assignee.slice(ownerPrefix.length));
      if (row === null) {
        continue;
      }

      const { record } = z.object({ record: z.string() }).parse(row);
      const current = executionSchema.parse(JSON.parse(record));
      if (current.project !== project || current.bead?.id !== task.id) {
        continue;
      }

      const inReview = current.phase === ExecutionPhase.Reviewing;
      if (
        inReview ||
        (current.reviewFinding !== undefined &&
          [ExecutionPhase.Running, ExecutionPhase.Parked, ExecutionPhase.Waiting].includes(
            current.phase,
          ))
      ) {
        result.set(task.id, { finding: current.reviewFinding });
      }
    }
    return result;
  } finally {
    db.close();
  }
}

/** Durable intents and receipts only. Beads owns task state and dependency readiness. */
export class ExecutionStore {
  private readonly db: Database;
  readonly observation: RuntimeObservation;
  constructor(
    readonly directory = stateDirectory(),
    readOnly = false,
  ) {
    if (!readOnly) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }

    this.db = new Database(
      join(directory, "runtime.sqlite"),
      readOnly ? { readonly: true } : { create: true },
    );
    this.observation = new RuntimeObservation(this.db);
    this.db.run("PRAGMA busy_timeout=5000");
    if (readOnly) {
      return;
    }

    this.db.run(
      "CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL,id TEXT NOT NULL,record TEXT NOT NULL,PRIMARY KEY(kind,id))",
    );
    this.db.run(
      "CREATE TABLE IF NOT EXISTS journal (sequence INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,id TEXT NOT NULL,record TEXT NOT NULL)",
    );
    initializeUsage(this.db);
    this.observation.initialize();
  }
  recordUsage(time: number, total: number, output: number): void {
    recordUsage(this.db, time, total, output);
  }
  readUsage(time: number): UsageSnapshot["usage"] {
    return this.readUsageSnapshot(time).usage;
  }
  readUsageSnapshot(time: number): UsageSnapshot {
    return readUsageSnapshot(this.db, time);
  }
  close(): void {
    this.db.close();
  }
  transaction<T>(operation: () => T): T {
    this.db.run("BEGIN IMMEDIATE");
    try {
      const value = operation();
      this.db.run("COMMIT");
      return value;
    } catch (error) {
      this.db.run("ROLLBACK");
      throw error;
    }
  }
  private read(kind: string, id: string): unknown {
    const result = this.db.query("SELECT record FROM records WHERE kind=? AND id=?").get(kind, id);

    return result === null
      ? undefined
      : JSON.parse(z.object({ record: z.string() }).parse(result).record);
  }
  private rows(kind: string): unknown[] {
    return this.db
      .query("SELECT record FROM records WHERE kind=? ORDER BY rowid")
      .all(kind)
      .map((row) => {
        const value: unknown = JSON.parse(z.object({ record: z.string() }).parse(row).record);
        return value;
      });
  }
  private save(kind: string, id: string, record: unknown): void {
    this.db
      .query(
        "INSERT INTO records VALUES (?,?,?) ON CONFLICT(kind,id) DO UPDATE SET record=excluded.record",
      )
      .run(kind, id, JSON.stringify(record));
  }
  projects(): RuntimeProject[] {
    return this.rows("project").map((row) => storedProjectSchema.parse(row));
  }
  project(id: string): RuntimeProject {
    return storedProjectSchema.parse(this.read("project", id));
  }
  validateEnrollment(input: RuntimeProject): RuntimeProject {
    const project = { ...input, root: realpathSync(input.root) };
    const current = this.projects().find(
      (item) => item.id === project.id || item.root === project.root,
    );
    if (current && (current.root !== project.root || current.id !== project.id)) {
      throw new Error("Project identity is already enrolled with a different repository");
    }

    if (current && "claimLabel" in current && current.claimLabel !== undefined) {
      throw new Error(
        "Legacy project has a retained claim label; reconcile its claim scope before reenrollment",
      );
    }

    if (
      current &&
      !isDeepStrictEqual(
        {
          ...current,
          merge: undefined,
          verificationTimeoutMs: current.verificationTimeoutMs ?? defaultVerificationTimeoutMs,
        },
        {
          ...project,
          merge: undefined,
          verificationTimeoutMs: project.verificationTimeoutMs ?? defaultVerificationTimeoutMs,
        },
      ) &&
      this.attempts().some(
        (row) =>
          row.project === current.id &&
          ![ExecutionPhase.Complete, ExecutionPhase.Retired].includes(row.phase),
      )
    ) {
      throw new Error(
        "Retained attempts pin this project's authority; reconcile them before reenrollment with changed settings",
      );
    }

    return projectSchema.parse(project);
  }
  enroll(input: RuntimeProject): void {
    this.transaction(() => {
      const project = this.validateEnrollment(input);
      this.save("project", project.id, project);
    });
  }
  attempts(): Execution[] {
    return this.rows("attempt").map((row) => executionSchema.parse(row));
  }
  statusAttemptCounts(): { total: number; queued: number } {
    return (
      this.db
        .query<{ total: number; queued: number }, [ExecutionPhase]>(
          `SELECT count(*) AS total, count(*) FILTER (WHERE json_extract(record, '$.phase')=?) AS queued
         FROM records WHERE kind='attempt'`,
        )
        .get(ExecutionPhase.Queued) ?? { total: 0, queued: 0 }
    );
  }
  liveStatusAttempts() {
    return this.db
      .query<
        {
          id: string;
          phase: ExecutionPhase.Running | ExecutionPhase.Reviewing;
          pid: number;
          started: string;
        },
        [ExecutionPhase, ExecutionPhase]
      >(
        `SELECT id, json_extract(record, '$.phase') AS phase, json_extract(record, '$.pid') AS pid,
                json_extract(record, '$.started') AS started
         FROM records WHERE kind='attempt' AND phase IN (?,?) AND pid IS NOT NULL AND started IS NOT NULL
         ORDER BY rowid`,
      )
      .all(ExecutionPhase.Running, ExecutionPhase.Reviewing);
  }
  dashboardAttempts(limit: number, maxRecordBytes: number): Execution[] {
    return this.db
      .query<
        { record: string },
        [number, ExecutionPhase, ExecutionPhase, ExecutionPhase, ExecutionPhase, number]
      >(
        `SELECT record FROM (
           SELECT rowid, record FROM records WHERE kind='attempt' AND length(CAST(record AS BLOB))<=?
           ORDER BY CASE
             WHEN json_extract(record, '$.phase') IN (?,?) THEN 0
             WHEN json_extract(record, '$.phase') IN (?,?) THEN 2
             ELSE 1 END, rowid DESC LIMIT ?
         ) ORDER BY rowid`,
      )
      .all(
        maxRecordBytes,
        ExecutionPhase.Running,
        ExecutionPhase.Reviewing,
        ExecutionPhase.Complete,
        ExecutionPhase.Retired,
        limit,
      )
      .map(({ record }) => executionSchema.parse(JSON.parse(record)));
  }
  attempt(id: string): Execution {
    return executionSchema.parse(this.read("attempt", id));
  }
  forgetEmpty(id: string): void {
    this.db.query("DELETE FROM records WHERE kind='attempt' AND id=?").run(id);
  }
  saveAttempt(record: Execution): void {
    this.save("attempt", record.id, executionSchema.parse(record));
  }
  change(id: string, update: (record: Execution) => void): Execution {
    return this.transaction(() => {
      const record = this.attempt(id);
      update(record);
      this.saveAttempt(record);
      return record;
    });
  }
  reserveInference(id: string, limit: number, update: (record: Execution) => void): boolean {
    return this.transaction(() => {
      const holders = this.attempts().filter(
        (row) =>
          row.id !== id &&
          row.launchToken !== undefined &&
          !row.launchSettled &&
          ![
            ExecutionPhase.Delivery,
            ExecutionPhase.Waiting,
            ExecutionPhase.Complete,
            ExecutionPhase.Retired,
            ExecutionPhase.Parked,
          ].includes(row.phase),
      );
      if (holders.length >= limit) {
        return false;
      }

      const row = this.attempt(id);
      update(row);
      this.saveAttempt(row);
      return true;
    });
  }
  supervisor(): Supervisor | undefined {
    return supervisorSchema.optional().parse(this.read("supervisor", "owner"));
  }
  setSupervisor(record: Supervisor): void {
    this.save("supervisor", "owner", supervisorSchema.parse(record));
  }
  allocationOwner(): AllocationOwner | undefined {
    return allocationOwnerSchema.optional().parse(this.read("allocation", "owner"));
  }
  reserveAllocation(owner: AllocationOwner, expected: string | undefined): boolean {
    return this.transaction(() => {
      if (this.allocationOwner()?.id !== expected) {
        return false;
      }

      this.save("allocation", "owner", allocationOwnerSchema.parse(owner));
      return true;
    });
  }
  releaseAllocation(id: string): void {
    this.transaction(() => {
      if (this.allocationOwner()?.id === id) {
        this.db.query("DELETE FROM records WHERE kind='allocation' AND id='owner'").run();
      }
    });
  }
  override(project: string): MergeOverride | undefined {
    return mergeOverrideSchema.optional().parse(this.read("merge", project));
  }
  setOverride(
    project: string,
    override: MergeOverride | undefined,
    audit?: { actor: string; reason: string },
  ): void {
    if (!override && (!audit || audit.reason.trim().length === 0)) {
      throw new Error("Record who cleared the project override and why");
    }

    this.transaction(() => {
      this.db.query("INSERT INTO journal(kind,id,record) VALUES (?,?,?)").run(
        "merge",
        project,
        JSON.stringify({
          override: override ?? null,
          actor: override?.actor ?? audit?.actor,
          reason: override?.reason ?? audit?.reason,
          at: new Date().toISOString(),
        }),
      );
      if (!override) {
        this.db.query("DELETE FROM records WHERE kind='merge' AND id=?").run(project);
      } else {
        this.save("merge", project, mergeOverrideSchema.parse(override));
      }
    });
  }
  guidanceImport(key: string): unknown {
    return this.read("guidance-import", key);
  }
  saveGuidanceImport(key: string, documents: unknown): void {
    this.save("guidance-import", key, documents);
  }
  recordGuidance(id: string, receipt: unknown): void {
    this.db
      .query("INSERT INTO journal(kind,id,record) VALUES ('guidance',?,?)")
      .run(id, JSON.stringify(receipt));
  }
  guidance(id: string) {
    return guidanceBinding.optional().parse(this.read("guidance", id));
  }
  saveGuidance(id: string, binding: NonNullable<Execution["guidance"]>): void {
    this.transaction(() => {
      const prior = this.guidance(id);
      if (prior && !isDeepStrictEqual(prior, binding)) {
        throw new Error("This work already has a different guidance binding");
      }

      this.save("guidance", id, binding);
    });
  }
  intent(id: string): HandoffIntent | undefined {
    return storedHandoffIntentSchema.optional().parse(this.read("handoff", id));
  }
  taskHandoffIntent(project: string, bead: string): RetainedHandoffIntent | undefined {
    const rows = this.db
      .query(
        "SELECT id, record FROM records WHERE kind='handoff' AND (json_extract(record,'$.project') IS NULL OR json_extract(record,'$.project')=?) AND EXISTS (SELECT 1 FROM json_each(record,'$.ids') WHERE key!='root' AND value=?)",
      )
      .all(project, bead);
    if (rows.length > 1) {
      throw new Error("Multiple handoff receipts identify this bead");
    }

    const row = rows[0];
    if (row === undefined) {
      return undefined;
    }

    const { id, record } = z.object({ id: z.uuid(), record: z.string() }).parse(row);
    return { id, ...storedHandoffIntentSchema.parse(JSON.parse(record)) };
  }
  saveIntent(id: string, value: HandoffIntent): void {
    this.save("handoff", id, value);
  }
}

/** An intentional no-command receipt records completion, not an independent review verdict. */
export function completedWithoutExecutable(attempt: Execution): boolean {
  return (
    attempt.check.length === 0 &&
    attempt.verification?.check.length === 0 &&
    attempt.verification.exitCode === null &&
    attempt.verifier?.phase === VerificationPhase.Complete
  );
}

export function acceptedVerification(attempt: Execution): boolean {
  const verification = attempt.verification;

  return (
    verification !== undefined &&
    attempt.verifier?.phase === VerificationPhase.Complete &&
    isDeepStrictEqual(verification.check, attempt.check) &&
    (attempt.check.length === 0 ? completedWithoutExecutable(attempt) : verification.exitCode === 0)
  );
}

export const unsettled = (record: Execution): boolean =>
  ![ExecutionPhase.Complete, ExecutionPhase.Parked, ExecutionPhase.Retired].includes(record.phase);
