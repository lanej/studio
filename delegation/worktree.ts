import { join } from "node:path";
import { z } from "zod";
import { processFailure, run } from "../process.ts";
import { allocation, type Attempt } from "./contracts.ts";

const createEnvelope = z.object({
  schema_version: z.literal(1),
  command: z.literal("create"),
  result: allocation,
});
const inventory = z.object({
  schema_version: z.literal(1),
  command: z.literal("status"),
  result: z.object({
    tasks: z.array(z.looseObject({ owner_id: z.string().optional() })),
  }),
});

export async function allocate(
  attempt: Attempt,
  primary: string,
  executable: string,
): Promise<z.infer<typeof allocation>> {
  let receipt: z.infer<typeof allocation>;
  try {
    receipt = createEnvelope.parse(
      JSON.parse(
        await run(
          executable,
          ["create", "--agent", "pi", "--owner-id", attempt.id, "--base", attempt.source, "--json"],
          { cwd: attempt.repository, timeout: 90_000 },
        ),
      ),
    ).result;
  } catch {
    // A failed command may have created a protected checkout. Recover identity,
    // but leave admission uncertain because provisioning hooks may have failed.
    const stdout = await run(executable, ["status", "--json"], {
      cwd: attempt.repository,
    }).catch((error: unknown) => processFailure(error).stdout ?? "");
    const scan = inventory.safeParse(stdout.length > 0 ? JSON.parse(stdout) : null);
    if (scan.success) {
      const matches = scan.data.result.tasks.filter((task) => task.owner_id === attempt.id);
      const recovered = allocation.safeParse(matches.length === 1 ? matches[0] : null);
      if (recovered.success) attempt.worktree = recovered.data;
    }
    throw new Error("Worktree allocation could not be confirmed. Inspect the recorded owner before retrying.");
  }
  if (receipt.owner_id !== attempt.id || receipt.path !== join(primary, ".worktrees", `pi-${receipt.id.slice(0, 8)}`))
    throw new Error("Worktree manager returned an unexpected allocation");
  attempt.worktree = receipt;
  const cwd = receipt.path;
  const [head, branch] = await Promise.all([
    run("git", ["rev-parse", "--verify", "HEAD"], { cwd }),
    run("git", ["symbolic-ref", "--short", "HEAD"], { cwd }),
  ]);
  if (head.trim() !== attempt.source || branch.trim() !== receipt.branch)
    throw new Error("Managed checkout identity changed before launch");
  return receipt;
}
