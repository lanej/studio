import { nativeGit } from "../git/repository.js";
import { mkdir, mkdtemp, writeFile, readFile, lstat, rm } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";

const author = "Pi Fixture";
const email = "fixture@localhost";
const expected = { maxAttempts: 3, timeoutSeconds: 60, retryDelaySeconds: 1 };
const policyFile = "retry-policy.json";
export const conflictBrief =
  "Resolve the Git merge conflict in retry-policy.json. Preserve the target branch's maxAttempts of 3, take the source branch's timeoutSeconds of 60, and preserve retryDelaySeconds of 1. Read the conflict, write a combined policy, and validate it. Do not choose either branch unchanged.";

async function safeFile(path: string): Promise<string> {
  const file = join(path, policyFile);
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink() || info.size > 4096) {
    throw new Error("Invalid fixture policy file");
  }

  return file;
}

export async function createFixture(
  directory: string,
): Promise<{ path: string; conflict: string }> {
  const parent = join(directory, "fixtures");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if ((await lstat(parent)).isSymbolicLink()) {
    throw new Error("Fixture directory must not be a symlink");
  }

  const path = await mkdtemp(join(parent, "attempt-"));
  try {
    const git = nativeGit();
    git.initialize(path, "main");
    await writeFile(
      join(path, policyFile),
      JSON.stringify({ maxAttempts: 1, timeoutSeconds: 30, retryDelaySeconds: 1 }) + "\n",
    );
    git.stage(path, policyFile);
    git.newCommit(path, "base", author, email);
    git.createBranch(path, "source");
    await writeFile(
      join(path, policyFile),
      JSON.stringify({ maxAttempts: 3, timeoutSeconds: 30, retryDelaySeconds: 1 }) + "\n",
    );
    git.stage(path, policyFile);
    git.newCommit(path, "target attempt limit", author, email);
    git.checkout(path, "refs/heads/source");
    await writeFile(
      join(path, policyFile),
      JSON.stringify({ maxAttempts: 5, timeoutSeconds: 60, retryDelaySeconds: 1 }) + "\n",
    );
    git.stage(path, policyFile);
    const source = git.newCommit(path, "source timeout", author, email);
    git.checkout(path, "refs/heads/main");
    git.mergeFixture(path, source);
    const conflicts = git.conflictPaths(path);
    if (conflicts.length !== 1 || conflicts[0] !== policyFile) {
      throw new Error("Fixture did not produce the expected Git conflict");
    }

    return { path, conflict: await readFile(join(path, policyFile), "utf8") };
  } catch (error) {
    await rm(path, { recursive: true, force: true });
    throw error;
  }
}

export async function readConflict(path: string): Promise<{ brief: string; content: string }> {
  return { brief: conflictBrief, content: await readFile(await safeFile(path), "utf8") };
}

export async function writeResolution(path: string, policy: unknown): Promise<string> {
  if (policy === null || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error("Policy must be a JSON object");
  }

  const bytes = JSON.stringify(policy);
  if (bytes.length > 2048) {
    throw new Error("Policy is too large");
  }

  await writeFile(await safeFile(path), bytes + "\n");
  return "Policy written. Run validate_resolution before finishing.";
}

export async function validateResolution(
  path: string,
): Promise<{ valid: boolean; reason: string }> {
  try {
    const parsed: unknown = JSON.parse(await readFile(await safeFile(path), "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { valid: false, reason: "Resolution must be valid JSON without conflict markers" };
    }

    const value: Record<string, unknown> = Object.fromEntries(Object.entries(parsed));
    const valid =
      Object.keys(value).sort().join() === Object.keys(expected).sort().join() &&
      Object.entries(expected).every(([key, v]) => value[key] === v);
    const paths = nativeGit().statusPaths(path, "plain");
    if (paths.some((file) => file !== policyFile)) {
      return { valid: false, reason: "Unrelated fixture paths changed" };
    }

    return {
      valid,
      reason: valid
        ? "Combined policy satisfies the job brief"
        : "Expected maxAttempts=3, timeoutSeconds=60, retryDelaySeconds=1 and no other keys",
    };
  } catch {
    return { valid: false, reason: "Resolution must be valid JSON without conflict markers" };
  }
}

export async function finishFixture(path: string, signal?: AbortSignal): Promise<string> {
  const validation = await validateResolution(path);
  if (!validation.valid) {
    throw new Error(validation.reason);
  }

  signal?.throwIfAborted();
  const git = nativeGit();
  git.commit(path, "MERGE_HEAD");
  git.stage(path, policyFile);
  const mergeCommit = git.newCommit(path, "resolve retry policy conflict", author, email);
  if (git.statusPaths(path, "plain").length !== 0) {
    throw new Error("Fixture is not clean after merge");
  }

  return JSON.stringify({ policy: expected, mergeCommit, clean: true });
}

export async function removeFixture(directory: string, path: string): Promise<void> {
  if (
    dirname(resolve(path)) !== resolve(directory, "fixtures") ||
    path.split("/").at(-1)?.startsWith("attempt-") !== true
  ) {
    throw new Error("Refusing cleanup outside owned fixtures");
  }

  await rm(path, { recursive: true, force: true });
}
