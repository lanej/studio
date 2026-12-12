import { toJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import type { StudioConfig } from "../config.ts";
import { z } from "zod";
import { taskSchema, type Task } from "./contracts.ts";
import { TaskStoreOperation as Operation } from "../generated/producer/execution_pb.ts";
import { producerExecutionClient, producerJsonObject, projectFingerprint } from "../integrations/producer-api.ts";

type Source = NonNullable<StudioConfig["beadsService"]>;

export class ProducerBeadsReader {
  constructor(private readonly settings: NonNullable<StudioConfig["beads"]>) {}

  private async read(operation: Operation, taskId = "") {
    const { payload } = await producerExecutionClient().accessTaskStore({
      sourceFingerprint: projectFingerprint(this.settings),
      operation,
      taskId,
    });
    return payload && toJson(ValueSchema, payload);
  }

  async verify(): Promise<void> {
    await this.read(Operation.VERIFY_NATIVE);
  }

  async list(): Promise<Task[]> {
    return z.array(taskSchema).parse(await this.read(Operation.LIST_NATIVE));
  }

  async show(id: string): Promise<Task> {
    return taskSchema.parse(await this.read(Operation.GET_NATIVE, id));
  }
}

const collection = "/v0/beads";
const operations = new Map<string, Operation>([
  [`GET ${collection}/context`, Operation.CONTEXT],
  [`GET ${collection}/issues`, Operation.LIST],
  [`GET ${collection}/ready`, Operation.READY],
  [`GET ${collection}/ready:count`, Operation.READY_COUNT],
  [`GET ${collection}/dependencies`, Operation.DEPENDENCIES],
  [`GET ${collection}/config/issue_prefix`, Operation.ISSUE_PREFIX],
  [`POST ${collection}/issues:batchApply`, Operation.APPLY],
]);

function operationFor(method: string, path: string): [Operation, string] {
  const exact = operations.get(`${method} ${path}`);
  if (exact !== undefined) return [exact, ""];
  const task = /^\/v0\/beads\/issues\/([^/:]+)$/u.exec(path);
  const key = task?.[1];
  if (key !== undefined) {
    const id = decodeURIComponent(key);
    if (method === "GET") return [Operation.GET, id];
    if (method === "PATCH") return [Operation.UPDATE, id];
  }
  throw new Error("Unsupported Producer task-store operation");
}

export function taskStoreFetch(source: Source): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const [operation, taskId] = operationFor(request.method, url.pathname);
    const { status, payload } = await producerExecutionClient().accessTaskStore(
      {
        projectId: source.projectId,
        sourceFingerprint: projectFingerprint(source),
        operation,
        taskId,
        query: [...url.searchParams.entries()].map(([name, value]) => ({ name, value })),
        ...(request.body === null ? {} : { body: producerJsonObject.parse(await request.json()) }),
      },
      { signal: request.signal, timeoutMs: 35_000 },
    );
    return new Response(
      status === 204 ? null : JSON.stringify(payload === undefined ? null : toJson(ValueSchema, payload)),
      {
        status,
        headers: { "Content-Type": "application/json" },
      },
    );
  };
}
