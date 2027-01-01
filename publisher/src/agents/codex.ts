import { Type, type Static, type TSchema } from "typebox";
import { Check } from "typebox/value";
import type { ThreadStartParams } from "./protocol/v2/ThreadStartParams.js";
import type { ThreadSetNameParams } from "./protocol/v2/ThreadSetNameParams.js";
import type { TurnInterruptParams } from "./protocol/v2/TurnInterruptParams.js";
import type { ThreadQueueDeleteParams } from "./protocol/v2/ThreadQueueDeleteParams.js";
import WebSocket from "ws";
import { codexVersion, rpcRejection } from "./diagnostics.js";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { messageReceiptId, notificationGuidance } from "../notifications/render.js";
import { compactId } from "../tracking/identifiers.js";
import type { AgentRef } from "../tracking/types.js";
import type { InitializeParams } from "./protocol/InitializeParams.js";
import type { ThreadQueueAddParams } from "./protocol/v2/ThreadQueueAddParams.js";
import type { ThreadQueueListParams } from "./protocol/v2/ThreadQueueListParams.js";
import type { ThreadReadParams } from "./protocol/v2/ThreadReadParams.js";
import type { ThreadResumeParams } from "./protocol/v2/ThreadResumeParams.js";
import type { TurnStartParams } from "./protocol/v2/TurnStartParams.js";
import type { ThreadTurnsListParams } from "./protocol/v2/ThreadTurnsListParams.js";

const turnSchema = Type.Object({
  id: Type.String(),
  status: Type.String(),
  items: Type.Array(
    Type.Object({
      type: Type.String(),
      text: Type.Optional(Type.String()),
      content: Type.Optional(
        Type.Array(
          Type.Object({
            type: Type.String(),
            text: Type.Optional(Type.String()),
          }),
        ),
      ),
    }),
  ),
});
const threadResponse = Type.Object({
  thread: Type.Object({ id: Type.String() }),
});
const turnsResponse = Type.Object({ data: Type.Array(turnSchema) });
const turnStartedResponse = Type.Object({ turn: Type.Object({ id: Type.String() }) });

type Requests = {
  initialize: InitializeParams;
  "thread/start": ThreadStartParams;
  "thread/name/set": ThreadSetNameParams;
  "thread/read": ThreadReadParams;
  "thread/resume": ThreadResumeParams;
  "thread/turns/list": ThreadTurnsListParams;
  "thread/queue/list": ThreadQueueListParams;
  "thread/queue/add": ThreadQueueAddParams;
  "thread/queue/delete": ThreadQueueDeleteParams;
  "turn/start": TurnStartParams;
  "turn/interrupt": TurnInterruptParams;
};

function decodeReply<T extends TSchema>(
  method: keyof Requests,
  schema: T,
  value: unknown,
): Static<T>;
function decodeReply(method: keyof Requests, schema: TSchema, value: unknown): unknown {
  if (!Check(schema, value)) {
    throw new DeliveryError(`Incomplete Codex ${method} response`, true);
  }

  return value;
}

type DispatchReplies = {
  "thread/start": Static<typeof threadResponse>;
  "thread/name/set": unknown;
  "thread/read": unknown;
  "thread/turns/list": Static<typeof turnsResponse>;
  "thread/resume": unknown;
  "turn/start": Static<typeof turnStartedResponse>;
  "turn/interrupt": unknown;
};

const replies: { [Method in keyof DispatchReplies]: (value: unknown) => DispatchReplies[Method] } =
  {
    "thread/start": (value) => decodeReply("thread/start", threadResponse, value),
    "thread/name/set": (value) => value,
    "thread/read": (value) => value,
    "thread/turns/list": (value) => decodeReply("thread/turns/list", turnsResponse, value),
    "thread/resume": (value) => value,
    "turn/start": (value) => decodeReply("turn/start", turnStartedResponse, value),
    "turn/interrupt": (value) => value,
  };

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function threadState(value: unknown): unknown {
  if (!object(value) || !object(value["thread"]) || !object(value["thread"]["status"])) {
    return undefined;
  }

  return value["thread"]["status"]["type"];
}

export interface QueuedMessage {
  queueId: string;
  clientId: string;
  body?: string;
}

export interface DeliveryInput {
  id: string;
  body: string;
}

