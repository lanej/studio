import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, signalProcessGroup } from "../process.ts";

export async function gitState(
  cwd: string,
  branch: string,
  execute?: (args: string[], env?: NodeJS.ProcessEnv) => Promise<string>,
) {
  const command =
    execute ??
    ((args: string[], env?: NodeJS.ProcessEnv) =>
      run("git", args, { cwd, ...(!env ? {} : { env }) }));
  const git = async (...args: string[]) => (await command(args)).trim();
  if ((await git("symbolic-ref", "--short", "HEAD")) !== branch) {
    throw new Error("The managed checkout changed branches");
  }

  const head = await git("rev-parse", "HEAD");
  // A private index fingerprints staged, unstaged and new nonignored files without changing the operator's index.
  const temporary = await mkdtemp(join(tmpdir(), "studio-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(temporary, "index") };
    const indexed = async (...args: string[]) => (await command(args, env)).trim();
    await indexed("read-tree", head);
    await indexed("add", "-A", "--", ".");
    return { gitHead: head, gitState: await indexed("write-tree") };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function runCheck(
  argv: string[],
  cwd: string,
  signal?: AbortSignal,
  onSpawn?: (pid: number) => Promise<void>,
  environment?: NodeJS.ProcessEnv,
): Promise<{ exitCode: number | null; output: string }> {
  const [program, ...args] = argv;
  if (program === undefined || program.length === 0) {
    throw new Error("A verification executable is required");
  }

  signal?.throwIfAborted();

  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      ...(!environment ? {} : { env: environment }),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      detached: true,
    });
    let tail = Buffer.alloc(0);
    const collect = (chunk: Buffer) => {
      tail = Buffer.concat([tail, chunk.subarray(-8192)]).subarray(-8192);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    let escalation: NodeJS.Timeout | undefined;
    let groupKilled = false;
    const terminate = (name: NodeJS.Signals) => {
      if (child.pid === undefined || groupKilled) {
        return;
      }

      try {
        signalProcessGroup(child.pid, name);
        if (name === "SIGKILL") {
          groupKilled = true;
        }
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    };
    const cancel = () => {
      terminate("SIGTERM");
      escalation = setTimeout(() => {
        terminate("SIGKILL");
      }, 1000);
      escalation.unref();
    };
    let receiptError: unknown;
    const receipt =
      child.pid === undefined || !onSpawn
        ? Promise.resolve()
        : onSpawn(child.pid).catch((error: unknown) => {
            receiptError = error;
            cancel();
          });
    signal?.addEventListener("abort", cancel, { once: true });
    child.once("exit", () => {
      terminate("SIGKILL");
    });
    child.once("error", reject);
    child.once("close", (code, termination) => {
      void receipt
        .then(() => {
          signal?.removeEventListener("abort", cancel);
          if (escalation) {
            clearTimeout(escalation);
          }

          terminate("SIGKILL");
          if (receiptError !== undefined) {
            reject(
              receiptError instanceof Error
                ? receiptError
                : new Error(
                    typeof receiptError === "string"
                      ? receiptError
                      : "Verification process receipt could not be persisted",
                  ),
            );
            return;
          }

          if (signal?.aborted === true) {
            reject(new Error("Verification cancelled. The bead remains open"));
            return;
          }

          const output = tail.toString("utf8");
          resolve({
            exitCode: code,
            output: termination === null ? output : `${output}\nTerminated by ${termination}`,
          });
        })
        .catch((error: unknown) => {
          reject(error instanceof Error ? error : new Error(String(error)));
        });
    });
  });
}
