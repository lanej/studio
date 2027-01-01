import { checkGuidance, guidanceCandidate, retainGuidance } from "./guidance.ts";
import { projectFingerprint } from "../integrations/producer-api.ts";
import { processGroupExists, processMatchesStart, run } from "../process.ts";
import { isDeepStrictEqual } from "node:util";
import { approvedHandoffTask } from "./publication-graph.ts";
import { sameBrief } from "../tasks/service-contracts.ts";
import {
  loadConfig,
  studioProfileSchema,
  AgentRole,
  requireProfile,
  selection,
  workerForTask,
  type StudioConfig,
} from "../config.ts";
import { draftSchema } from "../planning/plan.ts";
import { ExecutionBeads, interactiveTask } from "./beads.ts";
import { assertRuntimeProfile, profileDigest } from "./profile.ts";
import {
  type ExecutionStore,
  ExecutionPhase,
  VerificationPhase,
  pendingDecision,
  type Execution,
} from "./store.ts";
import type { RuntimeProject } from "./target.ts";

/** A missing receipt is uncertainty, never evidence that a writer is gone. */
export async function writerFence(record: Execution): Promise<boolean> {
  if (record.launchSettled || record.launchToken === undefined) {
    return false;
  }

  if (record.pid === undefined || record.started === undefined) {
    return true;
  }

  if ((await processMatchesStart(record.pid, record.started)) || processGroupExists(record.pid)) {
    return true;
  }

  const verifier = record.verifier;
  if (verifier && verifier.phase !== VerificationPhase.Complete) {
    if (
      verifier.pid === undefined ||
      verifier.started === undefined ||
      verifier.childPid === undefined ||
      verifier.childStarted === undefined
    ) {
      return true;
    }

    if (
      (await processMatchesStart(verifier.pid, verifier.started)) ||
      processGroupExists(verifier.pid) ||
      (await processMatchesStart(verifier.childPid, verifier.childStarted)) ||
      processGroupExists(verifier.childPid)
    ) {
      return true;
    }
  }

  return false;
}

/** Explicit retry must also wait for a settled host to exit after recording its result. */
export async function retryWriterFence(record: Execution): Promise<boolean> {
  if (await writerFence(record)) {
    return true;
  }

  if (record.verifier && record.verifier.phase !== VerificationPhase.Complete) {
    return true;
  }

  if (record.pid === undefined) {
    return record.started !== undefined;
  }

  if (record.started === undefined) {
    return true;
  }

  return (await processMatchesStart(record.pid, record.started)) || processGroupExists(record.pid);
}

export async function retainClaim(
  store: ExecutionStore,
  service: ExecutionBeads,
  id: string,
  claimed: NonNullable<Execution["bead"]>,
  configuration?: StudioConfig,
): Promise<void> {
  if (interactiveTask(claimed)) {
    store.change(id, (row) => {
      row.bead = claimed;
      row.revision = claimed.revision;
      row.phase = ExecutionPhase.Parked;
      row.message =
        "Interactive child retained without unattended execution; inspect and reconcile its retained claim/ownership before using indie start with the approved delivery mode";
    });
    return;
  }

  const config = configuration ?? (await loadConfig());
  const admission = store.attempt(id);
  if (admission.profileDigest !== undefined && admission.profileDigest !== profileDigest(config)) {
    throw new Error("Restore the global profile used to claim this task before reconciling it");
  }

  const roles = requireProfile(config);
  const bound = claimed.metadata["pi.attempt"] === id ? claimed : await service.bind(claimed, id);
  const legacyProfile = studioProfileSchema.parse(bound.metadata["studio.profile"]);
  if (
    legacyProfile !== undefined &&
    admission.profile !== undefined &&
    legacyProfile !== admission.profile
  ) {
    throw new Error("The task and retained claim have different legacy profiles");
  }

  const profile = legacyProfile ?? admission.profile;
  const metadata = bound.metadata["studio.task"];
  const intent = store.taskHandoffIntent(admission.project, bound.id);
  const task =
    intent !== undefined
      ? approvedHandoffTask(store, store.project(admission.project), bound, intent).task
      : metadata === undefined
        ? undefined
        : draftSchema.shape.tasks.element.parse(metadata);
  const interactive = intent?.interactive;
  const pinned = bound.metadata["studio.worker"];
  if (task?.assignment) {
    store.change(id, (row) => {
      row.owns = task.owns;
    });
  }

  const worker = workerForTask(roles, task?.assignment);
  if (task?.assignment) {
    if (!isDeepStrictEqual(selection.safeParse(pinned).data, worker)) {
      throw new Error(
        `Task ${task.key}: the approved worker differs from the global profile's configured selection`,
      );
    }

    await assertRuntimeProfile(config, { [task.key]: worker }, profile);
  } else if (pinned !== undefined) {
    throw new Error("The retained worker selection has no task assignment");
  } else if (profile !== undefined) {
    await assertRuntimeProfile(config, {}, profile);
  }

  if (
    (interactive || bound.metadata["studio.interactive"] === true) &&
    (!interactive ||
      intent.project !== admission.project ||
      bound.metadata["studio.interactive"] !== true)
  ) {
    throw new Error("Interactive approval cannot be confirmed for this task; retain its claim");
  }

  const project = store.project(admission.project);
  let guidance = admission.guidance ?? intent?.guidance ?? store.guidance(id);
  if (project.guidance || guidance) {
    const digest = intent?.digest ?? projectFingerprint({ id: bound.id, revision: bound.revision });
    if (!guidance) {
      if (intent) {
        throw new Error(
          "Graph has no pinned guidance. Review a new revision before admitting this task.",
        );
      }

      guidance = await guidanceCandidate(project, digest);
      store.saveGuidance(id, guidance);
    }

    checkGuidance(project, guidance, digest);
    if (!intent) {
      await retainGuidance(project, id, guidance);
    }
  }

  store.change(id, (row) => {
    row.bead = bound;
    row.revision = bound.revision;
    row.profile = profile;
    row.guidance = guidance;
    row.controller = roles[AgentRole.Lead];
    row.worker = worker;
    row.reviewer = roles[AgentRole.Reviewer];
    row.phase = ExecutionPhase.Queued;
    row.owns = task?.owns ?? [];
    row.check = task?.check ?? [];
    row.interactive = interactive;

    row.message = "Claim receipt reconciled; waiting for non-conflicting worker capacity";
  });
}

