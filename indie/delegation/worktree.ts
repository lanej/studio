import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { processFailure, run } from "../process.ts";
import { allocation, type Attempt } from "./contracts.ts";

const createEnvelope = z.object({
  schema_version: z.literal(1),
  command: z.literal("create"),
  result: allocation,
});
const ownerStatus = z.object({
  schema_version: z.literal(1),
  command: z.literal("status"),
  result: z.object({
    owner_id: z.string(),
    complete: z.boolean(),
    tasks: z
      .array(
        z.looseObject({
          owner_id: z.string(),
          agent: z.literal("pi"),
          state: z.enum(["creating", "active", "finished", "failed", "uncertain"]),
          observation: z.enum(["available", "missing", "identity_unverified", "unknown"]),
          observation_error: z.string().optional(),
          observed_path: z.string().refine(isAbsolute).nullable(),
          observed_branch: z.string().nullable(),
        }),
      )
      .max(1),
  }),
});

export function allocationAuthority(executable: string, repository: string) {
  const stateDirectory = process.env["XDG_STATE_HOME"];

  return {
    executable: resolve(repository, executable),
    stateDirectory: resolve(
      repository,
      stateDirectory === undefined || stateDirectory === ""
        ? join(homedir(), ".local", "state")
        : stateDirectory,
    ),
  };
}

export async function observeAllocation(
  attempt: Attempt,
  executable: string,
): Promise<z.infer<typeof allocation> | undefined> {
  const current = allocationAuthority(executable, attempt.repository);
  const original = attempt.allocationAuthority;
  const prefix = process.env["STUDIO_PREFIX"];
  const bin = resolve(
    attempt.repository,
    prefix === undefined || prefix === "" ? join(homedir(), ".local") : prefix,
    "bin",
  );
  const retired = join(bin, "worktree");
  const managedRename =
    original?.executable === retired &&
    current.executable === join(bin, "stagehand") &&
    !existsSync(retired);
  if (
    original !== undefined &&
    (original.stateDirectory !== current.stateDirectory ||
      (original.executable !== current.executable && !managedRename))
  ) {
    throw new Error(
      "The configured Worktree Manager or its state directory changed since allocation",
    );
  }

  let stdout: string;
  let commandError: unknown;
  try {
    stdout = await run(executable, ["status", "--owner-id", attempt.id], {
      cwd: attempt.repository,
      env: { ...process.env, WORKTREE_AGENT: "pi" },
    });
  } catch (error) {
    const partial = processFailure(error).stdout;
    if (partial === undefined || partial.trim() === "") {
      throw error;
    }

    commandError = error;
    stdout = partial;
  }
  let result: z.infer<typeof ownerStatus>["result"];
  try {
    result = ownerStatus.parse(JSON.parse(stdout)).result;
  } catch (error) {
    throw new Error("Worktree manager returned an invalid owner status response", {
      cause: commandError ?? error,
    });
  }

  const task = result.tasks[0];
  if (result.owner_id !== attempt.id || (task !== undefined && task.owner_id !== attempt.id)) {
    throw new Error("Worktree manager returned status for a different allocation owner");
  }

  if (commandError !== undefined || !result.complete) {
    throw new Error(
      task?.observation_error ?? "Worktree manager did not complete the owner lookup",
      {
        cause: commandError,
      },
    );
  }

  if (task === undefined) {
    return undefined;
  }

  if (
    task.state !== "creating" &&
    task.observation === "missing" &&
    task.observed_path === null &&
    task.observed_branch === null
  ) {
    return undefined;
  }

  if (task.observation !== "available" || task.observed_path === null) {
    throw new Error("Worktree manager returned conflicting checkout observations");
  }

  const receipt = allocation.parse(task);
  return { ...receipt, path: task.observed_path, branch: task.observed_branch ?? receipt.branch };
}

export async function allocate(
  attempt: Attempt,
  primary: string,
  executable: string,
): Promise<z.infer<typeof allocation>> {
  let receipt: z.infer<typeof allocation>;
  try {
    const stdout = await run(
      executable,
      [
        "create",
        "--agent",
        "pi",
        "--owner-id",
        attempt.id,
        "--base",
        attempt.source,
        "--verbose",
        "--json",
      ],
      { cwd: attempt.repository, timeout: 90_000 },
    );
    attempt.allocationExited = true;
    receipt = createEnvelope.parse(JSON.parse(stdout)).result;
  } catch (error) {
    const failure = processFailure(error);
    if (typeof failure.code === "number" && failure.signal == null) {
      attempt.allocationExited = true;
    }

    const stderr = failure.stderr?.trim();
    const problem = stderr === undefined || stderr === "" ? failure.message : stderr;
    try {
      const recovered = await observeAllocation(attempt, executable);
      if (recovered !== undefined) {
        attempt.worktree = recovered;
      }
    } catch (lookupError) {
      throw new Error(
        `Worktree allocation could not be confirmed: ${problem}. Owner lookup failed: ${processFailure(lookupError).message}`,
        { cause: error },
      );
    }
    throw new Error(
      `Worktree allocation could not be confirmed: ${problem}. Retry delegation to reconcile the attempt.`,
      {
        cause: error,
      },
    );
  }
  if (
    receipt.owner_id !== attempt.id ||
    receipt.path !== join(primary, ".worktrees", `pi-${receipt.id.slice(0, 8)}`)
  ) {
    delete attempt.allocationExited;
    throw new Error("Worktree manager returned an unexpected allocation");
  }

  attempt.worktree = receipt;
  const cwd = receipt.path;
  const [head, branch] = await Promise.all([
    run("git", ["rev-parse", "--verify", "HEAD"], { cwd }),
    run("git", ["symbolic-ref", "--short", "HEAD"], { cwd }),
  ]);
  if (head.trim() !== attempt.source || branch.trim() !== receipt.branch) {
    throw new Error("Managed checkout identity changed before launch");
  }

  return receipt;
}
