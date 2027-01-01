import { fromJson, toJson, type JsonValue } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import type { StudioConfig } from "../config.ts";
import { z } from "zod";
import { taskSchema, type Task } from "./contracts.ts";
import {
  AccessTaskStoreRequestSchema,
  AccessTaskStoreResponseSchema,
  TaskStoreOperation as Operation,
  type AccessTaskStoreResponse,
} from "../generated/producer/execution_pb.ts";
import {
  producerExecutionClient,
  producerJsonObject,
  projectFingerprint,
  taskRecordBody,
} from "../integrations/producer-api.ts";

type Source = NonNullable<StudioConfig["beadsService"]>;

function decodeResult(response: AccessTaskStoreResponse) {
  const selected = response.result.case;
  if (selected === undefined) {
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- Earlier Producers have one value response.
    const legacy = response.payload;
    return legacy && toJson(ValueSchema, legacy);
  }

  const field = AccessTaskStoreResponseSchema.fields.find(
    ({ localName }) => localName === selected,
  );
  if (!field) {
    throw new Error("Unknown Producer task-store result");
  }

  const body = producerJsonObject.parse(
    toJson(AccessTaskStoreResponseSchema, response, {
      alwaysEmitImplicit: true,
      useProtoFieldName: true,
    }),
  );
  const payload = body[field.name];
  if (selected === "task") {
    return taskRecordBody(payload);
  }

  if (selected === "taskPage") {
    const page = producerJsonObject.parse(payload);
    return { ...page, items: z.array(z.json()).parse(page["items"]).map(taskRecordBody) };
  }

  if (selected === "update") {
    const update = producerJsonObject.parse(payload);
    return { ...update, issue: taskRecordBody(update["issue"]) };
  }

  return payload;
}

export class ProducerBeadsReader {
  constructor(private readonly settings: NonNullable<StudioConfig["beads"]>) {}

  private async read(operation: Operation, taskId = "") {
    const result = await producerExecutionClient().accessTaskStore({
      sourceFingerprint: projectFingerprint(this.settings),
      operation,
      taskId,
      typedResponse: true,
    });
    const payload = decodeResult(result);

    return operation === Operation.LIST_NATIVE && result.result.case === "taskPage"
      ? producerJsonObject.parse(payload)["items"]
      : payload;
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
  if (exact !== undefined) {
    return [exact, ""];
  }

  const task = /^\/v0\/beads\/issues\/([^/:]+)$/u.exec(path);
  const key = task?.[1];
  if (key !== undefined) {
    const id = decodeURIComponent(key);
    if (method === "GET") {
      return [Operation.GET, id];
    }

    if (method === "PATCH") {
      return [Operation.UPDATE, id];
    }
  }

  throw new Error("Unsupported Producer task-store operation");
}

const batchItem = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("create"), create: producerJsonObject }),
  z.strictObject({ kind: z.literal("update"), update: producerJsonObject }),
  z.strictObject({ kind: z.literal("dep_add"), dep_add: producerJsonObject }),
]);

function batchItemMessage(item: z.infer<typeof batchItem>): JsonValue {
  switch (item.kind) {
    case "create":
      return { create: item.create };
    case "update": {
      const { target, ...operation } = item.update;
      return { update: { ...(target === undefined ? {} : { target }), operation } };
    }
    case "dep_add":
      return { dep_add: item.dep_add };
  }
}

function writeMessage(operation: Operation, value: unknown) {
  const body = producerJsonObject.parse(value);
  if (operation === Operation.UPDATE) {
    const { actor, ...patch } = body;
    const update = { ...(actor === undefined ? {} : { actor }), operation: patch };
    return fromJson(AccessTaskStoreRequestSchema, { update }).write;
  }

  if (operation === Operation.APPLY) {
    const { items, ...batch } = body;
    const apply = { ...batch, items: z.array(batchItem).parse(items).map(batchItemMessage) };
    return fromJson(AccessTaskStoreRequestSchema, { apply }).write;
  }

  throw new Error("This Producer task-store operation does not accept a write body");
}

export function taskStoreFetch(
  source: Source,
  socket?: string,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const [operation, taskId] = operationFor(request.method, url.pathname);
    const client = producerExecutionClient(socket);
    let write: ReturnType<typeof writeMessage> | undefined;
    let legacy: z.infer<typeof producerJsonObject> | undefined;
    if (request.body !== null) {
      const body = producerJsonObject.parse(await request.json());
      const capabilities = await client.getStatus(
        { includeDashboard: false },
        { signal: request.signal },
      );
      if (capabilities.typedPayloads) {
        write = writeMessage(operation, body);
      } else {
        legacy = body;
      }
    }

    const response = await client.accessTaskStore(
      {
        projectId: source.projectId,
        sourceFingerprint: projectFingerprint(source),
        operation,
        taskId,
        query: [...url.searchParams.entries()].map(([name, value]) => ({ name, value })),
        typedResponse: true,
        ...(write === undefined ? {} : { write }),
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- Earlier Producers only accept body.
        ...(legacy === undefined ? {} : { body: legacy }),
      },
      { signal: request.signal, timeoutMs: 35_000 },
    );

    return new Response(
      response.status === 204 ? null : JSON.stringify(decodeResult(response) ?? null),
      {
        status: response.status,
        headers: { "Content-Type": "application/json" },
      },
    );
  };
}
