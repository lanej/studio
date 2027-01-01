import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Code, ConnectError, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { lstatSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import { join, resolve } from "node:path";
import {
  PublicationReceiptSchema,
  PublicationRequestSchema,
  PublicationState,
  PublicationTracking,
  type PublishPullRequest,
} from "../generated/publisher/submissions_pb.ts";
import { loadConfig } from "../config.ts";
import { requireIntegration } from "./availability.ts";
import { run } from "../process.ts";
import { SchedulerService } from "../generated/publisher/scheduler_pb.ts";

function publisherState() {
  const override = process.env["PUBLISHER_STATE"] ?? process.env["OCTO_MANAGER_STATE"];
  if (override !== undefined) {
    return resolve(override);
  }

  const canonical = join(homedir(), ".local/state/publisher");
  const legacy = join(homedir(), ".local/state/octo-manager");
  if (lstatSync(legacy, { throwIfNoEntry: false }) === undefined) {
    return canonical;
  }

  if (lstatSync(canonical, { throwIfNoEntry: false }) === undefined) {
    return legacy;
  }

  const resolved = realpathSync(canonical);
  if (resolved === realpathSync(legacy)) {
    return resolved;
  }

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
      throw new Error(
        "Expected a private Publisher socket and state directory owned by the current user",
      );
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
  if (apiVersion !== 2) {
    throw new ConnectError("Indie requires Publisher API v2", Code.FailedPrecondition);
  }

  return client;
}

const legacyPublicationStates = {
  pending: PublicationState.PENDING,
  published: PublicationState.PUBLISHED,
  failed: PublicationState.FAILED,
  uncertain: PublicationState.UNCERTAIN,
};
const legacyTrackingStates = {
  pending: PublicationTracking.PENDING,
  active: PublicationTracking.ACTIVE,
  unavailable: PublicationTracking.UNAVAILABLE,
};
const legacyReceipt = z.object({
  id: z.string().min(1),
  state: z.enum(["pending", "published", "failed", "uncertain"]),
  url: z.string().nullish(),
  tracking: z.enum(["pending", "active", "unavailable"]).optional(),
  error: z.object({ code: z.string(), fix: z.string() }).optional(),
});

type PublicationOperation =
  | { case: "publish"; value: Omit<PublishPullRequest, "$typeName"> }
  | { case: "receiptId"; value: string };

function unsupportedPublicationRequest(stderr: string) {
  const diagnostic = z.object({
    ok: z.literal(false),
    command: z.literal("publication"),
    error: z.object({ message: z.literal("error: unknown command 'request'") }),
  });
  try {
    return diagnostic.safeParse(JSON.parse(stderr)).success;
  } catch {
    return false;
  }
}

async function legacyPublicationRequest(
  executable: string,
  operation: PublicationOperation,
  context: { cwd: string; env: NodeJS.ProcessEnv; state: string },
) {
  const invoke = async (args: string[]) =>
    legacyReceipt.parse(
      JSON.parse(
        await run(executable, [...args, "--json", "--state", context.state], {
          cwd: context.cwd,
          env: context.env,
        }),
      ),
    );
  let result: z.infer<typeof legacyReceipt>;
  if (operation.case === "receiptId") {
    result = await invoke(["publication", "show", operation.value]);
  } else {
    const { requestId, title, body, base, branch, expectedHead, piSessionId } = operation.value;
    const directory = await mkdtemp(join(tmpdir(), "studio-publication-"));
    try {
      const draft = join(directory, "draft.md");
      await writeFile(draft, body, { mode: 0o600, flag: "wx" });
      result = await invoke([
        "pr",
        "publish",
        "--title",
        title,
        "--body-file",
        draft,
        "--base",
        base,
        "--head",
        branch,
        "--expected-head",
        expectedHead,
        "--request-id",
        requestId,
        "--track",
        "--harness",
        "pi",
        "--endpoint",
        "local",
        "--thread-id",
        piSessionId,
      ]);
    } finally {
      await rm(directory, { recursive: true });
    }
  }

  return create(PublicationReceiptSchema, {
    id: result.id,
    state: legacyPublicationStates[result.state],
    url: result.url ?? undefined,
    tracking:
      result.tracking === undefined
        ? PublicationTracking.UNSPECIFIED
        : legacyTrackingStates[result.tracking],
    failure:
      result.error === undefined
        ? undefined
        : { code: result.error.code, detail: result.error.fix },
  });
}

export async function publicationRequest(cwd: string, operation: PublicationOperation) {
  const executable = await requireIntegration(await loadConfig(), "publisher");
  const state = publisherState();
  const input = toBinary(PublicationRequestSchema, create(PublicationRequestSchema, { operation }));
  const env = {
    ...process.env,
    PUBLISHER_AGENT: "0",
    OCTO_MANAGER_AGENT: "0",
    CODEX_THREAD_ID: undefined,
    PUBLISHER_AGENT_ID: undefined,
    OCTO_MANAGER_AGENT_ID: undefined,
  };
  const processHandle = Bun.spawn(
    [executable, "publication", "request", "--json", "--state", state],
    {
      cwd,
      env,
      stdin: input,
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(30_000),
    },
  );
  const [code, stdout, stderr] = await Promise.all([
    processHandle.exited,
    new Response(processHandle.stdout).bytes(),
    new Response(processHandle.stderr).text(),
  ]);
  if (code !== 0) {
    if (code === 1 && stdout.byteLength === 0 && unsupportedPublicationRequest(stderr)) {
      return legacyPublicationRequest(executable, operation, { cwd, env, state });
    }

    const detail = stderr.trim();
    if (detail !== "") {
      throw new Error(detail);
    }

    const output = new TextDecoder().decode(stdout).trim();
    if (output !== "") {
      throw new Error(output);
    }

    throw new Error("Publisher did not confirm the request");
  }

  return fromBinary(PublicationReceiptSchema, stdout);
}
