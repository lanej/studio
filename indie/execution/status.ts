import { toJson } from "@bufbuild/protobuf";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { stateDirectory } from "../config/state.ts";
import { loadConfig, studioProfileSchema } from "../config.ts";
import {
  DashboardSnapshotSchema,
  SchedulerState,
  type DashboardSnapshot,
} from "../generated/producer/execution_pb.ts";
import {
  producerExecutionClient,
  producerJsonObject,
  taskRecordBodyFromProto,
} from "../integrations/producer-api.ts";
import { processMatchesStart } from "../process.ts";
import { ExecutionPhase } from "./phase.ts";
import { effectiveMergePolicy } from "./policy.ts";
import {
  allocationOwnerSchema,
  executionSchema,
  ExecutionStore,
  mergeOverrideSchema,
  pendingDecision,
  supervisorSchema,
  type Execution,
} from "./store.ts";

export const runtimeStatusSchema = z.object({
  supervisor: supervisorSchema.nullable(),
  allocationOwner: allocationOwnerSchema.nullable(),
  live: z.boolean(),
  schedulerState: z.enum(["running", "stopping", "stopped"]).optional(),
  pendingSubmissions: z.number().int().nonnegative().optional(),
  omittedAttempts: z.number().int().nonnegative().optional(),
  dashboardUnavailable: z.boolean().optional(),
  projects: z.array(
    z.object({
      id: z.uuid(),
      root: z.string(),
      profile: studioProfileSchema,
      profileDigest: z.string().optional(),
      mergePolicy: z.object({
        project: z.uuid(),
        enabled: z.boolean(),
        origin: z.string(),
        override: mergeOverrideSchema.nullable(),
      }),
    }),
  ),
  attempts: z.array(executionSchema),
  activeWorkers: z.array(z.string()),
  activeReviewers: z.array(z.string()),
  usage: z
    .object({
      tokensPerMinute: z.number(),
      total: z.number(),
      output: z.number(),
      bins: z.array(z.number()),
    })
    .nullable(),
  tokenHistory: z
    .object({ minuteBins: z.array(z.number()), hourBins: z.array(z.number()) })
    .nullable(),
});

export type RuntimeStatus = z.infer<typeof runtimeStatusSchema>;

function emptyRuntimeStatus(): RuntimeStatus {
  return {
    supervisor: null,
    allocationOwner: null,
    live: false,
    projects: [],
    attempts: [],
    activeWorkers: [],
    activeReviewers: [],
    usage: null,
    tokenHistory: null,
  };
}

function openRuntimeStatusStore(): ExecutionStore | undefined {
  const directory = stateDirectory();

  return statSync(join(directory, "runtime.sqlite"), { throwIfNoEntry: false }) === undefined
    ? undefined
    : new ExecutionStore(directory, true);
}

async function observeScheduler(store: ExecutionStore) {
  const supervisor = store.supervisor() ?? null;
  const active = await Promise.all(
    store.liveStatusAttempts().map((attempt) =>
      processMatchesStart(attempt.pid, attempt.started).then(
        (live) => (live ? attempt : undefined),
        () => undefined,
      ),
    ),
  );

  return {
    supervisor,
    live: supervisor !== null && (await processMatchesStart(supervisor.pid, supervisor.started)),
    activeWorkers: active.flatMap((attempt) =>
      attempt?.phase === ExecutionPhase.Running ? [attempt.id] : [],
    ),
    activeReviewers: active.flatMap((attempt) =>
      attempt?.phase === ExecutionPhase.Reviewing ? [attempt.id] : [],
    ),
  };
}

async function runtimeDashboard(
  store: ExecutionStore,
  scheduler: Awaited<ReturnType<typeof observeScheduler>>,
  attempts: Execution[],
): Promise<RuntimeStatus> {
  const enrolled = store.projects();
  const config = enrolled.length === 0 ? undefined : await loadConfig();

  return {
    ...scheduler,
    allocationOwner: store.allocationOwner() ?? null,
    projects:
      config === undefined
        ? []
        : enrolled.map(({ id, root, profile, profileDigest }) => ({
            id,
            root,
            profile,
            profileDigest,
            mergePolicy: effectiveMergePolicy(id, config, store.override(id)),
          })),
    attempts,
    ...store.readUsageSnapshot(Date.now()),
  };
}

