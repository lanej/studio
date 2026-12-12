import type { Command } from "commander";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { Code, ConnectError } from "@connectrpc/connect";
import { configPath } from "@lanej/indie/config.ts";
import { stateDirectory } from "@lanej/indie/config/state.ts";
import { producerExecutionClient, producerSocket } from "@lanej/indie/integrations/producer-api.ts";
import { draftSchema } from "@lanej/indie/planning/plan.ts";
import { z } from "zod";
import { packageRoot } from "../roots.ts";
import { SubmissionState, type Submission } from "./execution_pb.ts";

type Socket = { socket?: string };

function reportSubmission(submission: Submission | undefined, requestId?: string): void {
  if (!submission) throw new Error("Producer did not return a submission receipt");
  const { submissionId, graphId, projectId, state, taskIds, detail } = submission;
  console.log(JSON.stringify({ requestId, submissionId, graphId, projectId, state, taskIds, detail }));
  if (state === SubmissionState.FAILED || state === SubmissionState.UNCERTAIN) process.exitCode = 1;
}

export function registerExecutionApi(program: Command): void {
  const api = program.command("api").description("Control Producer’s local execution API");
  api
    .command("serve")
    .description("Run the execution control service in the foreground")
    .option("--socket <path>")
    .action(async ({ socket }: Socket) => {
      (await import("@lanej/indie/tasks/service.ts")).bindNativeTaskStore();
      const { startExecutionService } = await import("./service.ts");
      const path = resolve(socket ?? producerSocket());
      process.env["STUDIO_PRODUCER_SOCKET"] = path;
      const shutdown = new AbortController();
      const stop = () => shutdown.abort();
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
      try {
        const service = await startExecutionService(path, stop);
        try {
          console.log(`Producer execution API listening at ${service.socket}`);
          if (!shutdown.signal.aborted)
            await new Promise<void>((ready) =>
              shutdown.signal.addEventListener("abort", () => ready(), { once: true }),
            );
        } finally {
          await service.close();
        }
      } finally {
        process.off("SIGTERM", stop);
        process.off("SIGINT", stop);
      }
    });
  api
    .command("start")
    .description("Start the execution API independently of scheduling")
    .option("--socket <path>")
    .action(async ({ socket }: Socket) => {
      const path = resolve(socket ?? producerSocket());
      const healthy = async () => {
        try {
          await producerExecutionClient(path).getStatus({ includeDashboard: false }, { timeoutMs: 500 });
          return true;
        } catch (error) {
          if (error instanceof ConnectError && [Code.Unavailable, Code.DeadlineExceeded].includes(error.code))
            return false;
          throw error;
        }
      };
      if (!(await healthy())) {
        const directory = stateDirectory();
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const log = openSync(join(directory, "producer-api.log"), "a", 0o600);
        try {
          const child = spawn(join(packageRoot, "scripts", "producer"), ["api", "serve", "--socket", path], {
            detached: true,
            stdio: ["ignore", log, log],
            cwd: packageRoot,
            env: {
              ...process.env,
              ...(process.env["STUDIO_CONFIG"] === undefined ? {} : { STUDIO_CONFIG: resolve(configPath()) }),
              STUDIO_STATE_DIR: directory,
              STUDIO_PRODUCER_SOCKET: path,
            },
          });
          await new Promise<void>((ready, reject) => {
            child.once("error", reject);
            child.once("spawn", ready);
          });
          child.unref();
        } finally {
          closeSync(log);
        }
        const deadline = Date.now() + 5_000;
        while (!(await healthy())) {
          if (Date.now() >= deadline)
            throw new Error(`Producer API did not become ready. See ${join(directory, "producer-api.log")}`);
          await delay(50);
        }
      }
      console.log(`Producer execution API ready at ${path}`);
    });
  api
    .command("stop")
    .description("Stop the execution API while leaving scheduling under its existing owner")
    .option("--socket <path>")
    .action(async ({ socket }: Socket) => {
      await producerExecutionClient(socket).stopControl({});
      console.log("Producer API stop requested");
    });

  const enqueue = program.command("enqueue").description("Enqueue work for Producer");
  enqueue
    .command("job <file>")
    .description("Submit a single task from a JSON file")
    .requiredOption("--project <id>", "Configured runtime project ID")
    .option("--request-id <id>", "Stable retry identity")
    .option("--socket <path>")
    .action(async (file: string, { project, requestId, socket }: Socket & { project: string; requestId?: string }) => {
      const task = draftSchema.shape.tasks.element.parse(await Bun.file(file).json());
      const id = requestId ?? randomUUID();
      const result = await producerExecutionClient(socket).submitJob({
        projectId: project,
        requestId: id,
        task: { ...task, check: task.check ?? [], checkConfigured: task.check !== undefined },
      });
      reportSubmission(result.submission, id);
    });
  enqueue
    .command("graph <file>")
    .description("Submit a dependency graph from a JSON file")
    .requiredOption("--project <id>", "Configured runtime project ID")
    .option("--request-id <id>", "Stable retry identity")
    .option("--socket <path>")
    .action(async (file: string, { project, requestId, socket }: Socket & { project: string; requestId?: string }) => {
      const data = z.object({ title: z.string(), draft: draftSchema }).parse(await Bun.file(file).json());
      const id = requestId ?? randomUUID();
      const result = await producerExecutionClient(socket).submitTaskGraph({
        projectId: project,
        requestId: id,
        title: data.title,
        ...data.draft,
        tasks: data.draft.tasks.map((task) => ({
          ...task,
          check: task.check ?? [],
          checkConfigured: task.check !== undefined,
        })),
      });
      reportSubmission(result.submission, id);
    });
  enqueue
    .command("status <submission>")
    .description("Inspect a retained enqueue receipt")
    .option("--socket <path>")
    .action(async (submissionId: string, { socket }: Socket) => {
      const result = await producerExecutionClient(socket).getSubmission({ submissionId });
      reportSubmission(result.submission);
    });
}
