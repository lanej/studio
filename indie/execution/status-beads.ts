import { isDeepStrictEqual } from "node:util";
import { realpathSync } from "node:fs";
import { BeadsError } from "@lanej/task-runtime/beads";
import { z } from "zod";
import { knownTaskStatus, TaskStatus } from "../tasks/contracts.ts";
import { loadConfig } from "../config.ts";
import { processGroupExists, processMatchesStart, processStart } from "../process.ts";
import { projectFingerprint } from "../integrations/producer-api.ts";
import { beadSchema, owner, type NativeBead } from "../tasks/service-contracts.ts";
import { TaskBeads } from "../tasks/service.ts";
import { ExecutionPhase } from "./phase.ts";
import { retryWriterFence } from "./recovery.ts";
import { ExecutionStore, pendingDecision, type Execution } from "./store.ts";
import type { RuntimeProject } from "./target.ts";

export function isMissingRuntimeBead(error: unknown): boolean {
  return error instanceof BeadsError && error.status === 404;
}

export const beadEditSchema = z.strictObject({
  title: z
    .string()
    .trim()
    .min(1)
    .regex(/^[^\p{Cc}\u2028\u2029]+$/u, "Enter a single-line title")
    .optional(),
  description: z.string().optional(),
  acceptance_criteria: z.string().optional(),
  priority: z.number().int().min(0).max(4).optional(),
});

export type BeadEdit = z.infer<typeof beadEditSchema>;

export type BeadAction =
  | { kind: "close"; reason: string }
  | { kind: "delete" }
  | { kind: "edit"; patch: BeadEdit };

export const acceptanceAmendmentKey = "studio.acceptanceAmendment";

type BeadTarget = { project: string; id: string };

export interface RuntimeBead {
  target: BeadTarget;
  source: RuntimeProject["source"];
  bead: NativeBead;
  blocked: string | undefined;
}

class RuntimeBeads extends TaskBeads {
  constructor(
    readonly source: RuntimeProject["source"],
    readonly enrollmentBlock?: string,
  ) {
    super(source);
  }

  async absent(id: string): Promise<boolean> {
    await this.verifyAuthority();
    try {
      await this.result(this.client.GET("/v0/beads/issues/{id}", { params: { path: { id } } }));
      return false;
    } catch (error) {
      if (error instanceof BeadsError && error.status === 404) {
        return true;
      }

      throw error;
    }
  }

  async change(
    bead: NativeBead,
    action: BeadAction,
    dryRun = false,
  ): Promise<NativeBead | undefined> {
    await this.verifyAuthority();
    try {
      if (action.kind === "close") {
        const receipt = await this.result(
          this.client.POST("/v0/beads/issues/{id}:close", {
            params: { path: { id: bead.id } },
            body: {
              actor: "studio-runtime-operator",
              expected_version: bead.revision,
              reason: action.reason,
              force: false,
            },
          }),
        );
        const closed = beadSchema.parse({ ...receipt.issue, revision: receipt.revision });
        if (closed.id === bead.id && knownTaskStatus(closed.status) === TaskStatus.Closed) {
          return closed;
        }
      } else if (action.kind === "delete") {
        const receipt = await this.result(
          this.client.POST("/v0/beads/issues:delete", {
            body: {
              actor: "studio-runtime-operator",
              ids: [bead.id],
              expected_version: bead.revision,
              force: false,
              cascade: false,
              dry_run: dryRun,
            },
          }),
        );
        if (receipt.dry_run === dryRun && receipt.deleted === 1) {
          return undefined;
        }
      } else {
        const patch = beadEditSchema.parse(action.patch);
        const receipt = await this.result(
          this.client.PATCH("/v0/beads/issues/{id}", {
            params: { path: { id: bead.id } },
            body: {
              actor: "studio-runtime-operator",
              expected_version: bead.revision,
              expected_status: bead.status,
              expected_assignee: bead.assignee,
              force_close_policy: false,
              force_assignee_transfer: false,
              patch: {
                ...(patch.title === undefined ? {} : { title: patch.title }),
                ...(patch.description === undefined ? {} : { description: patch.description }),
                ...(patch.acceptance_criteria === undefined
                  ? {}
                  : { acceptance_criteria: patch.acceptance_criteria }),
                ...(patch.priority === undefined ? {} : { priority: patch.priority }),
              },
            },
          }),
        );
        const edited = beadSchema.parse({ ...receipt.issue, revision: receipt.revision });
        if (edited.id === bead.id) {
          return edited;
        }
      }

      throw new Error("Beads returned an unexpected receipt");
    } catch (cause) {
      if (cause instanceof BeadsError && cause.status < 500) {
        const problem = z.object({ detail: z.string().trim().min(1) }).safeParse(cause.problem);
        if (!problem.success) {
          throw cause;
        }

        const detail = problem.data.detail.replace(/[\p{Cc}\s]+/gu, " ");
        throw new Error(`${cause.message.trim()} · ${detail}`, { cause });
      }

      throw new Error(
        "Beads did not confirm the outcome. Reload the bead before deciding whether to try again.",
        {
          cause,
        },
      );
    }
  }
}

