import { fromJson } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { loadConfig } from "@lanej/indie/config.ts";
import { effectiveMergePolicy } from "@lanej/indie/execution/policy.ts";
import { ExecutionStore } from "@lanej/indie/execution/store.ts";
import { projectFingerprint } from "@lanej/indie/integrations/producer-api.ts";
import { z } from "zod";
import {
  TaskDecisionAttemptSchema,
  type ListTaskDecisionsRequest,
  type SetProjectMergePolicyRequest,
} from "./execution_pb.ts";
import { validateTaskId } from "./task-store.ts";
import { protobufStruct } from "./status.ts";

export function taskDecisions(store: ExecutionStore, request: ListTaskDecisionsRequest) {
  const { projectId, taskIds, afterAttemptId } = request;
  z.uuid().parse(projectId);
  if (taskIds.length > 64) throw new ConnectError("Select at most 64 tasks", Code.InvalidArgument);
  for (const id of taskIds) validateTaskId(id);
  const targets = new Set(taskIds);
  const matches = store
    .attempts()
    .filter(
      (row) =>
        row.project === projectId &&
        row.bead !== undefined &&
        targets.has(row.bead.id) &&
        (row.operatorDecisions?.length ?? 0) > 0,
    );
  const offset = afterAttemptId === "" ? 0 : matches.findIndex(({ id }) => id === afterAttemptId) + 1;
  if (afterAttemptId !== "" && offset === 0) {
    throw new ConnectError("The decision page cursor is no longer retained", Code.FailedPrecondition);
  }
  const page = matches.slice(offset, offset + 16);
  return {
    attempts: page.map(({ id, bead, phase, revision, operatorDecisions }) =>
      fromJson(
        TaskDecisionAttemptSchema,
        protobufStruct({
          id,
          taskId: bead?.id,
          phase,
          revision,
          operatorDecisions,
          bead:
            bead === undefined
              ? undefined
              : {
                  id: bead.id,
                  title: bead.title,
                  description: bead.description,
                  acceptance_criteria: bead.acceptance_criteria,
                  status: bead.status,
                  revision: bead.revision,
                },
        }),
      ),
    ),
    nextAttemptId: offset + page.length < matches.length ? (page.at(-1)?.id ?? "") : "",
  };
}

export async function projectMergePolicy(projectId: string, change?: SetProjectMergePolicyRequest) {
  z.uuid().parse(projectId);
  const config = await loadConfig();
  const store = new ExecutionStore();
  try {
    if (change !== undefined) {
      const project = config.runtime.projects.find(({ source }) => source.projectId === projectId);
      if (!project || projectFingerprint(project.source) !== change.sourceFingerprint) {
        throw new ConnectError("The runtime project authority changed", Code.FailedPrecondition);
      }
      const { actor, reason, action } = change;
      const audit = z
        .object({ actor: z.string().trim().min(1).max(200), reason: z.string().trim().min(1).max(2000) })
        .safeParse({ actor, reason });
      if (!audit.success || action.case === undefined || (action.case === "restoreDefault" && !action.value)) {
        throw new ConnectError("Specify a merge policy change, actor, and reason", Code.InvalidArgument);
      }
      store.setOverride(
        projectId,
        action.case === "enabled" ? { ...audit.data, enabled: action.value, at: new Date().toISOString() } : undefined,
        audit.data,
      );
    }
    const policy = effectiveMergePolicy(projectId, config, store.override(projectId));
    return { policy: { ...policy, override: policy.override ?? undefined } };
  } finally {
    store.close();
  }
}
