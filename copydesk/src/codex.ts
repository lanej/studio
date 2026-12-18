import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { create, equals, fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { conversationDirectory, receiptFor, renderSubmission, validateSubmission } from "./conversation.js";
import {
  ConversationSubmissionSchema,
  SessionDescriptionSchema,
  SessionIdentitySchema,
  SubmissionState,
  type ConversationSubmission,
  type SessionDescription,
  type SessionIdentity,
  type SubmissionReceipt,
} from "./generated/conversation/v1/conversation_pb.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
const object = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error("Invalid native Codex response");
  return value;
};
const items = (value: unknown): unknown[] => {
  if (!Array.isArray(value)) throw new Error("Invalid native Codex list");
  return value;
};
const text = (value: unknown): string => {
  if (typeof value !== "string") throw new Error("Invalid native Codex text");
  return value;
};

function socketPath() {
  return join(process.env["CODEX_HOME"] ?? join(homedir(), ".codex"), "app-server-control", "app-server-control.sock");
}
async function socketIdentity(path: string) {
  const stat = await lstat(path);
  if (!stat.isSocket() || stat.uid !== process.getuid?.()) throw new Error("Codex endpoint not owned by this user");
  return `${String(stat.dev)}:${String(stat.ino)}:${String(stat.birthtimeMs)}`;
}

/** Native app-server JSON-RPC over its existing Unix WebSocket. No start/resume or approvals. */
export class CodexSocket {
  private readonly ws: WebSocket;
  private seq = 0;
  private readonly ready: Promise<void>;
  private readonly pending = new Map<number, (value: unknown, error?: Error) => void>();
  constructor(path: string) {
    this.ws = new WebSocket("ws://localhost", {
      createConnection: () => connect({ path }),
      maxPayload: 4 * 1024 * 1024,
      handshakeTimeout: 3000,
      perMessageDeflate: false,
    });
    this.ws.on("message", (data) => {
      try {
        const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
        const reply = object(JSON.parse(bytes.toString("utf8")));
        if (typeof reply["id"] !== "number") return;
        const handler = this.pending.get(reply["id"]);
        if (handler)
          handler(
            reply["result"],
            reply["error"] !== undefined && reply["error"] !== null
              ? new Error("Codex rejected the native request")
              : undefined,
          );
      } catch {
        /* Malformed messages cannot establish admission. */
      }
    });
    const fail = () => {
      for (const done of this.pending.values()) done(undefined, new Error("Codex connection lost"));
    };
    this.ws.on("error", fail);
    this.ws.on("close", fail);
    this.ready = new Promise<void>((resolve, reject) => {
      this.ws.once("open", resolve);
      this.ws.once("error", reject);
    }).then(async () => {
      await this.call("initialize", {
        clientInfo: { name: "copydesk", title: "Copydesk", version: "0.1.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      this.ws.send(JSON.stringify({ method: "initialized" }));
    });
    void this.ready.catch(() => {});
  }
  private call(method: string, params: object): Promise<unknown> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Codex unavailable"));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const done = (result: unknown, error?: Error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => {
        done(undefined, new Error("Codex native request timed out"));
      }, 3000);
      this.pending.set(id, done);
      this.ws.send(JSON.stringify({ id, method, params }), (error) => {
        if (error) done(undefined, error);
      });
    });
  }
  async request(method: string, params: object): Promise<unknown> {
    await this.ready;
    return this.call(method, params);
  }
  close() {
    this.ws.terminate();
  }
}

async function describe(thread: Record<string, unknown>, generation: string): Promise<SessionDescription> {
  const status = object(thread["status"])["type"];
  const project = await realpath(text(thread["cwd"]));
  const id = text(thread["id"]);
  return create(SessionDescriptionSchema, {
    identity: { provider: "codex", project, conversationId: id, generation },
    title: typeof thread["name"] === "string" ? thread["name"] : "",
    available: status === "active" || status === "idle",
    reason: status === "idle" ? "Native queue may require the owning UI to start the turn" : "",
  });
}

export async function listCodexSessions(path = socketPath()): Promise<SessionDescription[]> {
  const generation = await socketIdentity(path);
  const conn = new CodexSocket(path);
  try {
    const sessions: SessionDescription[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      const result = object(
        await conn.request("thread/list", {
          archived: false,
          limit: 100,
          ...(cursor !== undefined && cursor !== "" ? { cursor } : {}),
          sourceKinds: ["cli", "vscode", "appServer", "unknown"],
        }),
      );
      for (const candidate of items(result["data"])) {
        try {
          const session = await describe(object(candidate), generation);
          if (!session.available || !session.identity) continue;
          // Native queue support is mandatory for this adapter.
          await conn.request("thread/queue/list", { threadId: session.identity.conversationId, limit: 1 });
          sessions.push(session);
        } catch {
          /* Unsupported or no longer loaded threads are not selectable. */
        }
      }
      if (result["nextCursor"] === undefined || result["nextCursor"] === null || result["nextCursor"] === "") break;
      cursor = text(result["nextCursor"]);
    }
    return sessions;
  } finally {
    conn.close();
  }
}

