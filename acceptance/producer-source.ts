import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { requireProducer } from "../integrations/producer.ts";
import type { Zellij } from "../integrations/zellij.ts";
import type { ExecutionStore } from "../execution/store.ts";
import type { RuntimeProject } from "../execution/target.ts";
import type { heartbeat } from "../execution/beads.ts";
import type { reconcileAttempt } from "../execution/recovery.ts";

type LaunchPane = (zellij: Zellij, ...args: Parameters<Zellij["launch"]>) => Promise<number>;

interface ProducerSupervisor {
  serveRuntime(signal: AbortSignal, launchWorkerPane: LaunchPane): Promise<void>;
  maintainAttempt(
    store: ExecutionStore,
    project: RuntimeProject,
    id: string,
    adapters: { reconcile: typeof reconcileAttempt; heartbeat: typeof heartbeat },
  ): Promise<void>;
}

function isProducerSupervisor(value: unknown): value is ProducerSupervisor {
  return (
    typeof value === "object" &&
    value !== null &&
    "serveRuntime" in value &&
    typeof value.serveRuntime === "function" &&
    "maintainAttempt" in value &&
    typeof value.maintainAttempt === "function"
  );
}

export async function loadProducerSupervisor(): Promise<ProducerSupervisor> {
  const executable = realpathSync(await requireProducer());
  const root = dirname(dirname(executable));
  const module: unknown = await import(pathToFileURL(join(root, "runtime/supervisor.ts")).href);
  if (!isProducerSupervisor(module)) throw new Error("The Producer checkout does not expose the native fixture hooks");
  return module;
}
