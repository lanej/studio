import { Option, type Command } from "commander";
import { isDeepStrictEqual } from "node:util";
import { producerExecutionClient } from "@lanej/indie/integrations/producer-api.ts";

// The declarations also power offline completion. Load execution dependencies
// only inside actions so inspection cannot initialize the runtime graph.
export async function approveManualMerge(id: string, head: string): Promise<void> {
  const { recordManualMergeApproval } = await import("@lanej/indie/execution/manual-merge.ts");
  await recordManualMergeApproval(id, head);
}

export async function retryAttempt(id: string, leadReason?: string, start?: () => Promise<void>): Promise<void> {
  const { retryWriterFence } = await import("@lanej/indie/execution/recovery.ts");
  const { ExecutionStore, ExecutionPhase, pendingDecision } = await import("@lanej/indie/execution/store.ts");
  const { ExecutionBeads } = await import("@lanej/indie/execution/beads.ts");
  const store = new ExecutionStore();
  try {
    const record = store.attempt(id);
    if (record.beadDeletionPending) throw new Error("Reconcile the pending bead deletion before retrying");
    if (pendingDecision(record) !== undefined)
      throw new Error("An operator decision is pending; answer its exact request instead of retrying");
    if (record.interactive)
      throw new Error(
        "Interactive attempts retain their original pane binding. Inspect the transcript and checkout; automatic replacement is unavailable.",
      );
    if (![ExecutionPhase.Parked, ExecutionPhase.Uncertain, ExecutionPhase.Delivery].includes(record.phase))
      throw new Error("Only parked, uncertain, or delivery-pending work can be explicitly retried");
    if (await retryWriterFence(record))
      throw new Error(
        "The prior host/verifier may still exist or lacks a complete launch receipt; retain its writer fence until positively reconciled",
      );
    const project = store.project(record.project);
    const service = new ExecutionBeads(project.source);
    if (!record.bead || record.revision === undefined)
      throw new Error(
        "Inspect the uncertain claim by its recorded actor before retrying; no admitted task is confirmed",
      );
    await service.requireCurrent(record.bead, record.revision, record.id);
    if (await retryWriterFence(record)) throw new Error("A prior writer appeared during retry validation");
    store.change(id, (row) => {
      if (leadReason !== undefined && store.supervisor()?.stop === true)
        throw new Error("The operator stopped runtime admission");
      if (!isDeepStrictEqual(row, record) || !isDeepStrictEqual(store.project(record.project), project))
        throw new Error("The attempt or project changed during retry validation");
      row.launchToken = undefined;
      row.launchSettled = true;
      row.phase = ExecutionPhase.Queued;
      row.pid = undefined;
      row.started = undefined;
      if (leadReason !== undefined) row.leadRetry = { evidence: leadReason, at: new Date().toISOString() };
      row.message =
        leadReason === undefined
          ? "Explicit retry requested after confirming the prior host is gone"
          : "Lead retry queued after confirming the prior host is gone";
    });
  } finally {
    store.close();
  }
  if (leadReason !== undefined) return;
  try {
    await (start ?? (await import("./supervisor.ts")).ensureRuntime)();
  } catch (error) {
    throw new Error(
      `Retry was queued, but the runtime did not start: ${error instanceof Error ? error.message : String(error)}. Start the runtime after resolving this.`,
      { cause: error },
    );
  }
}