async function guard(conn: CodexSocket, path: string, target: SessionIdentity) {
  if (target.provider !== "codex" || (await socketIdentity(path)) !== target.generation)
    throw new Error("Codex endpoint generation changed");
  const thread = object(
    object(await conn.request("thread/read", { threadId: target.conversationId, includeTurns: false }))["thread"],
  );
  const description = await describe(thread, target.generation);
  if (
    thread["archived"] === true ||
    !description.available ||
    !description.identity ||
    !equals(SessionIdentitySchema, description.identity, target)
  )
    throw new Error("Codex target changed or is unloaded");
}

function inputText(value: unknown): string {
  return items(value)
    .map((part) => {
      const entry = object(part);
      if (entry["type"] !== "text") throw new Error("Expected text input");
      return text(entry["text"]);
    })
    .join("");
}

async function lookup(conn: CodexSocket, submission: ConversationSubmission): Promise<SubmissionReceipt> {
  const threadId = submission.target?.conversationId;
  const body = renderSubmission(submission);
  const id = submission.requestId;
  // Bounded positive evidence only; absence does not authorize replay.
  const queue = object(await conn.request("thread/queue/list", { threadId, limit: 100 }));
  for (const item of items(queue["data"])) {
    const row = object(item);
    if (row["clientUserMessageId"] === id && inputText(row["input"]) === body)
      return receiptFor(
        submission,
        SubmissionState.QUEUED,
        "Accepted by native Codex queue; consumption is not yet confirmed",
      );
  }
  const history = object(
    await conn.request("thread/turns/list", { threadId, limit: 50, sortDirection: "desc", itemsView: "summary" }),
  );
  for (const item of items(history["data"])) {
    const turn = object(item);
    const entries = items(turn["items"]).map(object);
    const admitted = entries.findIndex(
      (entry) => entry["type"] === "userMessage" && entry["clientId"] === id && inputText(entry["content"]) === body,
    );
    if (admitted < 0) continue;
    const response = entries
      .slice(admitted + 1)
      .findLast(
        (entry) =>
          entry["type"] === "agentMessage" &&
          typeof entry["text"] === "string" &&
          entry["text"].trim() !== "" &&
          typeof entry["id"] === "string",
      );
    const result = receiptFor(submission, SubmissionState.AWAITING);
    if (turn["status"] === "completed" && response !== undefined) {
      result.state = SubmissionState.ANSWERED;
      result.responseId = text(response["id"]);
    }
    return result;
  }
  return receiptFor(
    submission,
    SubmissionState.UNCERTAIN,
    "No positive native queue or transcript evidence; do not replay",
  );
}

async function journalPath(id: string): Promise<string> {
  const path = conversationDirectory();
  await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error("Conversation journal is not private");
  return join(path, "codex-" + createHash("sha256").update(id).digest("hex") + ".json");
}

export async function codexSubmission(
  submission: ConversationSubmission,
  send: boolean,
  path = socketPath(),
): Promise<SubmissionReceipt> {
  validateSubmission(submission);
  if (!submission.target) throw new Error("Missing Codex target");
  const conn = new CodexSocket(path);
  try {
    await guard(conn, path, submission.target);
    const journal = await journalPath(submission.requestId);
    const frozen = toJsonString(ConversationSubmissionSchema, submission);
    if (!send) {
      if ((await readFile(journal, "utf8")) !== frozen)
        throw new Error("Submission identity differs from retained input");
      return await lookup(conn, submission);
    }
    // Retain the exact input before an effect; a duplicate can only reconcile, never resend.
    try {
      await writeFile(journal, frozen, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
      if ((await readFile(journal, "utf8")) !== frozen) throw new Error("Request ID reused with different input");
      return await lookup(conn, submission);
    }
    try {
      await guard(conn, path, submission.target);
      const result = object(
        await conn.request("thread/queue/add", {
          threadId: submission.target.conversationId,
          clientUserMessageId: submission.requestId,
          input: [{ type: "text", text: renderSubmission(submission), text_elements: [] }],
        }),
      );
      const queued = object(result["queuedSubmission"]);
      if (
        queued["clientUserMessageId"] !== submission.requestId ||
        inputText(queued["input"]) !== renderSubmission(submission)
      )
        throw new Error("Native queue receipt does not match the intended input");
      return receiptFor(
        submission,
        SubmissionState.QUEUED,
        "Accepted by native Codex queue; consumption is not yet confirmed",
      );
    } catch {
      return receiptFor(
        submission,
        SubmissionState.UNCERTAIN,
        "Codex admission is uncertain; inspect the owning thread before retrying",
      );
    }
  } finally {
    conn.close();
  }
}

export function decodeCodexSubmission(value: string): ConversationSubmission {
  return fromJsonString(ConversationSubmissionSchema, value);
}