export interface QueueConnection {
  prepare(agent: AgentRef): Promise<{ busy: boolean; version?: string }>;
  queued(agent: AgentRef): Promise<QueuedMessage[]>;
  enqueueQueued(agent: AgentRef, clientId: string, body: string): Promise<QueuedMessage>;
  cancelQueued(agent: AgentRef, queueId: string): Promise<boolean>;
  received(
    agent: AgentRef,
    deliveries: DeliveryInput[],
  ): Promise<{ ids: string[]; complete: boolean }>;
  close(): void;
}

function userInput(item: unknown): { body: string; clientId: unknown } | undefined {
  if (!object(item) || item["type"] !== "userMessage" || !Array.isArray(item["content"])) {
    return undefined;
  }

  const content: unknown[] = item["content"];
  if (
    content.length === 0 ||
    !content.every(
      (part) => object(part) && part["type"] === "text" && typeof part["text"] === "string",
    )
  ) {
    return undefined;
  }

  return {
    body: content.map((part) => (object(part) ? String(part["text"]) : "")).join(""),
    clientId: item["clientId"],
  };
}

function hasLegacyMarker({ id, body }: DeliveryInput): boolean {
  const marker = messageReceiptId(body) ?? /^\[octo-delivery:([^\]]+)\]/u.exec(body)?.[1];
  if (marker !== undefined) {
    const prefix = compactId(marker);
    return id === marker || (/^[a-f0-9]{8,32}$/u.test(prefix) && compactId(id).startsWith(prefix));
  }

  return /^\[octo-digest:[a-f0-9-]{8,36}:\d+\]\n/u.test(body);
}

function queuedMessage(value: unknown): QueuedMessage {
  if (
    !object(value) ||
    typeof value["id"] !== "string" ||
    value["id"] === "" ||
    typeof value["clientUserMessageId"] !== "string" ||
    !Array.isArray(value["input"])
  ) {
    throw new DeliveryError("Invalid queued submission");
  }

  const input: unknown[] = value["input"];
  const body =
    input.length > 0 &&
    input.every(
      (part) => object(part) && part["type"] === "text" && typeof part["text"] === "string",
    )
      ? input.map((part) => (object(part) ? String(part["text"]) : "")).join("")
      : undefined;

  return {
    queueId: value["id"],
    clientId: value["clientUserMessageId"],
    ...(body === undefined ? {} : { body }),
  };
}

export function codexSocketPath(socket?: string): string {
  return (
    socket ??
    join(
      process.env["CODEX_HOME"] ?? join(homedir(), ".codex"),
      "app-server-control",
      "app-server-control.sock",
    )
  );
}

export class DeliveryError extends Error {
  constructor(
    message: string,
    readonly uncertain = false,
    readonly permanent = false,
    readonly archived = false,
  ) {
    super(message);
  }
}

export interface AgentAcceptance {
  turnId?: string;
  queueId?: string;
  note?: string;
  received?: boolean;
}

const queueNote = "Accepted by the Codex queue; agent receipt is pending.";

export interface AgentConnection {
  prepare(agent: AgentRef): Promise<{ busy: boolean; version?: string }>;
  send(agent: AgentRef, deliveryId: string, text: string): Promise<AgentAcceptance>;
  find(
    agent: AgentRef,
    deliveryId: string,
    expectedBody?: string,
  ): Promise<AgentAcceptance & { found: boolean }>;
  close(): void;
}

