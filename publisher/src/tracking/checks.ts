import { checkOutputExcerpt } from "./excerpts.js";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { CheckObservation, ObservationPart, PRObservation, Blocker } from "./types.js";

export enum CheckWatchState {
  Waiting = "waiting",
  Completed = "completed",
  Superseded = "superseded",
  Cancelled = "cancelled",
  Expired = "expired",
}

export interface CheckReconciliationContext {
  forHead?: (headSha: string) => CheckReconciliationContext;
  checks: readonly CheckObservation[];
  after?: string;
  selected?: (id: string) => void;
}

export interface CheckWatch {
  id: string;
  prId: string;
  headSha: string;
  generation: number;
  state: CheckWatchState;
  evidence: ObservationPart<CheckObservation[]>;
  createdAt: number;
  updatedAt: number;
  replacementHeadSha?: string;
}

const failedConclusions = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "action_required",
  "startup_failure",
  "stale",
  "error",
]);

export function failedCheckConclusion(conclusion: string): boolean {
  return failedConclusions.has(conclusion);
}

const terminal = new Set(["success", "neutral", "skipped", ...failedConclusions]);
export const successfulCheck = (check: CheckObservation): boolean =>
  ["success", "neutral", "skipped"].includes(check.conclusion);

export function checkEvidence(observation: PRObservation): ObservationPart<CheckObservation[]> {
  const parts = [observation.checks, observation.workflows];
  const entries = parts
    .flatMap((part) => (!part || part.state === "unavailable" ? [] : part.value))
    .filter((check) => check.headSha === observation.headSha);
  const current = new Map<string, CheckObservation>();
  for (const check of entries) {
    const key = check.id.startsWith("status:") ? check.key : check.id;
    const previous = current.get(key);
    if (!previous || check.at > previous.at) {
      current.set(key, check);
    }
  }
  const value = [...current.values()]
    .filter((check) => !entries.some((candidate) => checkReplaces(check, candidate)))
    .sort((left, right) => left.id.localeCompare(right.id));

  return parts.every((part) => part?.state === "complete")
    ? { state: "complete", value }
    : {
        state: "partial",
        value,
        reason: `Checks: ${observation.checks.state}; workflows: ${observation.workflows?.state ?? "unknown"}. Waiting for complete coverage.`,
      };
}

export function executionFinished(check: CheckObservation): boolean {
  return (
    terminal.has(check.conclusion) &&
    (check.id.startsWith("status:")
      ? ["success", "failure", "error"].includes(check.status)
      : check.status === "completed")
  );
}

export function checksFinished(evidence: ObservationPart<CheckObservation[]>): boolean {
  return (
    evidence.state === "complete" &&
    evidence.value.length > 0 &&
    evidence.value.every(executionFinished)
  );
}

export function checkReplaces(previous: CheckObservation, candidate: CheckObservation): boolean {
  if (candidate.headSha !== previous.headSha) {
    return false;
  }

  const workflow = /^workflow:([1-9][0-9]*):([1-9][0-9]*)$/.exec(candidate.id);
  if (
    previous.id.startsWith("run:") &&
    previous.workflowRunId !== undefined &&
    previous.workflowRunAttempt !== undefined &&
    Number.isSafeInteger(previous.workflowRunId) &&
    previous.workflowRunId > 0 &&
    Number.isSafeInteger(previous.workflowRunAttempt) &&
    previous.workflowRunAttempt > 0 &&
    workflow !== null
  ) {
    return (
      BigInt(workflow[1] ?? "0") === BigInt(previous.workflowRunId) &&
      BigInt(workflow[2] ?? "0") > BigInt(previous.workflowRunAttempt)
    );
  }

  if (candidate.key !== previous.key) {
    return false;
  }

  if (previous.id.startsWith("status:") && candidate.id.startsWith("status:")) {
    if (candidate.at > previous.at) {
      return true;
    }

    const oldId = /^status:(\d+)$/.exec(previous.id)?.[1],
      newId = /^status:(\d+)$/.exec(candidate.id)?.[1];

    return (
      candidate.at === previous.at &&
      oldId !== undefined &&
      newId !== undefined &&
      BigInt(newId) > BigInt(oldId)
    );
  }

  const oldAttempt = /^workflow:\d+:(\d+)$/.exec(previous.id)?.[1],
    newAttempt = /^workflow:\d+:(\d+)$/.exec(candidate.id)?.[1];

  return (
    oldAttempt !== undefined && newAttempt !== undefined && BigInt(newAttempt) > BigInt(oldAttempt)
  );
}