export async function reconcileAttempt(
  store: ExecutionStore,
  project: RuntimeProject,
  id: string,
): Promise<void> {
  const record = store.attempt(id);
  if (record.phase === ExecutionPhase.Complete) {
    return;
  }

  if (pendingDecision(record) !== undefined) {
    if (record.phase === ExecutionPhase.AwaitingDecision && record.launchSettled) {
      return;
    }

    if (
      record.pid !== undefined &&
      record.started !== undefined &&
      (await processMatchesStart(record.pid, record.started))
    ) {
      return;
    }

    if (await writerFence(record)) {
      store.change(id, (row) => {
        row.phase = ExecutionPhase.Uncertain;
        row.message = "Operator decision retained; prior writer settlement is uncertain";
      });
      return;
    }

    if (!record.bead || record.revision === undefined) {
      throw new Error("Pending decision admission is unavailable");
    }

    await new ExecutionBeads(project.source).requireCurrent(record.bead, record.revision, id);
    store.change(id, (row) => {
      if (!isDeepStrictEqual(row, record)) {
        throw new Error("Decision wait changed during recovery");
      }

      row.phase = ExecutionPhase.AwaitingDecision;
      row.launchSettled = true;
      row.message = "Operator decision retained after host loss; no worker was relaunched";
    });
    return;
  }

  if (record.bead && interactiveTask(record.bead) && record.launchToken === undefined) {
    await retainClaim(store, new ExecutionBeads(project.source), id, record.bead);
    return;
  }

  const service = new ExecutionBeads(project.source);
  if (
    record.launchToken === undefined &&
    (record.phase === ExecutionPhase.Claiming ||
      (record.phase === ExecutionPhase.Uncertain &&
        (!record.bead ||
          record.revision === undefined ||
          !record.controller ||
          !record.worker ||
          !record.reviewer)))
  ) {
    const owned = await service.owned(record.id);
    if (owned.length === 1 && owned[0]) {
      await retainClaim(store, service, id, owned[0]);
    } else {
      store.change(id, (row) => {
        row.phase = ExecutionPhase.Uncertain;
        row.message =
          owned.length === 0
            ? "Claim may still be pending; no second claim will be sent under this actor"
            : "Multiple claims carry this actor; inspect the retained identities before dispatch";
      });
    }

    return;
  }

  if (
    record.phase === ExecutionPhase.Queued ||
    record.launchSettled ||
    record.phase === ExecutionPhase.Parked
  ) {
    return;
  }

  if (record.interactive && record.launchToken !== undefined && record.pid === undefined) {
    return;
  }

  if (
    record.pid !== undefined &&
    record.started !== undefined &&
    (await processMatchesStart(record.pid, record.started))
  ) {
    return;
  }

  if (await writerFence(record)) {
    store.change(id, (row) => {
      row.phase = ExecutionPhase.Uncertain;
      row.message =
        "Launch/verifier identity or process-group settlement is uncertain; retain writer capacity and owned-path fences";
    });
    return;
  }

  if (!record.bead || record.revision === undefined) {
    return;
  }

  const current = await service.get(record.bead.id);
  if (
    current.status === "closed" &&
    current.metadata["studio.completed"] === id &&
    sameBrief(current, record.bead) &&
    record.review !== undefined &&
    record.integration !== undefined &&
    record.resultRef !== undefined
  ) {
    await run("git", ["merge-base", "--is-ancestor", record.integration, record.resultRef], {
      cwd: project.root,
    });
    store.change(id, (row) => {
      row.phase = ExecutionPhase.Complete;
      row.launchSettled = true;
      row.message = "Confirmed prior integration and guarded completion after control-host loss";
    });
    return;
  }

  await service.requireCurrent(record.bead, record.revision, id);
  if (record.interactive) {
    store.change(id, (row) => {
      if (
        row.launchToken !== record.launchToken ||
        row.pid !== record.pid ||
        row.started !== record.started
      ) {
        return;
      }

      row.phase = ExecutionPhase.Parked;
      row.launchSettled = true;
      row.message =
        "Interactive worker exited. Inspect the retained transcript and checkout before reconciling the task.";
    });
    return;
  }

  if (record.recoveries >= 3) {
    store.change(id, (row) => {
      row.phase = ExecutionPhase.Parked;
      row.launchSettled = true;
      row.message =
        "Automatic host recovery budget exhausted; inspect retained native sessions before explicit retry";
    });
    return;
  }

  store.change(id, (row) => {
    if (
      row.launchToken !== record.launchToken ||
      row.pid !== record.pid ||
      row.started !== record.started
    ) {
      throw new Error("A control host reported ownership while recovery was inspecting it");
    }

    row.phase = ExecutionPhase.Queued;
    row.pid = undefined;
    row.started = undefined;
    row.launchToken = undefined;
    row.launchSettled = true;
    row.recoveries += 1;
    row.message =
      "Prior host and verifier groups confirmed gone; resume the same accepted attempt and retained effects";
  });
}