function retainedBlocker(target: BeadTarget): string | undefined {
  const store = new ExecutionStore(undefined, true);
  try {
    const allocation = store.allocationOwner();
    const holder = store
      .attempts()
      .find(
        (attempt) =>
          attempt.project === target.project &&
          attempt.bead?.id === target.id &&
          (![ExecutionPhase.Complete, ExecutionPhase.Retired].includes(attempt.phase) ||
            allocation?.attempt === attempt.id),
      );

    return holder === undefined
      ? undefined
      : `Studio still retains ownership or recovery state for attempt ${holder.id}`;
  } finally {
    store.close();
  }
}

function beadBlocker(source: RuntimeProject["source"], bead: NativeBead): string | undefined {
  if (source.reviewOnly === true) {
    return "This Beads authority is review-only";
  }

  const status = knownTaskStatus(bead.status);
  if (status === undefined) {
    return "Beads reports an unrecognized task status";
  }

  if (status === TaskStatus.InProgress || (status !== TaskStatus.Closed && bead.assignee !== "")) {
    return "This bead has an active assignment";
  }

  return undefined;
}

async function runtimeBeads(projectId: string): Promise<RuntimeBeads> {
  const config = await loadConfig();
  const store = new ExecutionStore(undefined, true);
  try {
    const enrolled = store.projects().find(({ id }) => id === projectId);
    const configured = config.runtime.projects.find(({ source }) => source.projectId === projectId);
    if (
      enrolled === undefined ||
      configured === undefined ||
      realpathSync(configured.root) !== enrolled.root ||
      !isDeepStrictEqual(configured.source, enrolled.source)
    ) {
      throw new Error("The project must have a matching Studio enrollment and Beads configuration");
    }

    const enrollmentBlock =
      "claimLabel" in enrolled && enrolled.claimLabel !== undefined
        ? "Legacy enrollment has a retained claim label. Reconcile its claim scope before changing beads."
        : undefined;
    return new RuntimeBeads(configured.source, enrollmentBlock);
  } finally {
    store.close();
  }
}

export async function inspectRuntimeBead(
  target: BeadTarget,
  expectedSourceFingerprint?: string,
): Promise<RuntimeBead> {
  const service = await runtimeBeads(target.project);
  if (
    expectedSourceFingerprint !== undefined &&
    projectFingerprint(service.source) !== expectedSourceFingerprint
  ) {
    throw new Error("The task belongs to a different Beads authority. Reload the current handoff.");
  }

  const bead = await service.get(target.id);

  return {
    target,
    source: service.source,
    bead,
    blocked:
      service.enrollmentBlock ?? beadBlocker(service.source, bead) ?? retainedBlocker(target),
  };
}

export async function changeRuntimeBead(
  before: RuntimeBead,
  action: BeadAction,
): Promise<NativeBead | undefined> {
  const current = await inspectRuntimeBead(before.target);
  if (
    !isDeepStrictEqual(current.source, before.source) ||
    current.bead.revision !== before.bead.revision
  ) {
    throw new Error("The bead or its authority changed. Reload it and review the current record.");
  }

  if (
    z.object({ state: z.literal("held") }).safeParse(current.bead.metadata[acceptanceAmendmentKey])
      .success
  ) {
    throw new Error("This bead is held for an amendment. Reopen it with /plan-amend.");
  }

  if (action.kind === "delete" && current.blocked !== undefined) {
    return deleteSettledClaim(current);
  }

  if (current.blocked !== undefined) {
    throw new Error(current.blocked);
  }

  if (action.kind === "close") {
    if (knownTaskStatus(current.bead.status) === TaskStatus.Closed) {
      throw new Error("The bead is already closed");
    }

    if (action.reason.trim() === "" || /[\p{Cc}\u2028\u2029]/u.test(action.reason)) {
      throw new Error("Enter a nonempty, single-line close reason");
    }
  }

  const service = new RuntimeBeads(current.source);
  return service.change(current.bead, action);
}

function retainedForDeletion(store: ExecutionStore, target: BeadTarget): Execution | undefined {
  const retained = store
    .attempts()
    .filter(
      (row) =>
        row.project === target.project &&
        row.bead?.id === target.id &&
        ![ExecutionPhase.Complete, ExecutionPhase.Retired].includes(row.phase),
    );
  const [attempt] = retained;
  if (
    retained.length !== 1 ||
    attempt?.phase !== ExecutionPhase.Parked ||
    !attempt.launchSettled ||
    attempt.interactive ||
    pendingDecision(attempt) !== undefined ||
    store.allocationOwner()?.attempt === attempt.id
  ) {
    return undefined;
  }

  return attempt;
}

