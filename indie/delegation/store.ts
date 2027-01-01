import { randomUUID } from "node:crypto";
import {
  linkSync,
  unlinkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { processFailure } from "../process.ts";
import { recordSchema, State, type Attempt } from "./contracts.ts";

export const stateHome = () =>
  join(process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local/state"), "studio");
const attemptRoot = () => join(stateHome(), "attempts");

export function save(attempt: Attempt): void {
  const root = attemptRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = join(root, `${attempt.id}.json`);
  const tmp = `${file}.${randomUUID()}`;
  writeFileSync(tmp, `${JSON.stringify(attempt)}\n`, {
    flag: "wx",
    mode: 0o600,
    flush: true,
  });
  renameSync(tmp, file);
}

// Two hosts can reopen the same parent. Serialize only the transition to ready,
// then let the durable attempt fence the runner until settlement.
export function claimResume(record: Attempt) {
  const path = join(attemptRoot(), record.id + ".json");
  const claim = path + ".resuming";
  try {
    linkSync(path, claim);
  } catch (error) {
    throw new Error("Cannot claim this specialist for resume.", { cause: error });
  }
  try {
    const saved = recordSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    if (unresolved(saved) || JSON.stringify(saved) !== JSON.stringify(recordSchema.parse(record))) {
      throw new Error("This specialist is busy or changed. Reopen the lead before resuming.");
    }

    save({ ...record, state: State.Ready });
    record.state = State.Ready;
  } finally {
    unlinkSync(claim);
  }
}

export function unresolved(attempt: Attempt): boolean {
  return (
    attempt.state === State.Allocating ||
    attempt.state === State.Ready ||
    attempt.state === State.Launching ||
    attempt.state === State.Uncertain
  );
}

export function existing(): Attempt[] {
  try {
    return readdirSync(attemptRoot())
      .filter((name) => name.endsWith(".json"))
      .map((name) =>
        recordSchema.parse(JSON.parse(readFileSync(join(attemptRoot(), name), "utf8"))),
      );
  } catch (error) {
    if (processFailure(error).code === "ENOENT") {
      return [];
    }

    throw error;
  }
}

export function settledDelegates(parent: string): { id: string; path: string }[] {
  const attempts = existing().filter((attempt) => attempt.parent === parent);
  if (attempts.some(unresolved)) {
    throw new Error("Resolve the lead's outstanding delegation before archiving");
  }

  return attempts.flatMap((attempt) =>
    attempt.sessionFile === undefined ? [] : [{ id: attempt.id, path: attempt.sessionFile }],
  );
}
