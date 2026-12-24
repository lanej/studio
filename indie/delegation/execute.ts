import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import { ReasoningLevel } from "../config.ts";
import { processFailure } from "../process.ts";
import type { DelegateActivity } from "./activity.ts";
import { State } from "./contracts.ts";
import { researchAssignment } from "./research.ts";
import { snapshotTools } from "./snapshot-tools.ts";
import { save, stateHome } from "./store.ts";
import { allocate } from "./worktree.ts";

// Stagehand rejects concurrent checkout mutations. Serialize only allocation, leaving
// snapshot reads and model calls independent once each child has its own receipt.
let lastAllocation = Promise.resolve();

export async function executeChild(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  agent: DelegateActivity,
  primary: string,
  managerExecutable: string,
  model: NonNullable<ExtensionContext["model"]>,
  reasoning: ReasoningLevel,
  abort: AbortSignal,
  redraw: () => void,
): Promise<string> {
  const { attempt: record, brief } = agent;
  const { id, source, role, purpose } = record;
  let child: AgentSession | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    agent.activity = "Waiting for checkout";
    const allocation = lastAllocation.then(() => {
      if (abort.aborted) {
        record.state = State.Cancelled;
        save(record);
        abort.throwIfAborted();
      }
      agent.activity = "Allocating checkout";
      return allocate(record, primary, managerExecutable);
    });
    lastAllocation = allocation.then(
      () => undefined,
      () => undefined,
    );
    const worktree = await allocation;
    record.state = State.Ready;
    save(record);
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
      purpose === "research" ? researchAssignment(brief, source) : brief,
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
        driverTools,
        onSessionCreated(session) {
          child = session;
          if (
            session.model?.provider !== model.provider ||
            session.model.id !== model.id ||
            z.enum(ReasoningLevel).safeParse(session.thinkingLevel).data !== reasoning
          )
            throw new Error("The child runtime changed the requested model or reasoning level");
          record.session = session.sessionManager.getSessionId();
          const file = session.sessionManager.getSessionFile();
          if (file !== undefined) record.sessionFile = file;
          save(record);
          unsubscribe = session.subscribe((event) => {
            agent.observe(event);
            redraw();
          });
        },
      },
    );
    const cancelled = abort.aborted || result.aborted;
    const failure = result.failure;
    if (cancelled) record.state = State.Cancelled;
    else record.state = failure === undefined ? State.Complete : State.Failed;
    save(record);
    const summary = cancelled ? "Child cancelled" : (failure ?? result.responseText);

    agent.finish(summary);
    return summary;
  } catch (error) {
    const reason = processFailure(error).message;
    // Only a verified checkout before launch, or a cancelled queue entry,
    // proves we can settle without an uncertain allocation or child.
    if (record.state === State.Ready) record.state = abort.aborted ? State.Cancelled : State.Failed;
    else if (record.state !== State.Cancelled) record.state = State.Uncertain;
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
    unsubscribe?.();
    child?.dispose();
  }
}
