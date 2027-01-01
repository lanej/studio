import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { ReasoningLevel, type StudioConfig } from "../config.ts";
import { sessionTotals } from "../lead/footer.ts";
import { processFailure } from "../process.ts";
import type { DelegateActivity } from "./activity.ts";
import { State, type Attempt } from "./contracts.ts";
import { researchAssignment } from "./research.ts";
import { snapshotTools } from "./snapshot-tools.ts";
import { save, stateHome } from "./store.ts";
import { prepareResume, parkSpecialist } from "./context.ts";
import { allocate } from "./worktree.ts";

// Stagehand rejects concurrent checkout mutations. Serialize only allocation, leaving
// snapshot reads and model calls independent once each child has its own receipt.
let lastAllocation = Promise.resolve();

type Launch = { config: StudioConfig } & (
  | { primary: string; executable: string }
  | { message: string; resumeSessionFile: string; worktree: NonNullable<Attempt["worktree"]> }
);

function checkout(agent: DelegateActivity, launch: Launch, abort: AbortSignal) {
  if ("worktree" in launch) {
    return Promise.resolve(launch.worktree);
  }

  const record = agent.attempt;
  agent.activity = "Waiting for checkout";
  const allocation = lastAllocation.then(() => {
    if (abort.aborted) {
      record.state = State.Cancelled;
      save(record);
      abort.throwIfAborted();
    }

    agent.activity = "Allocating checkout";
    return allocate(record, launch.primary, launch.executable);
  });
  lastAllocation = allocation.then(
    () => undefined,
    () => undefined,
  );
  return allocation;
}

export async function executeChild(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  agent: DelegateActivity,
  launch: Launch,
  model: NonNullable<ExtensionContext["model"]>,
  reasoning: ReasoningLevel,
  abort: AbortSignal,
  redraw: () => void,
): Promise<string> {
  const { attempt: record, brief } = agent;
  const { id, source, role, purpose } = record;
  // A background receipt can arrive before Stagehand has allocated the checkout.
  // Buffer directions until this turn starts. Keep them separate from the operator's draft.
  const pending: string[] = [];
  agent.steer = (message) => {
    abort.throwIfAborted();
    pending.push(message);
  };
  let child: AgentSession | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    const worktree = await checkout(agent, launch, abort);
    const prompt = "message" in launch ? launch.message : brief;
    if (!("resumeSessionFile" in launch)) {
      record.state = State.Ready;
      save(record);
    }

    abort.throwIfAborted();
    const runner = await import("./runner.mjs");
    agent.activity = "Preparing snapshot";
    const driverTools = await snapshotTools(worktree.path, source);
    abort.throwIfAborted();
    agent.activity = "Starting session";
    record.state = State.Launching;
    save(record);
    const sessionDir = join(stateHome(), "sessions", id);
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const result = await runner.runChild(
      ctx,
      role,
      purpose === "research" ? researchAssignment(prompt, source) : prompt,
      {
        pi,
        cwd: worktree.path,
        configCwd: ctx.cwd,
        model,
        thinkingLevel: reasoning,
        maxTurns: 8,
        signal: abort,
        agentId: id,
        sessionDir,
        ...("resumeSessionFile" in launch ? { resumeSessionFile: launch.resumeSessionFile } : {}),
        driverTools,
        async onSessionCreated(session) {
          child = session;
          if (
            session.model?.provider !== model.provider ||
            session.model.id !== model.id ||
            z.enum(ReasoningLevel).safeParse(session.thinkingLevel).data !== reasoning
          ) {
            throw new Error("The child runtime changed the requested model or reasoning level");
          }

          const file = session.sessionManager.getSessionFile();
          if (
            "resumeSessionFile" in launch &&
            (session.sessionManager.getSessionId() !== record.session ||
              file !== launch.resumeSessionFile)
          ) {
            throw new Error("The child runtime switched specialist sessions");
          }

          record.session = session.sessionManager.getSessionId();
          if (file !== undefined) {
            record.sessionFile = file;
          }

          save(record);
          if ("resumeSessionFile" in launch) {
            await prepareResume(session, agent, launch.message, launch.config, abort);
          }

          const directions = new WeakMap<object, string>();
          const queue = (text: string) => {
            abort.throwIfAborted();
            // Deliver literal text without expanding slash commands or prompt templates.
            const message = { role: "user" as const, content: text, timestamp: Date.now() };
            directions.set(message, text);
            session.agent.steer(message);
          };
          unsubscribe = session.subscribe((event) => {
            if (event.type === "agent_start") {
              agent.steer = queue;
              for (const text of pending.splice(0)) {
                queue(text);
              }
            }

            if (event.type === "agent_end") {
              agent.steer = undefined;
            }

            if (event.type === "message_end" && event.message.role === "user") {
              const direction = directions.get(event.message);
              if (direction !== undefined) {
                agent.steeringDelivered(direction);
              }
            }

            agent.observe(event);
            if (event.type === "message_end" && event.message.role === "assistant") {
              agent.totals = sessionTotals(session.sessionManager.getEntries());
              record.contextPercent = session.getContextUsage()?.percent ?? undefined;
            }

            redraw();
          });
        },
      },
    );
    const cancelled = abort.aborted || result.aborted;
    const failure = result.failure;
    if (cancelled) {
      record.state = State.Cancelled;
    } else {
      record.state = failure === undefined ? State.Complete : State.Failed;
    }

    if (child && record.state === State.Complete) {
      parkSpecialist(child, record, launch.config);
    }

    record.updatedAt = Date.now();
    save(record);
    const summary = cancelled ? "Child cancelled" : (failure ?? result.responseText);

    agent.finish(summary);
    return summary;
  } catch (error) {
    const reason = processFailure(error).message;
    // Only a verified checkout before launch, or a cancelled queue entry,
    // proves we can settle without an uncertain allocation or child.
    if (record.state === State.Ready) {
      record.state = abort.aborted ? State.Cancelled : State.Failed;
    } else if (record.state !== State.Cancelled) {
      record.state = State.Uncertain;
    }

    try {
      save(record);
    } catch (storageError) {
      record.state = State.Uncertain;
      agent.finish(processFailure(storageError).message);
      throw storageError;
    }
    agent.finish(reason);
    throw error;
  } finally {
    agent.steer = undefined;
    unsubscribe?.();
    child?.dispose();
  }
}
