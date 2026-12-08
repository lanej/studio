import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ExecutionStore } from "@lanej/studio/execution/store.ts";
import { processFailure } from "@lanej/studio/process.ts";
import { ExecutionPhase } from "@lanej/studio/execution/phase.ts";
import type {
  Attendance,
  AttemptBinding,
  ObservationEvent,
  ObservationRole,
} from "@lanej/studio/execution/observation.ts";

function plain(text: string): string {
  return stripTerminalSequences(text).replace(/[^\P{Cc}\n\t]/gu, " ");
}

function presentationData(data: unknown, readText?: string) {
  const serialized = JSON.stringify(data ?? null, (key, value: unknown) => {
    if (typeof value !== "string") return value;
    // Pi repeats the returned source in its truncation receipt. A line cut can leave a final CR there.
    if (key === "content" && readText?.startsWith(value + "\n\n[") === true) return value;
    return plain(value);
  });
  return z.json().parse(JSON.parse(serialized) as unknown);
}

function blocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as unknown[])
    .flatMap((block) => {
      if (typeof block !== "object" || block === null || !("type" in block)) return [];
      if (block.type === "text" && "text" in block && typeof block.text === "string") return [block.text];
      return block.type === "image" ? ["[image result in Pi transcript]"] : [];
    })
    .join("\n");
}

const singleText = z.tuple([z.object({ type: z.literal("text"), text: z.string() })]);

export function recordedToolResult(toolName: string, result: unknown) {
  const content = result !== null && typeof result === "object" && "content" in result ? result.content : undefined;
  const source =
    toolName === "read" || toolName === "base_read" ? singleText.safeParse(content).data?.[0].text : undefined;
  // CRLF is a line ending. Only use the normalized copy to distinguish it from a standalone control.
  const lines = source?.replaceAll("\r\n", "\n");
  const verbatim = lines !== undefined && lines === plain(lines) ? source : undefined;
  return {
    content: verbatim ?? plain(blocks(content)),
    ...(verbatim !== undefined ? { verbatimRead: true as const } : {}),
    ...(result !== null && typeof result === "object" && "details" in result && result.details !== undefined
      ? { details: presentationData(result.details, verbatim) }
      : {}),
  };
}

const modeMessage: Record<Attendance, string> = {
  unattended:
    "Attendance is Unattended. Continue within the approved brief without soliciting user interaction. If a consequential decision, permission, or approval is required, record the blocker and stop the affected work.",
  attended:
    "Attendance is Attended. The operator is available for questions and guidance. Continue within the approved brief unless a decision is required.",
};
export const workerAttendance = (attendance: Attendance | undefined): string => modeMessage[attendance ?? "unattended"];

