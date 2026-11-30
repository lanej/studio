import { createHash } from "node:crypto";
import { join } from "node:path";
import { run } from "../process.ts";
import { Zellij } from "../zellij.ts";
import { loadConfig } from "../config.ts";
import { requireIntegration } from "../integrations.ts";
import type { RuntimeStatus } from "./status.ts";

export interface ActiveWorkerPane {
  session: string;
  socket: string;
  pane: number;
  href: string;
}

export async function dashboardZellij(): Promise<Zellij | undefined> {
  const session = process.env["ZELLIJ_SESSION_NAME"];
  if (session === undefined || session === "" || !/^(?:terminal_)?\d+$/u.test(process.env["ZELLIJ_PANE_ID"] ?? ""))
    return undefined;
  try {
    await requireIntegration(await loadConfig(), "zellij");
    const caller = new Zellij(session);
    await caller.launchTab();
    return caller;
  } catch {
    return undefined;
  }
}

export async function activeWorkerPanes(snapshot: RuntimeStatus): Promise<Map<string, ActiveWorkerPane>> {
  const active = new Set([...snapshot.activeWorkers, ...snapshot.activeReviewers]);
  const sessions = new Map<string, Promise<{ socket: string; panes: Awaited<ReturnType<Zellij["panes"]>> }>>();
  const observe = (session: string) => {
    let observation = sessions.get(session);
    if (observation === undefined) {
      observation = Promise.resolve().then(async () => {
        const zellij = new Zellij(session, undefined, false);
        return { socket: zellij.identity, panes: await zellij.panes() };
      });
      sessions.set(session, observation);
    }
    return observation;
  };
  const links = new Map<string, ActiveWorkerPane>();
  await Promise.all(
    snapshot.attempts.map(async (attempt) => {
      const token = attempt.launchToken;
      if (!active.has(attempt.id) || token === undefined || attempt.launchSettled) return;
      const target = attempt.interactive ?? attempt.hostTerminal;
      const session = target?.session ?? snapshot.supervisor?.workerSession;
      if (session === undefined) return;
      try {
        const { socket, panes } = await observe(session);
        if (target !== undefined && target.socket !== socket) return;
        const binding = attempt.interactive === undefined ? `STUDIO_LAUNCH_TOKEN=${token}` : token;
        const matches = panes.filter(
          (pane) =>
            !pane.is_plugin &&
            !pane.exited &&
            pane.is_selectable &&
            !pane.is_suppressed &&
            (target === undefined || pane.tab_id === target.tab) &&
            (attempt.interactive === undefined || pane.id === attempt.pane) &&
            pane.terminal_command?.split(/\s+/u).includes(binding) === true,
        );
        const [pane] = matches;
        if (matches.length !== 1 || pane === undefined) return;
        const key = createHash("sha256")
          .update(JSON.stringify([session, socket, pane.id, token]))
          .digest("hex");
        links.set(attempt.id, {
          session,
          socket,
          pane: pane.id,
          href: `studio-pane://attempt/${attempt.id}/${key}`,
        });
      } catch {
        // The pane is optional while sessions are closing or unreachable.
      }
    }),
  );
  return links;
}

type WorkerTerminal = Pick<Zellij, "identity" | "detachedTab" | "launch">;

export function workerTerminalEnvironment(baseline: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...baseline };
  delete env["ZELLIJ"];
  delete env["ZELLIJ_SESSION_NAME"];
  delete env["ZELLIJ_PANE_ID"];
  return env;
}

/** One session per supervisor incarnation; do not recreate or adopt a replaced target. */
export function workerTerminal(
  name: string,
  baseline: NodeJS.ProcessEnv = process.env,
  adapters: { run: typeof run; connect(session: string): WorkerTerminal } = {
    run,
    connect: (session) => new Zellij(session, undefined, false),
  },
) {
  let identity: string | undefined;
  let requested = false;
  let confirmed = false;
  async function ensure(executable: string, cwd: string): Promise<WorkerTerminal> {
    if (!requested) {
      requested = true;
      await adapters.run(
        executable,
        ["attach", "--create-background", name, "--", join(cwd, "scripts/studio"), "runtime", "status"],
        { cwd, env: workerTerminalEnvironment(baseline) },
      );
      confirmed = true;
    }
    if (!confirmed)
      throw new Error(
        `Creation of Studio worker session ${name} is unconfirmed; inspect it before restarting the runtime`,
      );
    return connect();
  }
  function connect(): WorkerTerminal {
    const zellij = adapters.connect(name);
    if (identity !== undefined && zellij.identity !== identity)
      throw new Error(`Studio worker session ${name} was replaced; inspect it before restarting the runtime`);
    identity ??= zellij.identity;
    return zellij;
  }
  async function target() {
    if (identity === undefined) throw new Error(`Studio worker session ${name} is not ready`);
    const zellij = connect();
    const tab = await zellij.detachedTab();
    return { zellij, tab };
  }
  return { ensure, target };
}
