import { createHash } from "node:crypto";
import { join } from "node:path";
import { stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";
import { processFailure, run } from "../process.ts";
import { Zellij } from "../integrations/zellij.ts";
import { loadConfig } from "../config.ts";
import { requireIntegration } from "../integrations/availability.ts";
import { ExecutionPhase } from "./phase.ts";
import { statusLine, type RuntimeStatus } from "./status.ts";
import type { Execution } from "./store.ts";

export interface ActiveWorkerPane {
  session: string;
  socket: string;
  pane: number;
  href: string;
}

interface WorkerPaneCaller {
  session: string;
  pane: number;
  tab: number;
  terminal: Pick<Zellij, "identity" | "switchToPane">;
}

export async function workerPaneCaller(): Promise<WorkerPaneCaller | undefined> {
  const session = process.env["ZELLIJ_SESSION_NAME"];
  const pane = /^(?:terminal_)?(\d+)$/u.exec(process.env["ZELLIJ_PANE_ID"] ?? "")?.[1];
  if (session === undefined || session === "" || pane === undefined) return undefined;
  try {
    await requireIntegration(await loadConfig(), "zellij");
    const terminal = new Zellij(session);
    return { session, pane: Number(pane), tab: await terminal.launchTab(), terminal };
  } catch {
    return undefined;
  }
}

export async function activeWorkerPanes(
  snapshot: RuntimeStatus,
  connect: (session: string) => Pick<Zellij, "identity" | "panes"> = (session) => new Zellij(session, undefined, false),
): Promise<Map<string, ActiveWorkerPane>> {
  const workers = new Set(snapshot.activeWorkers);
  const reviewers = new Set(snapshot.activeReviewers);
  const sessions = new Map<string, Promise<{ socket: string; panes: Awaited<ReturnType<Zellij["panes"]>> }>>();
  const observe = (session: string) => {
    let observation = sessions.get(session);
    if (observation === undefined) {
      observation = Promise.resolve().then(async () => {
        const zellij = connect(session);
        return { socket: zellij.identity, panes: await zellij.panes() };
      });
      sessions.set(session, observation);
    }
    return observation;
  };
  const links = new Map<string, ActiveWorkerPane>();
  await Promise.all(
    snapshot.attempts.map(async (attempt) => {
      const { phase, pid, started, launchToken: token } = attempt;
      const active =
        (phase === ExecutionPhase.Running && workers.has(attempt.id)) ||
        (phase === ExecutionPhase.Reviewing && reviewers.has(attempt.id));
      if (!active || pid === undefined || started === undefined || token === undefined || attempt.launchSettled) return;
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
            hasBinding(pane.terminal_command, binding),
        );
        const [pane] = matches;
        if (matches.length !== 1 || pane === undefined) return;
        const key = createHash("sha256")
          .update(JSON.stringify([session, socket, pane.tab_id, pane.id, pid, started, token, phase]))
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

/** Re-observe instead of trusting a rendered link or a picker selection. */
export async function switchToWorkerPane(
  caller: WorkerPaneCaller,
  id: string,
  target: ActiveWorkerPane,
  read: () => Promise<RuntimeStatus | undefined>,
  stillCurrent: () => boolean,
  observe = { caller: workerPaneCaller, panes: activeWorkerPanes },
): Promise<void> {
  const snapshot = await read();
  const fresh = snapshot === undefined ? undefined : (await observe.panes(snapshot)).get(id);
  const source = fresh === undefined ? undefined : await observe.caller();
  if (
    source === undefined ||
    fresh === undefined ||
    source.session !== caller.session ||
    source.pane !== caller.pane ||
    source.tab !== caller.tab ||
    source.terminal.identity !== caller.terminal.identity ||
    fresh.href !== target.href ||
    fresh.session !== target.session ||
    fresh.socket !== target.socket ||
    fresh.pane !== target.pane ||
    !stillCurrent()
  )
    throw new Error("The worker pane changed or is no longer available");
  await source.terminal.switchToPane(fresh.session, fresh.pane);
}

type WorkerTerminal = Pick<Zellij, "identity" | "detachedTab" | "panes" | "launch" | "renamePane" | "renameTab">;

export const workerPaneTagVariable = "STUDIO_WORKER_PANE_TAG";
export const workerPaneIdVariable = "STUDIO_WORKER_PANE_ID";

function uniqueTag(id: string, occupied: (tag: string) => boolean): string {
  const compact = id.replaceAll("-", "");
  for (let length = 8; length <= 12; length++) {
    const tag = compact.slice(0, length);
    if (!occupied(tag)) return tag;
  }
  const prefix = compact.slice(0, 8);
  let number = 2;
  while (occupied(`${prefix}-${String(number)}`)) number++;
  return `${prefix}-${String(number)}`;
}

function hasBinding(command: string | null | undefined, binding: string): boolean {
  return command?.split(/\s+/u).includes(binding) === true;
}

export function workerPaneTag(token: string, commands: readonly (string | null | undefined)[]): string {
  return uniqueTag(token, (tag) => commands.some((command) => hasBinding(command, `${workerPaneTagVariable}=${tag}`)));
}

export function workerPaneTitle(role: "Worker" | "Review", tag: string, title: string): string {
  const label = statusLine(title);
  return stripTerminalSequences(truncateToWidth(`${role} ${tag} · ${label === "" ? "Task" : label}`, 48, "…"));
}

export async function setWorkerPaneRole(attempt: Execution, token: string, role: "Worker" | "Review"): Promise<void> {
  const target = attempt.hostTerminal;
  const tag = process.env[workerPaneTagVariable];
  if (target === undefined || tag === undefined || attempt.interactive !== undefined || attempt.launchToken !== token)
    return;
  try {
    const caller = process.env[workerPaneIdVariable];
    if (caller === undefined || !/^\d+$/u.test(caller)) throw new Error("Missing the recorded worker pane address");
    const zellij = new Zellij(target.session, undefined, false);
    const paneId = Number(caller);
    if (zellij.identity !== target.socket) throw new Error("Worker session was replaced");
    const pane = (await zellij.panes()).find(
      (entry) =>
        entry.id === paneId &&
        entry.tab_id === target.tab &&
        !entry.is_plugin &&
        !entry.exited &&
        hasBinding(entry.terminal_command, `STUDIO_LAUNCH_TOKEN=${token}`) &&
        hasBinding(entry.terminal_command, `${workerPaneTagVariable}=${tag}`),
    );
    if (pane === undefined) throw new Error("The current pane does not match the worker launch");
    await zellij.renamePane(pane.id, workerPaneTitle(role, tag, attempt.bead?.title ?? ""));
  } catch (error) {
    console.error(`Studio could not set the worker pane title: ${processFailure(error).message}`);
  }
}

export function workerTerminalEnvironment(baseline: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...baseline };
  delete env["ZELLIJ"];
  delete env["ZELLIJ_SESSION_NAME"];
  delete env["ZELLIJ_PANE_ID"];
  return env;
}

/** One session per supervisor incarnation; do not recreate or adopt a replaced target. */
export function workerTerminal(
  supervisorId: string,
  baseline: NodeJS.ProcessEnv = process.env,
  adapters: { run: typeof run; connect(session: string): WorkerTerminal } = {
    run,
    connect: (session) => new Zellij(session, undefined, false),
  },
) {
  let name: string | undefined;
  let identity: string | undefined;
  let confirmed = false;
  let titled = false;
  let dashboardPane: number | undefined;
  const marker = `STUDIO_RUNTIME_OWNER=${supervisorId}`;
  async function ensure(executable: string, cwd: string): Promise<string> {
    if (name === undefined) {
      const options = { cwd, env: workerTerminalEnvironment(baseline) };
      const sessions = await adapters.run(executable, ["list-sessions", "--short"], options).catch((error: unknown) => {
        const failure = processFailure(error);
        if (failure.code === 1 && failure.stderr?.trim() === "No active zellij sessions found.") return "";
        throw error;
      });
      const occupied = new Set(sessions.split(/\r?\n/u));
      name = `studio-runtime-${uniqueTag(supervisorId, (tag) => occupied.has(`studio-runtime-${tag}`))}`;
      await adapters.run(
        executable,
        [
          "attach",
          "--create-background",
          name,
          "--",
          "/usr/bin/env",
          marker,
          join(cwd, "scripts/studio"),
          "runtime",
          "status",
        ],
        options,
      );
      confirmed = true;
    }
    if (!confirmed)
      throw new Error(
        `Creation of Studio worker session ${name} is unconfirmed; inspect it before restarting the runtime`,
      );
    const zellij = connect(name);
    if (!titled) {
      const [dashboard, ...others] = (await zellij.panes()).filter(
        (pane) => !pane.is_plugin && !pane.exited && hasBinding(pane.terminal_command, marker),
      );
      if (dashboard === undefined || others.length > 0)
        throw new Error(`Could not confirm the dashboard for Studio worker session ${name}`);
      identity = zellij.identity;
      await zellij.renameTab(dashboard.tab_id, "Studio Runtime");
      await zellij.renamePane(dashboard.id, "Runtime Status");
      dashboardPane = dashboard.id;
      titled = true;
    }
    return name;
  }
  function connect(name: string): WorkerTerminal {
    const zellij = adapters.connect(name);
    if (identity !== undefined && zellij.identity !== identity)
      throw new Error(`Studio worker session ${name} was replaced; inspect it before restarting the runtime`);
    return zellij;
  }
  async function target() {
    if (name === undefined || !titled || dashboardPane === undefined)
      throw new Error("Studio worker session is not ready");
    const zellij = connect(name);
    const tab = await zellij.detachedTab();
    const panes = (await zellij.panes()).filter((pane) => !pane.is_plugin && pane.tab_id === tab);
    const dashboard = panes.find(
      (pane) => pane.id === dashboardPane && !pane.exited && hasBinding(pane.terminal_command, marker),
    );
    const worker = panes.find(
      (pane) =>
        !pane.exited &&
        !pane.is_floating &&
        !pane.is_suppressed &&
        /(?:^|\s)STUDIO_LAUNCH_TOKEN=[a-f0-9-]{36}(?:\s|$)/u.test(pane.terminal_command ?? ""),
    );
    return {
      zellij,
      name,
      tab,
      panes,
      placement:
        worker !== undefined
          ? { anchor: worker.id, stack: true }
          : dashboard !== undefined
            ? { anchor: dashboard.id, stack: false }
            : ("tiled" as const),
    };
  }
  return { ensure, target };
}
