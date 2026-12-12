import { create, toBinary, toJsonString } from "@bufbuild/protobuf";
import { pendingDecision, type Execution } from "@lanej/indie/execution/store.ts";
import { readProducerStatus } from "@lanej/indie/execution/status.ts";
import { producerJsonObject } from "@lanej/indie/integrations/producer-api.ts";
import { GetStatusResponseSchema, SchedulerState } from "./execution_pb.ts";

export function protobufStruct(value: unknown) {
  return producerJsonObject.parse(JSON.parse(JSON.stringify(value)));
}

export function attemptSummary(attempt: Execution) {
  return {
    attemptId: attempt.id,
    projectId: attempt.project,
    phase: attempt.phase,
    message: attempt.message.length > 4096 ? attempt.message.slice(0, 4095) + "…" : attempt.message,
    taskId: attempt.bead?.id,
    decisionId: pendingDecision(attempt)?.id,
  };
}

export async function executionStatus(includeDashboard: boolean, pendingSubmissions: number) {
  const snapshot = await readProducerStatus(includeDashboard);
  const response = create(GetStatusResponseSchema, {
    scheduler: !snapshot.running
      ? SchedulerState.STOPPED
      : snapshot.stopping
        ? SchedulerState.STOPPING
        : SchedulerState.RUNNING,
    queuedAttempts: snapshot.queuedAttempts,
    activeAttemptIds: snapshot.activeAttemptIds,
    pendingSubmissions,
  });
  if (snapshot.dashboard === undefined) return response;
  response.dashboard = protobufStruct(snapshot.dashboard);
  response.omittedAttempts = Math.max(0, snapshot.retainedAttempts - snapshot.dashboard.attempts.length);
  const budget = 6 * 1024 * 1024;
  if (
    toBinary(GetStatusResponseSchema, response).byteLength > budget ||
    Buffer.byteLength(toJsonString(GetStatusResponseSchema, response)) > budget
  ) {
    response.dashboard = undefined;
    response.omittedAttempts = snapshot.retainedAttempts;
  }
  return response;
}
