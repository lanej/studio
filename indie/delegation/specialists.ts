import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  parseSessionEntries,
  SessionManager,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { DelegateActivity, inline } from "./activity.ts";
import { commit, nameSchema, type Attempt } from "./contracts.ts";
import { stateHome, unresolved } from "./store.ts";
import { observeAllocation } from "./worktree.ts";
import { run } from "../process.ts";

export function specialistName(attempt: Attempt): string {
  return attempt.name ?? "Agent-" + attempt.id.slice(0, 8);
}

export function chooseName(
  records: readonly Attempt[],
  role: Attempt["role"],
  requested?: string,
  followup = "resume_agent",
): string {
  const taken = new Set(records.map((record) => specialistName(record).toLowerCase()));
  if (requested !== undefined) {
    const name = nameSchema.parse(requested);
    if (taken.has(name.toLowerCase())) {
      throw new Error(`${name} already exists. Use ${followup} to continue.`);
    }

    return name;
  }

  if (!taken.has(role)) {
    return role;
  }

  for (let i = 2; ; i++) {
    const name = `${role}_${String(i)}`;
    if (!taken.has(name)) {
      return name;
    }
  }
}

interface Owner {
  cwd: string;
  sessionManager: Pick<
    ExtensionContext["sessionManager"],
    "getSessionId" | "getBranch" | "getSessionFile"
  >;
}

export function belongsToLead(record: Attempt, ctx: Owner): boolean {
  return (
    record.parent === ctx.sessionManager.getSessionId() &&
    record.repository === ctx.cwd &&
    (record.origin === undefined ||
      ctx.sessionManager.getBranch().some((entry) => entry.id === record.origin))
  );
}

/** Read-only inventory. Never opens child transcripts or allocates worktrees. */
export function specialistRoster(
  records: readonly Attempt[],
  ctx: Owner,
  live: readonly DelegateActivity[],
) {
  return records
    .filter((record) => belongsToLead(record, ctx))
    .map((record) => {
      const agent = live.find((item) => item.attempt.id === record.id);
      const running = agent !== undefined && agent.ended === undefined;
      const name = specialistName(record);
      const saved = record.sessionFile !== undefined && existsSync(record.sessionFile);
      const checkout =
        record.worktree !== undefined && existsSync(join(record.worktree.path, ".git"));
      const resumable = !running && !unresolved(record) && saved && checkout;

      return {
        id: record.id,
        name,
        agent_name: "/root/" + name,
        agent_status: running ? agent.state : record.state,
        running,
        assignment: inline(record.assignment ?? agent?.brief ?? "").slice(0, 240),
        role: record.role,
        activity: running ? inline(agent.activity).slice(0, 120) : "",
        source: record.source,
        updatedAt: running ? agent.started : (record.updatedAt ?? null),
        resumable,
        available: running || (saved && !unresolved(record)),
      };
    })
    .sort((a, b) => {
      const active = Number(b.running) - Number(a.running);
      if (active !== 0) {
        return active;
      }

      const recent = (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
      return recent !== 0 ? recent : a.name.localeCompare(b.name);
    });
}

export type SpecialistRow = ReturnType<typeof specialistRoster>[number];

export function filterSpecialists(rows: readonly SpecialistRow[], query: string) {
  const terms = query.trim().toLowerCase().split(/\s+/u);

  return rows.filter((row) => {
    const searchable = [
      row.name,
      row.id,
      row.assignment,
      row.role,
      row.agent_status,
      row.activity,
      row.source,
    ]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => searchable.includes(term));
  });
}

export function filterSpecialistPaths(rows: readonly SpecialistRow[], prefix: string) {
  if (prefix === "" || prefix === "/root") {
    return rows;
  }

  const path = prefix.startsWith("/") ? prefix : "/root/" + prefix;
  return rows.filter((row) => row.agent_name === path || row.agent_name.startsWith(path + "/"));
}

export function matchesSpecialist(record: Attempt, query: string): boolean {
  const key = query.trim().toLowerCase();

  return (
    specialistName(record).toLowerCase() === key || (key.length >= 4 && record.id.startsWith(key))
  );
}

// Validate the saved header without opening a writable Pi session. SessionManager.open
// can initialize an empty file. A missing transcript must never start a fresh agent.
export function readSpecialist(record: Attempt, ctx: ExtensionContext) {
  const file = record.sessionFile;
  const parent = ctx.sessionManager.getSessionFile();
  const dir = join(stateHome(), "sessions", record.id);
  if (
    !belongsToLead(record, ctx) ||
    parent === undefined ||
    file === undefined ||
    record.session === undefined ||
    !record.worktree ||
    dirname(file) !== dir ||
    !lstatSync(dir).isDirectory() ||
    !lstatSync(file).isFile() ||
    dirname(realpathSync(file)) !== realpathSync(dir)
  ) {
    throw new Error("No saved specialist session belongs to this conversation.");
  }

  const entries = parseSessionEntries(readFileSync(file, "utf8"));
  const header = entries[0];
  if (
    header?.type !== "session" ||
    header.id !== record.session ||
    header.parentSession !== parent ||
    header.cwd !== record.worktree.path ||
    !entries.some((entry) => entry.type === "message")
  ) {
    throw new Error("The saved specialist session or its parent changed.");
  }

  return SessionManager.inMemory(header.cwd, undefined, entries).getBranch();
}

export function restoreSpecialist(record: Attempt, ctx: ExtensionContext) {
  const entries = readSpecialist(record, ctx);
  const agent = new DelegateActivity(record, "");
  agent.replay(entries);
  agent.ended = record.updatedAt ?? Date.now();
  agent.activity = "";
  return agent;
}

export async function verifyResume(record: Attempt, ctx: ExtensionContext, executable: string) {
  const tree = record.worktree;
  if (!tree || record.sessionFile === undefined) {
    throw new Error("No saved checkout or transcript for this specialist.");
  }

  readSpecialist(record, ctx);
  if (!existsSync(join(tree.path, ".git"))) {
    throw new Error("The original checkout is unavailable. Start a new specialist.");
  }

  const observed = await observeAllocation(record, executable);
  if (
    observed?.id !== tree.id ||
    observed.path !== tree.path ||
    observed.branch !== tree.branch ||
    observed.owner_id !== record.id
  ) {
    throw new Error("The original checkout is unavailable. Start a new specialist.");
  }

  const head = await run("git", ["rev-parse", "--verify", "HEAD"], { cwd: tree.path });
  if (commit.parse(head.trim()) !== record.source) {
    throw new Error("The specialist’s pinned revision changed.");
  }

  return { worktree: tree, resumeSessionFile: record.sessionFile };
}