export function observeAssignment(store: ExecutionStore, binding: AttemptBinding, controller: AbortController) {
  let problem: string | undefined;
  const fail = (error: unknown) => {
    if (problem !== undefined) return;
    problem = `Live worker recording unavailable: ${processFailure(error).message}`;
    console.error(problem);
    controller.abort(new Error(problem, { cause: error }));
  };
  const write = (
    role: ObservationRole,
    kind: ObservationEvent["kind"],
    data: string,
    presentation?: ObservationEvent["presentation"],
  ) => {
    if (problem !== undefined) throw new Error(problem);
    const text = plain(data);
    if (text === "") return;
    try {
      store.observation.append(binding, { role, kind, text, presentation });
    } catch (error) {
      fail(error);
      throw new Error(problem, { cause: error });
    }
  };
  const note = (text: string) => {
    write("runtime", "status", text);
  };

  try {
    store.observation.start(binding);
    note("Runtime recording started");
  } catch (error) {
    fail(error);
    throw new Error(problem, { cause: error });
  }
  return {
    note,
    finish() {
      try {
        store.transaction(() => {
          if (problem === undefined) note("Control host finished");
          store.observation.finish(binding, problem);
        });
      } catch (error) {
        fail(error);
      }
    },
    subscribe(
      session: AgentSession,
      role: "worker" | "review",
      check: () => Promise<void>,
      initialAttendance?: Attendance,
    ) {
      const worker = session.sessionManager.getSessionId();
      let done = false;
      let pending: Promise<void> | undefined;
      let attendance = initialAttendance;
      let messageId: string | undefined;
      if (role === "worker") {
        session.agent.steeringMode = "all";
        store.observation.openWorker(binding, worker);
      }
      write(role, "status", `Pi ${role} session started`);
      const receive = (event: AgentSessionEvent) => {
        switch (event.type) {
          case "message_update":
            if (event.assistantMessageEvent.type === "text_delta")
              write(
                role,
                "text",
                event.assistantMessageEvent.delta,
                messageId === undefined ? undefined : { kind: "message", id: messageId },
              );
            break;
          case "tool_execution_start": {
            const args = presentationData(event.args);
            write(role, "call", `${event.toolName} ${JSON.stringify(args)}`, {
              kind: "call",
              id: event.toolCallId,
              name: plain(event.toolName),
              args,
            });
            break;
          }
          case "tool_execution_end": {
            const output = recordedToolResult(event.toolName, event.result);
            write(role, "result", `${event.toolName} ${event.isError ? "failed" : "result"}\n${output.content}`, {
              kind: "result",
              id: event.toolCallId,
              isError: event.isError,
              ...output,
            });
            break;
          }
          case "message_start": {
            if (event.message.role === "assistant") messageId = randomUUID();
            if (role !== "worker" || event.message.role !== "user") break;
            const id = /^Studio operator guidance \[([a-f0-9-]{36})\]/u.exec(blocks(event.message.content))?.[1];
            if (id === undefined) break;
            store.transaction(() => {
              const accepted = store.observation.accept(binding, worker, id);
              if (accepted !== undefined) write(role, "guidance", accepted.text);
            });
            break;
          }
          case "message_end":
            if (event.message.role === "assistant") messageId = undefined;
            break;
          case "agent_end":
          case "agent_settled":
          case "agent_start":
          case "auto_retry_end":
          case "auto_retry_start":
          case "bash_execution_update":
          case "compaction_end":
          case "compaction_start":
          case "entry_appended":
          case "queue_update":
          case "session_info_changed":
          case "summarization_retry_attempt_start":
          case "summarization_retry_finished":
          case "summarization_retry_scheduled":
          case "thinking_level_changed":
          case "tool_execution_update":
          case "turn_end":
          case "turn_start":
            break;
        }
      };
      const unsubscribe = session.subscribe((event) => {
        try {
          receive(event);
        } catch (error) {
          fail(error);
        }
      });
      const receiving = () => !done && !controller.signal.aborted && session.isStreaming;
      const deliver = async () => {
        const current = store.attempt(binding.id);
        if (
          !receiving() ||
          current.launchToken !== binding.token ||
          current.phase !== ExecutionPhase.Running ||
          current.pid !== process.pid ||
          current.launchSettled
        )
          return;
        if (attendance !== current.attendance) {
          attendance = current.attendance;
          try {
            await session.steer(workerAttendance(attendance), undefined, { source: "extension" });
          } catch (error) {
            note(`Could not signal attendance to Pi: ${processFailure(error).message}`);
          }
        }
        const request = store.transaction(() => {
          if (store.attempt(binding.id).attendance !== "attended") return undefined;
          return store.observation.take(binding, worker);
        });
        if (request === undefined) return;
        let dispatchAttempted = false;
        try {
          await check();
          if (!receiving() || store.attempt(binding.id).attendance !== "attended") {
            store.observation.stopDelivery(request.id, false);
            return;
          }
          dispatchAttempted = true;
          const disposition = await session.steer(
            `Studio operator guidance [${request.id}]\nApply only within the existing approved task, verification, and ownership.\n\n${request.text}`,
          );
          if (disposition === "queued") store.observation.sent(request.id);
          else store.observation.stopDelivery(request.id, true);
        } catch (error) {
          store.observation.stopDelivery(request.id, dispatchAttempted);
          note(`Guidance could not be confirmed: ${processFailure(error).message}`);
        }
      };
      const interval =
        role === "worker"
          ? setInterval(() => {
              if (pending !== undefined || done) return;
              pending = deliver()
                .catch(fail)
                .finally(() => {
                  pending = undefined;
                });
            }, 200)
          : undefined;
      return async () => {
        done = true;
        clearInterval(interval);
        await pending;
        unsubscribe();
        if (role === "worker") store.observation.closeWorker(binding, worker);
        write(role, "status", `Pi ${role} session ended`);
      };
    },
  };
}