async function deletionWriterFence(attempt: Execution): Promise<boolean> {
  if (await retryWriterFence(attempt)) {
    return true;
  }

  const verifier = attempt.verifier;
  if (verifier === undefined) {
    return false;
  }

  for (const [pid, started] of [
    [verifier.pid, verifier.started],
    [verifier.childPid, verifier.childStarted],
  ] as const) {
    if (
      pid === undefined
        ? started !== undefined
        : started === undefined ||
          (await processMatchesStart(pid, started)) ||
          processGroupExists(pid)
    ) {
      return true;
    }
  }
  return false;
}

async function deleteSettledClaim(current: RuntimeBead): Promise<undefined> {
  const service = await runtimeBeads(current.target.project);
  if (!isDeepStrictEqual(service.source, current.source)) {
    throw new Error("Beads authority changed before deletion");
  }

  if (service.enrollmentBlock !== undefined || service.source.reviewOnly === true) {
    throw new Error(service.enrollmentBlock ?? "This Beads authority is review-only");
  }

  const store = new ExecutionStore();
  try {
    const attempt = retainedForDeletion(store, current.target);
    if (
      !attempt ||
      knownTaskStatus(current.bead.status) !== TaskStatus.InProgress ||
      current.bead.assignee !== owner(attempt.id) ||
      current.bead.metadata["pi.attempt"] !== attempt.id ||
      current.bead.revision !== attempt.revision ||
      (await deletionWriterFence(attempt))
    ) {
      throw new Error(current.blocked ?? "The retained claim is not settled");
    }

    const priorDeletion = attempt.beadDeletionOwner;
    if (
      attempt.beadDeletionPending &&
      (priorDeletion === undefined ||
        (await processMatchesStart(priorDeletion.pid, priorDeletion.started)))
    ) {
      throw new Error(
        "A prior bead deletion is still live or lacks a settled process receipt; inspect before retrying",
      );
    }

    const deletionOwner = {
      id: crypto.randomUUID(),
      pid: process.pid,
      started: await processStart(process.pid),
    };
    // Beads checks graph safety inside both requests. Never release into the ready queue or force orphaning.
    await service.change(current.bead, { kind: "delete" }, true);
    store.change(attempt.id, (row) => {
      if (!isDeepStrictEqual(retainedForDeletion(store, current.target), attempt)) {
        throw new Error("The retained attempt changed before deletion");
      }

      row.beadDeletionPending = true;
      row.beadDeletionOwner = deletionOwner;
    });
    try {
      await service.change(current.bead, { kind: "delete" });
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      if (
        cause instanceof BeadsError &&
        cause.status >= 400 &&
        cause.status < 500 &&
        cause.status !== 404
      ) {
        store.change(attempt.id, (row) => {
          if (
            row.phase === ExecutionPhase.Parked &&
            row.beadDeletionOwner?.id === deletionOwner.id
          ) {
            row.beadDeletionPending = undefined;
            row.beadDeletionOwner = undefined;
          }
        });
      }

      throw error;
    }
    retireDeletedAttempt(store, attempt.id);
    return undefined;
  } finally {
    store.close();
  }
}

function retireDeletedAttempt(store: ExecutionStore, id: string): void {
  store.change(id, (row) => {
    if (row.phase === ExecutionPhase.Retired) {
      return;
    }

    if (!row.beadDeletionPending || row.phase !== ExecutionPhase.Parked) {
      throw new Error("The deletion intent changed; inspect the retained attempt");
    }

    row.beadDeletionPending = undefined;
    row.beadDeletionOwner = undefined;
    row.phase = ExecutionPhase.Retired;
    row.message = "Operator deleted the bead; retained attempt, checkout, and evidence";
  });
}

export async function deleteRuntimeBead(target: BeadTarget): Promise<void> {
  const service = await runtimeBeads(target.project);
  if (service.enrollmentBlock !== undefined || service.source.reviewOnly === true) {
    throw new Error(service.enrollmentBlock ?? "This Beads authority is review-only");
  }

  try {
    await changeRuntimeBead(await inspectRuntimeBead(target), { kind: "delete" });
  } catch (error) {
    if (!(error instanceof BeadsError) || error.status !== 404) {
      throw error;
    }

    const store = new ExecutionStore();
    try {
      const attempt = retainedForDeletion(store, target);
      if (!attempt?.beadDeletionPending || (await deletionWriterFence(attempt))) {
        throw error;
      }

      // Independently observe absence; a 404 on a write alone is not a deletion receipt.
      if (await service.absent(target.id)) {
        retireDeletedAttempt(store, attempt.id);
        return;
      }

      throw error;
    } finally {
      store.close();
    }
  }
}