function retainEvidence(
  previous: ObservationPart<CheckObservation[]>,
  current: ObservationPart<CheckObservation[]>,
): ObservationPart<CheckObservation[]> {
  if (previous.state === "unavailable") {
    return current;
  }

  const observed = current.state === "unavailable" ? [] : current.value;
  const missing = previous.value.filter(
    (check) =>
      !observed.some((candidate) => candidate.id === check.id || checkReplaces(check, candidate)),
  );
  if (missing.length === 0) {
    return current;
  }

  const value = [...observed, ...missing].sort((left, right) => left.id.localeCompare(right.id));
  if (missing.every(executionFinished) && current.state === "complete") {
    return { state: "complete", value };
  }

  return {
    state: "partial",
    value,
    reason: "Waiting for complete terminal evidence for previously observed executions",
  };
}

export function checkResultPreview(result: Extract<Blocker, { kind: "check_results" }>) {
  const checks: CheckObservation[] = [];
  let size = 0;
  for (const check of result.checks) {
    const length = JSON.stringify(check).length;
    if (size + length > 24576) {
      continue;
    }

    checks.push(check);
    size += length;
  }

  return {
    ...result,
    checks,
    totalChecks: result.checks.length,
    omittedChecks: result.checks.length - checks.length,
    fullEvidence: "Use the supplied inspect argv for the complete immutable result snapshot",
  };
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function string(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Invalid check evidence text");
  }

  return value;
}

function integer(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Invalid check evidence integer");
  }

  return value;
}

export function checkDurationMs(run: Record<string, unknown>): number | undefined {
  const start = run["started_at"];
  const end = run["completed_at"];
  if (run["status"] !== "completed" || typeof start !== "string" || typeof end !== "string") {
    return undefined;
  }

  const elapsed = Date.parse(end) - Date.parse(start);
  return Number.isSafeInteger(elapsed) && elapsed >= 0 ? elapsed : undefined;
}

export function workflowObservation(value: unknown): CheckObservation {
  if (!object(value)) {
    throw new Error("Invalid workflow run");
  }

  const id = integer(value["id"]),
    attempt = integer(value["run_attempt"] ?? 1);
  const at = Date.parse(string(value["run_started_at"] ?? value["created_at"] ?? ""));

  return {
    id: `workflow:${String(id)}:${String(attempt)}`,
    key: `workflow:${String(id)}`,
    ...(typeof value["run_number"] === "number" && Number.isSafeInteger(value["run_number"])
      ? { runNumber: value["run_number"] }
      : {}),
    ...(typeof value["workflow_id"] === "number" && Number.isSafeInteger(value["workflow_id"])
      ? { workflowId: value["workflow_id"] }
      : {}),
    ...(typeof value["check_suite_id"] === "number" && Number.isSafeInteger(value["check_suite_id"])
      ? { suiteId: value["check_suite_id"] }
      : {}),
    ...(typeof value["event"] === "string" ? { event: value["event"] } : {}),
    name: string(value["name"]),
    headSha: string(value["head_sha"]),
    status: string(value["status"]),
    conclusion: string(value["conclusion"] ?? ""),
    at: Number.isNaN(at) ? 0 : at,
    url: string(value["html_url"]),
  };
}

export function storedCheckEvidence(
  value: unknown,
): ObservationPart<CheckObservation[]> | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }

  const raw: unknown = typeof value === "string" ? JSON.parse(value) : value;
  if (!object(raw)) {
    throw new Error("Invalid stored check evidence");
  }

  if (raw["state"] === "unavailable") {
    return { state: "unavailable", reason: string(raw["reason"]) };
  }

  if ((raw["state"] !== "complete" && raw["state"] !== "partial") || !Array.isArray(raw["value"])) {
    throw new Error("Invalid stored check coverage");
  }

  const entries: unknown[] = raw["value"];
  const checks = entries.map((entry): CheckObservation => {
    if (!object(entry)) {
      throw new Error("Invalid stored check");
    }

    const run = entry["workflowRunId"],
      attempt = entry["workflowRunAttempt"];
    if (
      (run === undefined) !== (attempt === undefined) ||
      (run !== undefined && (integer(run) < 1 || integer(attempt) < 1))
    ) {
      throw new Error("Invalid check execution lineage");
    }

    return {
      ...(run === undefined
        ? {}
        : {
            workflowRunId: integer(run),
            workflowRunAttempt: integer(attempt),
          }),
      id: string(entry["id"]),
      key: string(entry["key"]),
      ...(entry["suiteId"] === undefined ? {} : { suiteId: integer(entry["suiteId"]) }),
      ...(entry["runNumber"] === undefined ? {} : { runNumber: integer(entry["runNumber"]) }),
      ...(entry["workflowId"] === undefined ? {} : { workflowId: integer(entry["workflowId"]) }),
      ...(entry["event"] === undefined ? {} : { event: string(entry["event"]) }),
      ...(entry["errorOutput"] === undefined ? {} : { errorOutput: string(entry["errorOutput"]) }),
      ...(entry["durationMs"] === undefined ? {} : { durationMs: integer(entry["durationMs"]) }),
      name: string(entry["name"]),
      headSha: string(entry["headSha"]),
      status: string(entry["status"]),
      conclusion: string(entry["conclusion"]),
      at: integer(entry["at"]),
      url: string(entry["url"]),
    };
  });

  return raw["state"] === "complete"
    ? { state: "complete", value: checks }
    : { state: "partial", value: checks, reason: string(raw["reason"]) };
}

