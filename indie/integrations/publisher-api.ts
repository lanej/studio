import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { PublicationReceiptSchema, PublicationRequestSchema } from "../generated/publisher/submissions_pb.ts";
import { loadConfig } from "../config.ts";
import { requireIntegration } from "./availability.ts";
import { SchedulerService } from "../generated/publisher/scheduler_pb.ts";

function publisherState() {
  const override = process.env["PUBLISHER_STATE"] ?? process.env["OCTO_MANAGER_STATE"];
  if (override !== undefined) return resolve(override);
  const canonical = join(homedir(), ".local/state/publisher");
  const legacy = join(homedir(), ".local/state/octo-manager");
  if (lstatSync(legacy, { throwIfNoEntry: false }) === undefined) return canonical;
  if (lstatSync(canonical, { throwIfNoEntry: false }) === undefined) return legacy;
  const resolved = realpathSync(canonical);
  if (resolved === realpathSync(legacy)) return resolved;
  throw new ConnectError(
    "Publisher found both state directories. Set PUBLISHER_STATE to the coordinator's state.",
    Code.FailedPrecondition,
  );
}

export async function publisherClient() {
  const configured = publisherState();
  let socketPath: string;
  try {
    const directory = realpathSync(configured);
    socketPath = join(directory, "run.sock");
    const parent = lstatSync(directory);
    const socket = lstatSync(socketPath);
    const uid = process.geteuid?.();
    if (
      uid === undefined ||
      !parent.isDirectory() ||
      parent.uid !== uid ||
      (parent.mode & 0o077) !== 0 ||
      !socket.isSocket() ||
      socket.uid !== uid ||
      (socket.mode & 0o077) !== 0
    ) {
      throw new Error("Expected a private Publisher socket and state directory owned by the current user");
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw new ConnectError("Publisher's control socket is unavailable", Code.Unavailable);
    }
    throw error;
  }
  const client = createClient(
    SchedulerService,
    createConnectTransport({
      httpVersion: "1.1",
      baseUrl: "http://localhost",
      useBinaryFormat: true,
      nodeOptions: { socketPath, agent: false },
      defaultTimeoutMs: 15_000,
    }),
  );
  const { apiVersion } = await client.getServerInfo({});
  if (apiVersion !== 2) throw new ConnectError("Indie requires Publisher API v2", Code.FailedPrecondition);
  return client;
}

export async function publicationRequest(
  cwd: string,
  operation: NonNullable<MessageInitShape<typeof PublicationRequestSchema>["operation"]>,
) {
  const executable = await requireIntegration(await loadConfig(), "publisher");
  const input = toBinary(PublicationRequestSchema, create(PublicationRequestSchema, { operation }));
  const processHandle = Bun.spawn([executable, "publication", "request"], {
    cwd,
    env: {
      ...process.env,
      PUBLISHER_AGENT: "0",
      OCTO_MANAGER_AGENT: "0",
      CODEX_THREAD_ID: undefined,
      PUBLISHER_AGENT_ID: undefined,
      OCTO_MANAGER_AGENT_ID: undefined,
    },
    stdin: input,
    stdout: "pipe",
    stderr: "pipe",
    signal: AbortSignal.timeout(30_000),
  });
  const [code, stdout, stderr] = await Promise.all([
    processHandle.exited,
    new Response(processHandle.stdout).bytes(),
    new Response(processHandle.stderr).text(),
  ]);
  if (code !== 0) {
    const detail = stderr.trim();
    if (detail !== "") throw new Error(detail);
    const output = new TextDecoder().decode(stdout).trim();
    if (output !== "") throw new Error(output);
    throw new Error("Publisher did not confirm the request");
  }
  return fromBinary(PublicationReceiptSchema, stdout);
}