export async function readRuntimeStatus(): Promise<RuntimeStatus> {
  const store = openRuntimeStatusStore();
  if (!store) {
    return emptyRuntimeStatus();
  }

  try {
    return await runtimeDashboard(store, await observeScheduler(store), store.attempts());
  } finally {
    store.close();
  }
}

export async function readProducerStatus(includeDashboard: boolean) {
  const store = openRuntimeStatusStore();
  try {
    const scheduler = store === undefined ? emptyRuntimeStatus() : await observeScheduler(store);
    const { supervisor, live, activeWorkers, activeReviewers } = scheduler;
    const counts = store?.statusAttemptCounts();

    return {
      running: live,
      stopping: supervisor?.stop === true,
      activeAttemptIds: [...activeWorkers, ...activeReviewers],
      queuedAttempts: counts?.queued ?? 0,
      retainedAttempts: counts?.total ?? 0,
      dashboard: includeDashboard
        ? store === undefined
          ? emptyRuntimeStatus()
          : await runtimeDashboard(store, scheduler, store.dashboardAttempts(64, 32 * 1024))
        : undefined,
    };
  } finally {
    store?.close();
  }
}

function decodeDashboard(snapshot: DashboardSnapshot): RuntimeStatus {
  const dashboard = producerJsonObject.parse(
    toJson(DashboardSnapshotSchema, snapshot, { alwaysEmitImplicit: true }),
  );
  const projects = z
    .array(producerJsonObject)
    .parse(dashboard["projects"])
    .map((project) => {
      const mergePolicy = producerJsonObject.parse(project["mergePolicy"]);

      return {
        ...project,
        mergePolicy: { ...mergePolicy, override: mergePolicy["override"] ?? null },
      };
    });
  const attempts = z
    .array(producerJsonObject)
    .parse(dashboard["attempts"])
    .map(({ verification, ...attempt }, index) => {
      const bead = snapshot.attempts[index]?.bead;
      const observed =
        verification === undefined ? undefined : producerJsonObject.parse(verification);

      return {
        ...attempt,
        ...(bead === undefined ? {} : { bead: taskRecordBodyFromProto(bead) }),
        ...(observed === undefined
          ? {}
          : { verification: { ...observed, exitCode: observed["exitCode"] ?? null } }),
      };
    });

  return runtimeStatusSchema.parse({
    ...dashboard,
    projects,
    attempts,
    supervisor: dashboard["supervisor"] ?? null,
    allocationOwner: dashboard["allocationOwner"] ?? null,
    usage: dashboard["usage"] ?? null,
    tokenHistory: dashboard["tokenHistory"] ?? null,
  });
}

export async function runtimeStatusOverSocket(path?: string): Promise<RuntimeStatus> {
  const result = await producerExecutionClient(path).getStatus({
    includeDashboard: true,
    typedDashboard: true,
  });
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- Installed pre-snapshot Producers return this field.
  const legacyDashboard = result.dashboard;
  let snapshot = emptyRuntimeStatus();
  if (result.snapshot !== undefined) {
    snapshot = decodeDashboard(result.snapshot);
  } else if (legacyDashboard !== undefined) {
    snapshot = runtimeStatusSchema.parse(legacyDashboard);
  }

  const schedulerState =
    result.scheduler === SchedulerState.RUNNING
      ? "running"
      : result.scheduler === SchedulerState.STOPPING
        ? "stopping"
        : result.scheduler === SchedulerState.STOPPED || !snapshot.live
          ? "stopped"
          : snapshot.supervisor?.stop === true
            ? "stopping"
            : "running";

  return {
    ...snapshot,
    schedulerState,
    pendingSubmissions: result.pendingSubmissions,
    ...(result.omittedAttempts > 0 ? { omittedAttempts: result.omittedAttempts } : {}),
    ...(result.snapshot === undefined && legacyDashboard === undefined
      ? { dashboardUnavailable: true, live: schedulerState !== "stopped" }
      : {}),
  };
}

