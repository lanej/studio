import { fromJson, type JsonValue } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { loadConfig } from "@lanej/indie/config.ts";
import { BeadsReader } from "@lanej/indie/integrations/beads-cli.ts";
import { projectFingerprint } from "@lanej/indie/integrations/producer-api.ts";
import { type AccessTaskStoreRequest, TaskStoreOperation as Operation } from "./execution_pb.ts";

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

export async function accessTaskStore(request: AccessTaskStoreRequest) {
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
    return { status: 200, payload: fromJson(ValueSchema, JSON.parse(JSON.stringify(observed)) as JsonValue) };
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
    (request.operation === Operation.UPDATE && !guardedUpdate.safeParse(request.body).success) ||
    (request.operation === Operation.APPLY && !guardedBatch.safeParse(request.body).success)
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
  if (request.body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(url, {
    method,
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
  });
  return {
    status: response.status,
    ...(response.status === 204 ? {} : { payload: fromJson(ValueSchema, (await response.json()) as JsonValue) }),
  };
}