// WHY: The existing daemon accepts WebSocket frames over its Unix socket; the CLI proxy forwards raw bytes rather than newline JSON.
export class CodexConnection implements AgentConnection {
  private socket: WebSocket;
  private sequence = 0;
  private pending = new Map<
    number,
    {
      method: string;
      threadId: string | undefined;
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private ready: Promise<void>;
  private runtimeVersion: string | undefined;

  constructor(
    socketPath?: string,
    private delivery: "turn" | "queue" = "turn",
  ) {
    const path = codexSocketPath(socketPath);
    this.socket = new WebSocket("ws://localhost", {
      createConnection: () => connect({ path }),
      maxPayload: 4 * 1024 * 1024,
      handshakeTimeout: 10000,
      perMessageDeflate: false,
    });
    this.socket.on("message", (data) => {
      let m: unknown;
      try {
        const bytes = Array.isArray(data)
          ? Buffer.concat(data)
          : data instanceof ArrayBuffer
            ? Buffer.from(data)
            : data;
        m = JSON.parse(bytes.toString("utf8"));
      } catch {
        return;
      }
      if (typeof m === "object" && m !== null && "id" in m && typeof m.id === "number") {
        const p = this.pending.get(m.id);
        if (!p) {
          return;
        }

        this.pending.delete(m.id);
        clearTimeout(p.timer);
        if ("error" in m && m.error !== null && m.error !== undefined) {
          p.reject(
            new DeliveryError(
              rpcRejection(p.method, m.error, this.runtimeVersion),
              false,
              true,
              p.threadId !== undefined &&
                object(m.error) &&
                m.error["code"] === -32600 &&
                typeof m.error["message"] === "string" &&
                (m.error["message"] === `session ${p.threadId} is archived` ||
                  m.error["message"].startsWith(`session ${p.threadId} is archived.`)),
            ),
          );
        } else {
          p.resolve("result" in m ? m.result : undefined);
        }
      }
      // WHY: Notification clients do not answer approval requests. Existing interactive hosts remain responsible.
    });
    this.socket.on("error", () => {
      this.fail(new DeliveryError("Codex connection unavailable"));
    });
    this.socket.on("close", () => {
      this.fail(new DeliveryError("Codex connection closed"));
    });
    this.ready = new Promise<void>((resolve, reject) => {
      this.socket.once("open", resolve);
      this.socket.once("error", () => {
        reject(new DeliveryError("Codex connection unavailable"));
      });
    }).then(async () => {
      const initialize: InitializeParams = {
        clientInfo: {
          name: "octo_manager",
          title: "Publisher",
          version: "0.1.0",
        },
        capabilities:
          this.delivery === "queue" ? { experimentalApi: true, requestAttestation: false } : null,
      };
      const info = await this.call("initialize", initialize);
      this.socket.send(JSON.stringify({ method: "initialized" }));
      this.runtimeVersion = codexVersion(info);
    });
    void this.ready.catch(() => {});
  }

  private fail(error: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }

  private call<Method extends keyof Requests>(
    method: Method,
    params: Requests[Method],
  ): Promise<unknown> {
    if (this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new DeliveryError("Codex connection unavailable"));
    }

    const id = ++this.sequence;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DeliveryError("Codex request timed out"));
      }, 10000);
      const threadId =
        "threadId" in params && typeof params.threadId === "string" ? params.threadId : undefined;
      this.pending.set(id, { method, threadId, resolve, reject, timer });
      this.socket.send(JSON.stringify({ id, method, params }), (error) => {
        if (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new DeliveryError("Codex write failed"));
        }
      });
    });
  }

  async dispatch<Method extends keyof DispatchReplies>(
    method: Method,
    params: Requests[Method],
  ): Promise<DispatchReplies[Method]> {
    await this.ready;
    return replies[method](await this.call(method, params));
  }

  async prepare(agent: AgentRef): Promise<{ busy: boolean; version?: string }> {
    await this.ready;
    const version = this.runtimeVersion;
    if (this.delivery === "queue") {
      const params: ThreadQueueListParams = {
        threadId: agent.sessionId,
        limit: 1,
      };
      const result: unknown = await this.call("thread/queue/list", params);
      if (!object(result) || !Array.isArray(result["data"])) {
        throw new DeliveryError("Codex queue unavailable", false, true);
      }

      return { busy: false, ...(version === undefined ? {} : { version }) };
    }

    const read: ThreadReadParams = {
      threadId: agent.sessionId,
      includeTurns: false,
    };
    let result: unknown = await this.call("thread/read", read);
    if (threadState(result) === "notLoaded") {
      const resume: ThreadResumeParams = {
        threadId: agent.sessionId,
        excludeTurns: true,
      };
      await this.call("thread/resume", resume);
      result = await this.call("thread/read", read);
    }

    const state = threadState(result);
    if (state !== "idle" && state !== "active") {
      throw new DeliveryError("Codex thread is not available for delivery", false, true);
    }

    return {
      busy: state === "active",
      ...(version === undefined ? {} : { version }),
    };
  }

  async send(agent: AgentRef, deliveryId: string, text: string): Promise<AgentAcceptance> {
    if (this.delivery === "queue") {
      return this.enqueue(agent, deliveryId, text);
    }

    const params: TurnStartParams = {
      threadId: agent.sessionId,
      input: [{ type: "text", text, text_elements: [] }],
      clientUserMessageId: deliveryId,
      additionalContext: { publisher: { kind: "application", value: notificationGuidance } },
    };
    try {
      const result = replies["turn/start"](await this.call("turn/start", params));
      return { turnId: result.turn.id };
    } catch (error) {
      if (error instanceof DeliveryError && error.permanent) {
        throw error;
      }

      throw new DeliveryError("Codex delivery acceptance is unknown", true);
    }
  }

  private async enqueue(
    agent: AgentRef,
    deliveryId: string,
    text: string,
  ): Promise<{ queueId: string; note: string }> {
    const params: ThreadQueueAddParams = {
      threadId: agent.sessionId,
      clientUserMessageId: deliveryId,
      input: [{ type: "text", text, text_elements: [] }],
    };
    try {
      const result: unknown = await this.call("thread/queue/add", params);
      if (!object(result) || !object(result["queuedSubmission"])) {
        throw new DeliveryError("Codex queue receipt is incomplete", true);
      }

      const receipt = result["queuedSubmission"];
      if (
        typeof receipt["id"] !== "string" ||
        receipt["id"] === "" ||
        receipt["clientUserMessageId"] !== deliveryId
      ) {
        throw new DeliveryError("Codex queue receipt does not match this delivery", true);
      }

      return {
        queueId: receipt["id"],
        note: queueNote,
      };
    } catch (error) {
      if (error instanceof DeliveryError && error.permanent) {
        throw error;
      }

      throw new DeliveryError("Codex queue acceptance is unknown; inspect before retrying", true);
    }
  }

  async find(
    agent: AgentRef,
    deliveryId: string,
    expectedBody?: string,
  ): Promise<AgentAcceptance & { found: boolean }> {
    await this.ready;
    let queued: AgentAcceptance | undefined;
    if (this.delivery === "queue") {
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const params: ThreadQueueListParams = {
          threadId: agent.sessionId,
          limit: 100,
          ...(cursor === undefined ? {} : { cursor }),
        };
        const result: unknown = await this.call("thread/queue/list", params);
        if (!object(result) || !Array.isArray(result["data"])) {
          throw new DeliveryError("Codex queue history unavailable");
        }

        const items: unknown[] = result["data"];
        for (const item of items) {
          if (object(item) && item["clientUserMessageId"] === deliveryId) {
            if (typeof item["id"] !== "string" || item["id"] === "") {
              throw new DeliveryError("Codex queue receipt is incomplete");
            }

            queued = { queueId: item["id"], note: queueNote };
            if (expectedBody === undefined) {
              return { found: true, ...queued };
            }

            break;
          }
        }
        const next = result["nextCursor"];
        if (next === undefined || next === null || next === "") {
          break;
        }

        if (typeof next !== "string") {
          throw new DeliveryError("Codex queue cursor invalid");
        }

        cursor = next;
      }
    }

    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const params: ThreadTurnsListParams = {
        threadId: agent.sessionId,
        limit: 20,
        sortDirection: "desc",
        itemsView: "summary",
        ...(cursor === undefined ? {} : { cursor }),
      };
      const result: unknown = await this.call("thread/turns/list", params);
      if (!object(result) || !Array.isArray(result["data"])) {
        throw new DeliveryError("Codex history unavailable");
      }

      const turns: unknown[] = result["data"];
      for (const turn of turns) {
        if (
          object(turn) &&
          typeof turn["id"] === "string" &&
          (expectedBody !== undefined ||
            JSON.stringify(turn["items"] ?? []).includes(`[octo-delivery:${deliveryId}]`))
        ) {
          const items: unknown[] = Array.isArray(turn["items"]) ? turn["items"] : [];
          const received =
            expectedBody !== undefined &&
            items.some((item) => {
              const input = userInput(item);

              return (
                input?.body === expectedBody &&
                (input.clientId === deliveryId ||
                  (input.clientId == null &&
                    hasLegacyMarker({ id: deliveryId, body: expectedBody })))
              );
            });
          if (received) {
            return { found: true, turnId: turn["id"], received: true };
          }

          if (expectedBody === undefined) {
            return { found: true, turnId: turn["id"] };
          }
        }
      }
      const next = result["nextCursor"];
      if (next === undefined || next === null || next === "") {
        return !queued ? { found: false } : { found: true, ...queued };
      }

      if (typeof next !== "string") {
        throw new DeliveryError("Codex history cursor invalid");
      }

      cursor = next;
    }
    return !queued ? { found: false } : { found: true, ...queued };
  }

  async queued(agent: AgentRef): Promise<QueuedMessage[]> {
    await this.ready;
    const values: QueuedMessage[] = [],
      cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const params: ThreadQueueListParams = {
        threadId: agent.sessionId,
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      };
      const result: unknown = await this.call("thread/queue/list", params);
      if (!object(result) || !Array.isArray(result["data"])) {
        throw new DeliveryError("Codex queue coverage unavailable");
      }

      const items: unknown[] = result["data"];
      for (const value of items) {
        values.push(queuedMessage(value));
      }
      const next = result["nextCursor"];
      if (next === undefined || next === null || next === "") {
        return values;
      }

      if (typeof next !== "string" || cursors.has(next)) {
        throw new DeliveryError("Invalid queue coverage cursor");
      }

      cursors.add(next);
      cursor = next;
    }
    throw new DeliveryError("Queue inspection bound reached; coverage is incomplete");
  }

  async enqueueQueued(agent: AgentRef, clientId: string, body: string): Promise<QueuedMessage> {
    await this.ready;
    const params: ThreadQueueAddParams = {
      threadId: agent.sessionId,
      clientUserMessageId: clientId,
      input: [{ type: "text", text: body, text_elements: [] }],
    };
    const result: unknown = await this.call("thread/queue/add", params);
    if (!object(result)) {
      throw new DeliveryError("Invalid queue admission response", true);
    }

    const item = queuedMessage(result["queuedSubmission"]);
    if (item.clientId !== clientId || item.body !== body) {
      throw new DeliveryError(
        "Queue admission does not confirm the intended digest revision",
        true,
      );
    }

    return item;
  }

  async cancelQueued(agent: AgentRef, queueId: string): Promise<boolean> {
    await this.ready;
    const params: ThreadQueueDeleteParams = {
      threadId: agent.sessionId,
      queuedSubmissionId: queueId,
    };
    const result: unknown = await this.call("thread/queue/delete", params);
    if (!object(result) || typeof result["deleted"] !== "boolean") {
      throw new DeliveryError("Invalid queue cancellation response", true);
    }

    return result["deleted"];
  }

  async received(
    agent: AgentRef,
    deliveries: DeliveryInput[],
  ): Promise<{ ids: string[]; complete: boolean }> {
    await this.ready;
    const expected = new Map(deliveries.map(({ id, body }) => [id, body])),
      legacy = new Map(deliveries.filter(hasLegacyMarker).map(({ id, body }) => [body, id])),
      found = new Set<string>(),
      cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const params: ThreadTurnsListParams = {
        threadId: agent.sessionId,
        limit: 20,
        sortDirection: "desc",
        itemsView: "summary",
        ...(cursor === undefined ? {} : { cursor }),
      };
      const result: unknown = await this.call("thread/turns/list", params);
      if (!object(result) || !Array.isArray(result["data"])) {
        throw new DeliveryError("Codex receipt history unavailable");
      }

      const turns: unknown[] = result["data"];
      for (const turn of turns) {
        if (!object(turn) || !Array.isArray(turn["items"])) {
          continue;
        }

        const items: unknown[] = turn["items"];
        for (const item of items) {
          const input = userInput(item);
          if (!input) {
            continue;
          }

          const { body, clientId } = input;
          if (typeof clientId === "string" && expected.get(clientId) === body) {
            found.add(clientId);
          }

          if (clientId == null) {
            const historicalId = legacy.get(body);
            if (historicalId !== undefined) {
              found.add(historicalId);
            }
          }
        }
      }
      const next = result["nextCursor"];
      if (next === undefined || next === null || next === "") {
        return { ids: [...found], complete: true };
      }

      if (typeof next !== "string" || cursors.has(next)) {
        throw new DeliveryError("Invalid receipt coverage cursor");
      }

      if (found.size === expected.size) {
        return { ids: [...found], complete: false };
      }

      cursors.add(next);
      cursor = next;
    }
    return { ids: [...found], complete: false };
  }

  close(): void {
    this.fail(new DeliveryError("Codex client closed"));
    this.socket.close();
  }
}
