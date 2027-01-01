import { createClient, Code, ConnectError } from "@connectrpc/connect";
import { toJson, type JsonValue } from "@bufbuild/protobuf";
import { createConnectTransport } from "@connectrpc/connect-node";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { stateDirectory } from "../config/state.ts";
import {
  ExecutionService,
  TaskRecordSchema,
  type TaskRecord,
  type AnswerDecisionResponse,
  type ChangeTaskResponse,
} from "../generated/producer/execution_pb.ts";
import type { RuntimeProject } from "../execution/target.ts";
import { beadSchema } from "../tasks/service-contracts.ts";

export const producerJsonObject = z.record(z.string(), z.json());
export const producerRequestLimitBytes = 1024 * 1024;

const decisionReceipt = z.object({
  attempt: z.uuid(),
  request: z.uuid(),
  answeredAt: z.iso.datetime(),
});

export function decodeDecisionReceipt(response: AnswerDecisionResponse) {
  const { receipt } = response;
  if (receipt !== undefined) {
    return decisionReceipt.parse({
      attempt: receipt.attemptId,
      request: receipt.decisionId,
      answeredAt: receipt.answeredAt,
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-deprecated -- Older Producers return the original receipt field.
  return decisionReceipt.parse(response.result);
}

export function decodeProducerTask(response: Pick<ChangeTaskResponse, "record" | "task">) {
  const { record } = response;
  if (record !== undefined) {
    return beadSchema.parse(taskRecordBodyFromProto(record));
  }

  // eslint-disable-next-line @typescript-eslint/no-deprecated -- Older Producers return the original task field.
  const task = response.task;
  return task === undefined ? undefined : beadSchema.parse(task);
}

export function taskRecordBody(value: JsonValue | undefined) {
  const { relationships, ...record } = producerJsonObject.parse(value);

  return relationships === undefined
    ? record
    : { ...record, ...producerJsonObject.parse(relationships) };
}

export function taskRecordBodyFromProto(record: TaskRecord) {
  return taskRecordBody(
    toJson(TaskRecordSchema, record, { useProtoFieldName: true, alwaysEmitImplicit: true }),
  );
}

export function producerSocket(): string {
  return resolve(
    process.env["STUDIO_PRODUCER_SOCKET"] ?? join(stateDirectory(), "producer-api", "control.sock"),
  );
}

export function producerExecutionClient(path = producerSocket()) {
  const requested = resolve(path);
  let socketPath: string;
  try {
    const directory = realpathSync(dirname(requested));
    socketPath = join(directory, basename(requested));
    const parent = lstatSync(directory);
    const socket = lstatSync(socketPath);
    const uid = process.geteuid?.();
    if (
      !parent.isDirectory() ||
      parent.uid !== uid ||
      (parent.mode & 0o077) !== 0 ||
      !socket.isSocket() ||
      socket.uid !== uid ||
      (socket.mode & 0o077) !== 0
    ) {
      throw new Error("Expected a private Producer socket and directory owned by the current user");
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new ConnectError(
        "Producer API is unavailable. Run producer api start.",
        Code.Unavailable,
      );
    }

    throw error;
  }

  return createClient(
    ExecutionService,
    createConnectTransport({
      httpVersion: "1.1",
      baseUrl: "http://localhost",
      useBinaryFormat: true,
      nodeOptions: { socketPath, agent: false },
      defaultTimeoutMs: 30_000,
    }),
  );
}

export function projectFingerprint(project: unknown): string {
  const serialized = JSON.stringify(project, (_key, value: unknown): unknown =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
  return createHash("sha256").update(serialized).digest("hex");
}

export async function inspectProducerTask(
  source: RuntimeProject["source"],
  taskId: string,
  options: { signal?: AbortSignal | undefined; socket?: string } = {},
) {
  const response = await producerExecutionClient(options.socket)
    .inspectTask(
      { projectId: source.projectId, taskId, sourceFingerprint: projectFingerprint(source) },
      options.signal === undefined ? undefined : { signal: options.signal },
    )
    .catch((error: unknown) => {
      if (error instanceof ConnectError && error.code === Code.Unimplemented) {
        throw new Error("Update Producer and restart its control API to inspect enrolled tasks.", {
          cause: error,
        });
      }

      throw error;
    });
  const bead = decodeProducerTask(response);
  if (bead === undefined) {
    throw new Error("Producer did not return the requested task");
  }

  if (bead.id !== taskId) {
    throw new Error("Producer returned a different task");
  }

  return { bead, blocked: response.blocked };
}
