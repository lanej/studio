import { fromJson, toJson, type JsonValue } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { loadConfig } from "@lanej/indie/config.ts";
import { BeadsReader } from "@lanej/indie/integrations/beads-cli.ts";
import { producerJsonObject, projectFingerprint } from "@lanej/indie/integrations/producer-api.ts";
import {
  AccessTaskStoreResponseSchema,
  BeadsBatchSchema,
  GuardedBeadsUpdateSchema,
  type AccessTaskStoreRequest,
  TaskStoreOperation as Operation,
} from "./execution_pb.ts";

const guardedUpdate = z.looseObject({
  expected_version: z.string().min(1),
  expected_status: z.string().min(1),
  expected_assignee: z.string(),
  force_close_policy: z.literal(false).optional(),
  force_assignee_transfer: z.literal(false).optional(),
});
const guardedBatch = z.looseObject({
  items: z
    .array(
      z.discriminatedUnion("kind", [
        z.looseObject({ kind: z.literal("create") }),
        z.looseObject({ kind: z.literal("dep_add") }),
        z.looseObject({ kind: z.literal("update"), update: guardedUpdate }),
      ]),
    )
    .min(1)
    .max(100),
  force_id_prefix: z.literal(false).optional(),
  skip_per_edge_cycle_check: z.literal(false).optional(),
});

const resultField = new Map<Operation, string>([
  [Operation.CONTEXT, "context"],
  [Operation.GET, "task"],
  [Operation.GET_NATIVE, "task"],
  [Operation.LIST, "taskPage"],
  [Operation.READY, "taskPage"],
  [Operation.LIST_NATIVE, "taskPage"],
  [Operation.READY_COUNT, "readyCount"],
  [Operation.DEPENDENCIES, "dependencyPage"],
  [Operation.ISSUE_PREFIX, "issuePrefix"],
  [Operation.UPDATE, "update"],
  [Operation.APPLY, "apply"],
]);

export function taskRecordJson(value: JsonValue) {
  const { dependencies, metadata, ...fields } = producerJsonObject.parse(value);
  const metadataObject = producerJsonObject.safeParse(metadata);
  return {
    ...fields,
    ...(metadataObject.success ? { metadata: metadataObject.data } : {}),
    ...(dependencies === undefined ? {} : { relationships: { dependencies } }),
  };
}

function guardedTaskRecord(value: JsonValue) {
  const task = producerJsonObject.parse(value);
  if (task["metadata"] !== undefined && !producerJsonObject.safeParse(task["metadata"]).success) {
    throw new ConnectError("Beads returned invalid task metadata", Code.DataLoss);
  }
  return taskRecordJson(task);
}

function storeResult(request: AccessTaskStoreRequest, status: number, value: JsonValue) {
  if (!request.typedResponse) return { status, payload: fromJson(ValueSchema, value) };
  const field = status >= 400 ? "problem" : resultField.get(request.operation);
  if (field === undefined) {
    throw new ConnectError("Task-store operation has no response shape", Code.Internal);
  }
  let payload = value;
  if (field === "task") {
    payload = request.operation === Operation.GET ? guardedTaskRecord(value) : taskRecordJson(value);
  }
  if (field === "taskPage") {
    const page = request.operation === Operation.LIST_NATIVE ? { items: value } : producerJsonObject.parse(value);
    payload = { ...page, items: z.array(z.json()).parse(page["items"]).map(taskRecordJson) };
  }
  if (field === "update") {
    const update = producerJsonObject.parse(value);
    payload = { ...update, issue: taskRecordJson(z.json().parse(update["issue"])) };
  }
  return fromJson(AccessTaskStoreResponseSchema, { status, [field]: payload }, { ignoreUnknownFields: true });
}

export function validateTaskId(id: string): void {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.~-]{0,199}$/u.test(id)) {
    throw new ConnectError("Invalid task ID", Code.InvalidArgument);
  }
}

function destination(operation: Operation, id: string): { method: string; path: string } {
  switch (operation) {
    case Operation.CONTEXT:
      return { method: "GET", path: "context" };
    case Operation.LIST:
      return { method: "GET", path: "issues" };
    case Operation.READY:
      return { method: "GET", path: "ready" };
    case Operation.READY_COUNT:
      return { method: "GET", path: "ready:count" };
    case Operation.DEPENDENCIES:
      return { method: "GET", path: "dependencies" };
    case Operation.ISSUE_PREFIX:
      return { method: "GET", path: "config/issue_prefix" };
    case Operation.GET:
    case Operation.UPDATE:
      validateTaskId(id);
      return { method: operation === Operation.GET ? "GET" : "PATCH", path: `issues/${encodeURIComponent(id)}` };
    case Operation.APPLY:
      return { method: "POST", path: "issues:batchApply" };
    default:
      throw new ConnectError("Unknown Beads operation", Code.InvalidArgument);
  }
}