export function registerRuntimeCommands(runtime: Command, invocation: string): void {
  runtime
    .command("verify <attempt>", { hidden: true })
    .requiredOption("--token <token>")
    .action(async (id: string, options: { token: string }) => {
      (await import("@lanej/indie/tasks/service.ts")).bindNativeTaskStore();
      const { runVerification } = await import("./verification.ts");
      await runVerification(id, options.token);
    });
  runtime.command("observe <attempt> <launch>", { hidden: true }).action(async (id: string, token: string) => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Worker observation needs a terminal");
    const { showRuntimeWorker } = await import("./worker-view.ts");
    await showRuntimeWorker(id, token);
  });
  runtime
    .command("start")
    .description("Start the configured runtime independently of this terminal")
    .option("--socket <path>")
    .action(async ({ socket }: { socket?: string }) => {
      await producerExecutionClient(socket).startScheduler({});
      console.log(`Runtime start requested. Inspect ${invocation} status for confirmed ownership and work.`);
    });
  runtime
    .command("serve")
    .description(`Run the private runtime supervisor (normally started by ${invocation} start)`)
    .action(async () => {
      (await import("@lanej/indie/tasks/service.ts")).bindNativeTaskStore();
      const { serveRuntime } = await import("./supervisor.ts");
      const controller = new AbortController();
      const stop = () => {
        controller.abort();
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
      try {
        await serveRuntime(controller.signal);
      } finally {
        process.off("SIGTERM", stop);
        process.off("SIGINT", stop);
      }
    });
  runtime
    .command("status")
    .description("Inspect runtime ownership, attempts, retained sessions and policy in a live terminal dashboard")
    .addOption(new Option("--summary", "Print a compact snapshot (default for redirected output)").conflicts("json"))
    .option("--json", "Print the full status snapshot as JSON")
    .option("--socket <path>")
    .action(async (options: { summary?: boolean; json?: boolean; socket?: string }) => {
      if (options.socket !== undefined) process.env["STUDIO_PRODUCER_SOCKET"] = options.socket;
      const { formatRuntimeSummary } = await import("./status.ts");
      const { runtimeStatusOverSocket } = await import("../execution-api/status.ts");
      const loadStatus = () => runtimeStatusOverSocket(options.socket);
      const snapshot = await loadStatus();
      if (options.json === true) console.log(JSON.stringify(snapshot, null, 2));
      else if (
        options.summary === true ||
        !process.stdin.isTTY ||
        !process.stdout.isTTY ||
        process.env["TERM"] === "dumb"
      )
        console.log(formatRuntimeSummary(snapshot));
      else {
        const { showRuntimeStatus } = await import("./status-tui.ts");
        await showRuntimeStatus(snapshot, loadStatus);
      }
    });
  const bead = runtime.command("bead").description("Close or delete a bead in an enrolled project");
  bead
    .command("close <project> <id>")
    .description("Close one bead with a recorded reason")
    .requiredOption("--reason <text>", "Reason to record in Beads")
    .option("--socket <path>")
    .action(async (project: string, id: string, options: { reason: string; socket?: string }) => {
      await producerExecutionClient(options.socket).changeTask({
        projectId: project,
        taskId: id,
        action: { case: "closeReason", value: options.reason },
      });
      console.log(`Closed ${id} in Beads`);
    });
  bead
    .command("delete <project> <id>")
    .description("Permanently delete one bead")
    .requiredOption("--confirm <id>", "Repeat the exact bead ID to confirm deletion")
    .option("--socket <path>")
    .action(async (project: string, id: string, options: { confirm: string; socket?: string }) => {
      await producerExecutionClient(options.socket).changeTask({
        projectId: project,
        taskId: id,
        action: { case: "confirmDeleteTaskId", value: options.confirm },
      });
      console.log(`Deleted ${id} in Beads`);
    });
  runtime
    .command("stop")
    .description("Stop new admission; existing task hosts retain ownership and continue")
    .option("--socket <path>")
    .action(async ({ socket }: { socket?: string }) => {
      await producerExecutionClient(socket).stopScheduler({});
      console.log("Scheduling stop recorded. Existing task hosts continue; inspect status before stopping any task.");
    });
  runtime
    .command("approve-merge <attempt>")
    .description("Approve the current reviewed head of one manual-merge pull request")
    .requiredOption("--head <sha>", "Full commit SHA shown by the ready attempt")
    .option("--socket <path>")
    .action(async (id: string, options: { head: string; socket?: string }) => {
      await producerExecutionClient(options.socket).approveMerge({ attemptId: id, headSha: options.head });
      console.log(
        `Merge approval recorded for ${options.head}. The delivery controller will check current readiness before submitting it.`,
      );
    });
  runtime
    .command("answer <attempt> <request>")
    .description("Answer a retained operator decision and resume scheduling, including other ready work")
    .requiredOption("--text <text>")
    .option("--socket <path>")
    .action(async (id: string, request: string, options: { text: string; socket?: string }) => {
      const { result } = await producerExecutionClient(options.socket).answerDecision({
        attemptId: id,
        decisionId: request,
        answer: options.text,
      });
      console.log(JSON.stringify(result));
    });
  runtime
    .command("retry <attempt>")
    .description("Resume one retained attempt after its prior host is confirmed gone")
    .option("--socket <path>")
    .action(async (id: string, { socket }: { socket?: string }) => {
      await producerExecutionClient(socket).retryAttempt({ attemptId: id });
    });
}
