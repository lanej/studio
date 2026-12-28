import { create, fromJson, toBinary, toJsonString } from "@bufbuild/protobuf";
import { pendingDecision, type Execution } from "@lanej/indie/execution/store.ts";
import { readProducerStatus } from "@lanej/indie/execution/status.ts";
import { producerJsonObject } from "@lanej/indie/integrations/producer-api.ts";
import { z } from "zod";
import { DashboardSnapshotSchema, GetStatusResponseSchema, SchedulerState } from "./execution_pb.ts";
import { taskRecordJson } from "./task-store.ts";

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

export async function executionStatus(includeDashboard: boolean, pendingSubmissions: number, typedDashboard = false) {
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
    typedPayloads: true,
    pinnedGuidance: true,
  });
  if (snapshot.dashboard === undefined) return response;
  const dashboard = protobufStruct(snapshot.dashboard);
  if (typedDashboard) {
    const attempts = z
      .array(producerJsonObject)
      .parse(dashboard["attempts"])
      .map(({ bead, ...attempt }) => ({
        ...attempt,
        ...(bead === undefined ? {} : { bead: taskRecordJson(bead) }),
      }));
    response.snapshot = fromJson(DashboardSnapshotSchema, { ...dashboard, attempts }, { ignoreUnknownFields: true });
  } else {
    response.dashboard = dashboard;
  }
  response.omittedAttempts = Math.max(0, snapshot.retainedAttempts - snapshot.dashboard.attempts.length);
  const budget = 6 * 1024 * 1024;
  if (
    toBinary(GetStatusResponseSchema, response).byteLength > budget ||
    Buffer.byteLength(toJsonString(GetStatusResponseSchema, response)) > budget
  ) {
    response.dashboard = undefined;
    response.snapshot = undefined;
    response.omittedAttempts = snapshot.retainedAttempts;
  }
  return response;
}
