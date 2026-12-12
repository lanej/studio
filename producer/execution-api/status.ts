import { pendingDecision, type Execution } from "@lanej/indie/execution/store.ts";
import { producerExecutionClient, producerJsonObject } from "@lanej/indie/integrations/producer-api.ts";
import { readRuntimeStatus, runtimeStatusSchema, type RuntimeStatus } from "../runtime/status.ts";
import { SchedulerState } from "./execution_pb.ts";

export function protobufStruct(value: unknown) {
  return producerJsonObject.parse(JSON.parse(JSON.stringify(value)));
}

export function attemptSummary(attempt: Execution) {
  return {
    attemptId: attempt.id,
    projectId: attempt.project,
    phase: attempt.phase,
    message: attempt.message,
    taskId: attempt.bead?.id,
    decisionId: pendingDecision(attempt)?.id,
  };
}

export async function executionStatus() {
  const snapshot = await readRuntimeStatus();
  return {
    scheduler: !snapshot.live
      ? SchedulerState.STOPPED
      : snapshot.supervisor?.stop === true
        ? SchedulerState.STOPPING
        : SchedulerState.RUNNING,
    queuedAttempts: snapshot.attempts.filter((attempt) => attempt.phase === "queued").length,
    activeAttemptIds: [...snapshot.activeWorkers, ...snapshot.activeReviewers],
    dashboard: protobufStruct(snapshot),
  };
}

export async function runtimeStatusOverSocket(path?: string): Promise<RuntimeStatus> {
  const result = await producerExecutionClient(path).getStatus({});
  if (!result.dashboard) throw new Error("Producer API did not return a dashboard snapshot");
  const schedulerState =
    result.scheduler === SchedulerState.RUNNING
      ? "running"
      : result.scheduler === SchedulerState.STOPPING
        ? "stopping"
        : "stopped";
  return {
    ...runtimeStatusSchema.parse(result.dashboard),
    schedulerState,
    pendingSubmissions: result.pendingSubmissions,
  };
}