export class CheckWatches {
  constructor(
    private db: DatabaseSync,
    private now: () => number,
  ) {}

  hasWaiting(prId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM check_watches WHERE pr_id=? AND state='waiting' LIMIT 1")
        .get(prId) !== undefined
    );
  }

  list(prId?: string): CheckWatch[] {
    return this.db
      .prepare("SELECT * FROM check_watches WHERE (? IS NULL OR pr_id=?) ORDER BY rowid")
      .all(prId ?? null, prId ?? null)
      .map((row) => {
        const state = Object.values(CheckWatchState).find((state) => state === row["state"]);
        const evidence = storedCheckEvidence(row["evidence_json"]);
        if (state === undefined || !evidence) {
          throw new Error("Invalid stored check watch");
        }

        return {
          id: string(row["id"]),
          prId: string(row["pr_id"]),
          headSha: string(row["head_sha"]),
          generation: integer(row["generation"]),
          state,
          evidence,
          createdAt: integer(row["created_at_ms"]),
          updatedAt: integer(row["updated_at_ms"]),
          ...(row["replacement_head_sha"] === null
            ? {}
            : { replacementHeadSha: string(row["replacement_head_sha"]) }),
        };
      });
  }

  reconciliationChecks(
    prId: string,
    observation?: PRObservation | string,
  ): CheckReconciliationContext {
    if (observation === undefined) {
      return {
        checks: [],
        forHead: (headSha) => this.reconciliationChecks(prId, headSha),
      };
    }

    const headSha = typeof observation === "string" ? observation : observation.headSha;
    const watch = this.list(prId)
      .filter(
        (value) =>
          [CheckWatchState.Waiting, CheckWatchState.Completed, CheckWatchState.Superseded].includes(
            value.state,
          ) && value.headSha === headSha,
      )
      .at(-1);
    if (!watch || watch.evidence.state === "unavailable") {
      return { checks: [] };
    }

    const candidates = watch.evidence.value
      .filter((check) => check.id.startsWith("run:"))
      .sort((a, b) => a.id.localeCompare(b.id));
    if (candidates.length === 0) {
      return { checks: [] };
    }

    const key = `check-reconciliation:${prId}`;
    const saved = this.db.prepare("SELECT value FROM settings WHERE key=?").get(key);
    let after = "";
    if (saved) {
      const cursor: unknown = JSON.parse(String(saved["value"]));
      if (
        !object(cursor) ||
        typeof cursor["headSha"] !== "string" ||
        typeof cursor["after"] !== "string"
      ) {
        throw new Error("Invalid check reconciliation cursor");
      }

      if (cursor["headSha"] === headSha) {
        after = cursor["after"];
      }
    }

    return {
      checks: candidates,
      after,
      selected: (id) => {
        if (!candidates.some((check) => check.id === id)) {
          throw new Error("Invalid check reconciliation selection");
        }

        // The cursor records attempted coverage, never an execution outcome.
        this.db
          .prepare(
            "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          )
          .run(key, JSON.stringify({ headSha, after: id }));
      },
    };
  }

  private save(watch: CheckWatch): void {
    this.db
      .prepare(
        "INSERT INTO check_watches(id,pr_id,head_sha,generation,state,evidence_json,created_at_ms,updated_at_ms,replacement_head_sha) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,evidence_json=excluded.evidence_json,updated_at_ms=excluded.updated_at_ms,replacement_head_sha=excluded.replacement_head_sha",
      )
      .run(
        watch.id,
        watch.prId,
        watch.headSha,
        watch.generation,
        watch.state,
        JSON.stringify(watch.evidence),
        watch.createdAt,
        watch.updatedAt,
        watch.replacementHeadSha ?? null,
      );
  }

  observe(observation: PRObservation, forceNew = false): CheckWatch[] {
    const watches = this.list(observation.prId),
      results: CheckWatch[] = [];
    for (const watch of watches.filter(
      (watch) => watch.state === CheckWatchState.Waiting && watch.headSha !== observation.headSha,
    )) {
      const result = {
        ...watch,
        state: CheckWatchState.Superseded,
        replacementHeadSha: observation.headSha,
        updatedAt: this.now(),
      };
      this.save(result);
      results.push(result);
    }
    const evidence = checkEvidence(observation);
    const sameHead = watches.filter((watch) => watch.headSha === observation.headSha);
    const previous = sameHead.at(-1);
    let watch = previous?.state === CheckWatchState.Waiting ? previous : undefined;
    const rawUpdates = observation.checks.state === "unavailable" ? [] : observation.checks.value;
    const enrich = (
      value: ObservationPart<CheckObservation[]>,
    ): ObservationPart<CheckObservation[]> =>
      value.state === "unavailable"
        ? value
        : {
            ...value,
            value: value.value.map(
              (old) =>
                rawUpdates.find((fresh) => fresh.id === old.id && fresh.headSha === old.headSha) ??
                old,
            ),
          };
    const previousChecks =
      previous?.evidence.state === "complete" || previous?.evidence.state === "partial"
        ? previous.evidence.value
        : [];
    const changed =
      previous?.state === CheckWatchState.Completed &&
      evidence.state !== "unavailable" &&
      (evidence.value.some((check) => {
        const before = previousChecks.find((candidate) => candidate.id === check.id);

        return (
          before === undefined ||
          before.status !== check.status ||
          before.conclusion !== check.conclusion
        );
      }) ||
        previousChecks.some((old) => {
          const refreshed = rawUpdates.find((fresh) => fresh.id === old.id) ?? old;
          return evidence.value.some((candidate) => checkReplaces(refreshed, candidate));
        }));
    if (
      !watch &&
      observation.lifecycle === "open" &&
      (forceNew ||
        !previous ||
        previous.state === CheckWatchState.Cancelled ||
        previous.state === CheckWatchState.Expired ||
        previous.state === CheckWatchState.Superseded ||
        changed)
    ) {
      watch = {
        id: randomUUID(),
        prId: observation.prId,
        headSha: observation.headSha,
        generation: sameHead.length + 1,
        state: CheckWatchState.Waiting,
        evidence: !previous ? evidence : retainEvidence(enrich(previous.evidence), evidence),
        createdAt: this.now(),
        updatedAt: this.now(),
      };
    }

    if (watch) {
      const retained = retainEvidence(enrich(watch.evidence), evidence);
      const next = {
        ...watch,
        evidence: retained,
        updatedAt: this.now(),
        state: checksFinished(retained) ? CheckWatchState.Completed : CheckWatchState.Waiting,
      };
      this.save(next);
      if (next.state === CheckWatchState.Completed) {
        results.push(next);
      }
    }

    return results;
  }

  cancel(
    prId: string,
    state: CheckWatchState.Cancelled | CheckWatchState.Expired = CheckWatchState.Cancelled,
  ): void {
    for (const watch of this.list(prId).filter(
      (watch) => watch.state === CheckWatchState.Waiting,
    )) {
      this.save({
        ...watch,
        state,
        updatedAt: this.now(),
      });
    }
  }
}

export function checkRunObservation(value: unknown, url: string): CheckObservation {
  if (!object(value)) {
    throw new Error("Invalid GitHub check run");
  }

  const app = object(value["app"]) ? value["app"] : undefined,
    suite = object(value["check_suite"]) ? value["check_suite"] : undefined;
  const id = integer(value["id"]),
    name = string(value["name"]),
    at = Date.parse(string(value["started_at"] ?? value["completed_at"] ?? "")),
    durationMs = checkDurationMs(value),
    conclusion = string(value["conclusion"] ?? ""),
    errorOutput =
      value["status"] === "completed" &&
      failedCheckConclusion(conclusion) &&
      object(value["output"])
        ? checkOutputExcerpt(value["output"])
        : undefined;

  return {
    id: `run:${String(id)}`,
    key: `run:${!app ? "" : String(integer(app["id"]))}:${name}`,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(errorOutput === undefined ? {} : { errorOutput }),
    name,
    headSha: string(value["head_sha"]),
    status: string(value["status"]),
    conclusion,
    at: Number.isNaN(at) ? 0 : at,
    url: typeof value["html_url"] === "string" ? value["html_url"] : url,
    ...(!suite ? {} : { suiteId: integer(suite["id"]) }),
  };
}