function upstreamBody({ body, write, operation }: AccessTaskStoreRequest) {
  if (write.case === undefined) return body;
  if (body !== undefined) {
    throw new ConnectError("Supply only the typed task-store write", Code.InvalidArgument);
  }
  if (write.case === "update" && operation === Operation.UPDATE) {
    if (!write.value.actor.trim() || write.value.operation?.patch === undefined) {
      throw new ConnectError("A typed update requires an actor and patch", Code.InvalidArgument);
    }
    const { actor, operation: patch } = producerJsonObject.parse(
      toJson(GuardedBeadsUpdateSchema, write.value, { useProtoFieldName: true }),
    );
    return { actor, ...producerJsonObject.parse(patch) };
  }
  if (write.case === "apply" && operation === Operation.APPLY) {
    if (!write.value.actor.trim()) {
      throw new ConnectError("A typed batch requires an actor", Code.InvalidArgument);
    }
    const { items, ...batch } = producerJsonObject.parse(
      toJson(BeadsBatchSchema, write.value, { useProtoFieldName: true }),
    );
    return {
      ...batch,
      items: z
        .array(producerJsonObject)
        .parse(items ?? [])
        .map((item) => {
          if (item["create"] !== undefined) return { kind: "create", create: item["create"] };
          if (item["dep_add"] !== undefined) return { kind: "dep_add", dep_add: item["dep_add"] };
          if (item["update"] !== undefined) {
            const update = producerJsonObject.parse(item["update"]);
            return {
              kind: "update",
              update: { target: update["target"], ...producerJsonObject.parse(update["operation"]) },
            };
          }
          throw new ConnectError("Each batch item must select a write", Code.InvalidArgument);
        }),
    };
  }
  throw new ConnectError("Typed write does not match the task-store operation", Code.InvalidArgument);
}

export async function accessTaskStore(request: AccessTaskStoreRequest) {
  const body = upstreamBody(request);
  const config = await loadConfig();
  if (
    request.operation === Operation.VERIFY_NATIVE ||
    request.operation === Operation.LIST_NATIVE ||
    request.operation === Operation.GET_NATIVE
  ) {
    if (!config.beads || projectFingerprint(config.beads) !== request.sourceFingerprint)
      throw new ConnectError("Native task source changed or is not configured for Producer", Code.FailedPrecondition);
    const reader = new BeadsReader(config.beads);
    if (request.operation === Operation.VERIFY_NATIVE) {
      await reader.verify();
      return { status: 204 };
    }
    const observed =
      request.operation === Operation.LIST_NATIVE ? await reader.list() : await reader.show(request.taskId);
    return storeResult(request, 200, z.json().parse(JSON.parse(JSON.stringify(observed))));
  }
  const configured = config.runtime.projects.map((project) => project.source);
  if (config.beadsService) configured.push(config.beadsService);
  const source = configured.find(
    (candidate) =>
      candidate.projectId === request.projectId && projectFingerprint(candidate) === request.sourceFingerprint,
  );
  if (!source) throw new ConnectError("Task source changed or is not configured for Producer", Code.FailedPrecondition);
  const { method, path } = destination(request.operation, request.taskId);
  if (method !== "GET" && source.reviewOnly)
    throw new ConnectError("The task source is read-only", Code.PermissionDenied);
  if (
    (request.operation === Operation.UPDATE && !guardedUpdate.safeParse(body).success) ||
    (request.operation === Operation.APPLY && !guardedBatch.safeParse(body).success)
  )
    throw new ConnectError("Beads write requires the existing revision and ownership guards", Code.InvalidArgument);
  const origin = new URL(source.url);
  if (
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash ||
    (origin.protocol !== "https:" &&
      !(origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)))
  )
    throw new ConnectError("Invalid configured Beads service origin", Code.FailedPrecondition);
  const url = new URL(`/v0/beads/${path}`, origin);
  for (const { name, value } of request.query) url.searchParams.append(name, value);
  const token = source.tokenFile === undefined ? undefined : (await readFile(source.tokenFile, "utf8")).trim();
  const headers = new Headers({ "Bd-Project-Id": source.projectId });
  if (token) headers.set("Authorization", `Bearer ${token}`);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(url, {
    method,
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 204) return { status: response.status };
  return storeResult(request, response.status, z.json().parse(await response.json()));
}
