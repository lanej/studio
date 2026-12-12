import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { stateDirectory } from "../config/state.ts";
import { loadConfig, studioProfileSchema } from "../config.ts";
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
  tokenHistory: z.object({ minuteBins: z.array(z.number()), hourBins: z.array(z.number()) }).nullable(),
});
export type RuntimeStatus = z.infer<typeof runtimeStatusSchema>;

export async function readRuntimeStatus(): Promise<RuntimeStatus> {
  const directory = stateDirectory();
  if (statSync(join(directory, "runtime.sqlite"), { throwIfNoEntry: false }) === undefined)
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

  const store = new ExecutionStore(directory, true);
  try {
    const supervisor = store.supervisor();
    const enrolled = store.projects();
    const config = enrolled.length === 0 ? undefined : await loadConfig();
    const projects =
      config === undefined
        ? []
        : enrolled.map(({ id, root, profile, profileDigest }) => ({
            id,
            root,
            profile,
            profileDigest,
            mergePolicy: effectiveMergePolicy(id, config, store.override(id)),
          }));
    const attempts = store.attempts();
    const active = await Promise.all(
      attempts.flatMap((attempt) => {
        if (
          (attempt.phase !== ExecutionPhase.Running && attempt.phase !== ExecutionPhase.Reviewing) ||
          attempt.pid === undefined ||
          attempt.started === undefined
        )
          return [];
        return [
          processMatchesStart(attempt.pid, attempt.started).then(
            (live) => (live ? attempt : undefined),
            () => undefined,
          ),
        ];
      }),
    );
    return {
      supervisor: supervisor ?? null,
      allocationOwner: store.allocationOwner() ?? null,
      live: supervisor !== undefined && (await processMatchesStart(supervisor.pid, supervisor.started)),
      projects,
      attempts,
      activeWorkers: active.flatMap((attempt) => (attempt?.phase === ExecutionPhase.Running ? [attempt.id] : [])),
      activeReviewers: active.flatMap((attempt) => (attempt?.phase === ExecutionPhase.Reviewing ? [attempt.id] : [])),
      ...store.readUsageSnapshot(Date.now()),
    };
  } finally {
    store.close();
  }
}

export function supervisorLabel({ live, supervisor }: RuntimeStatus): string {
  if (supervisor === null) return "No supervisor recorded";
  if (!live) return "Supervisor not live";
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
    if (attempt.phase === ExecutionPhase.Complete) completed.push(attempt);
    else if (attempt.phase === ExecutionPhase.Retired) retired.push(attempt);
    else if (
      pendingDecision(attempt) !== undefined ||
      [
        ExecutionPhase.AwaitingDecision,
        ExecutionPhase.Parked,
        ExecutionPhase.Uncertain,
        ExecutionPhase.Waiting,
      ].includes(attempt.phase)
    )
      attention.push(attempt);
    else inProgress.push(attempt);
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
  return characters.length > limit ? characters.slice(0, limit - 1).join("") + "…" : characters.join("");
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
    `${String(snapshot.projects.length)} enrolled · ${String(attention.length)} need attention · ${String(inProgress.length)} other unfinished · ${String(completed.length)} complete`,
    ...(retired.length === 0 ? [] : [`${String(retired.length)} retired`]),
    ...(owner === null ? [] : [`Allocation owner recorded for ${owner.attempt} · PID ${String(owner.pid)}`]),
  ];
  const limit = 8;
  for (const attempt of unfinished.slice(0, limit)) {
    const task = attempt.bead === undefined ? "unclaimed" : excerpt(attempt.bead.id, 40);
    const decision = pendingDecision(attempt);
    const context = decision === undefined ? excerpt(attempt.message, 120) : `request ${decision.id}`;
    lines.push(`${attempt.phase} ${task} ${attempt.id}${context.length === 0 ? "" : ` · ${context}`}`);
  }
  if (unfinished.length > limit) lines.push(`+${String(unfinished.length - limit)} unfinished (see --json)`);
  return lines.join("\n");
}