export function supervisorLabel({
  live,
  supervisor,
  dashboardUnavailable,
  schedulerState,
}: RuntimeStatus): string {
  if (dashboardUnavailable === true) {
    return `Scheduler ${schedulerState ?? "unknown"} · Dashboard snapshot unavailable`;
  }

  if (supervisor === null) {
    return "No supervisor recorded";
  }

  if (!live) {
    return "Supervisor not live";
  }

  return supervisor.stop ? "Admission stop requested" : "Supervisor live";
}

export function supervisorStatus(snapshot: RuntimeStatus): string {
  const label = supervisorLabel(snapshot);
  return snapshot.supervisor === null ? label : `${label} · PID ${String(snapshot.supervisor.pid)}`;
}

export function runtimeAttemptGroups(attempts: readonly Execution[]) {
  const attention: Execution[] = [];
  const inProgress: Execution[] = [];
  const completed: Execution[] = [];
  const retired: Execution[] = [];
  for (const attempt of [...attempts].reverse()) {
    if (attempt.phase === ExecutionPhase.Complete) {
      completed.push(attempt);
    } else if (attempt.phase === ExecutionPhase.Retired) {
      retired.push(attempt);
    } else if (
      pendingDecision(attempt) !== undefined ||
      [
        ExecutionPhase.AwaitingDecision,
        ExecutionPhase.Parked,
        ExecutionPhase.Uncertain,
        ExecutionPhase.Waiting,
      ].includes(attempt.phase)
    ) {
      attention.push(attempt);
    } else {
      inProgress.push(attempt);
    }
  }
  return { attention, inProgress, completed, retired };
}

export function statusLine(value: string): string {
  return stripTerminalSequences(value)
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim();
}

function excerpt(text: string, limit: number): string {
  const characters = Array.from(statusLine(text));

  return characters.length > limit
    ? `${characters.slice(0, limit - 1).join("")}…`
    : characters.join("");
}

export function formatRuntimeSummary(snapshot: RuntimeStatus): string {
  const { attention, inProgress, completed, retired } = runtimeAttemptGroups(snapshot.attempts);
  const unfinished = [...attention, ...inProgress];
  const owner = snapshot.allocationOwner;
  const lines = [
    supervisorStatus(snapshot),
    ...((snapshot.pendingSubmissions ?? 0) > 0
      ? [`${String(snapshot.pendingSubmissions)} pending graph submissions`]
      : []),
    ...(snapshot.dashboardUnavailable === true
      ? []
      : [
          `${String(snapshot.projects.length)} enrolled · ${String(attention.length)} need attention · ${String(inProgress.length)} other unfinished · ${String(completed.length)} complete`,
        ]),
    ...((snapshot.omittedAttempts ?? 0) > 0
      ? [`${String(snapshot.omittedAttempts)} retained attempts omitted from this snapshot`]
      : []),
    ...(retired.length === 0 ? [] : [`${String(retired.length)} retired`]),
    ...(owner === null
      ? []
      : [`Allocation owner recorded for ${owner.attempt} · PID ${String(owner.pid)}`]),
  ];
  const limit = 8;
  for (const attempt of unfinished.slice(0, limit)) {
    const task = attempt.bead === undefined ? "unclaimed" : excerpt(attempt.bead.id, 40);
    const decision = pendingDecision(attempt);
    const context =
      decision === undefined ? excerpt(attempt.message, 120) : `request ${decision.id}`;
    lines.push(
      `${attempt.phase} ${task} ${attempt.id}${context.length === 0 ? "" : ` · ${context}`}`,
    );
  }
  if (unfinished.length > limit) {
    lines.push(`+${String(unfinished.length - limit)} unfinished (see --json)`);
  }

  return lines.join("\n");
}
