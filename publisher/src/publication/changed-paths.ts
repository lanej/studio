import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PublicationError, type Contract } from "./contract.js";

const exec = promisify(execFile);

export async function screenshotDiff(
  root: string,
  contract: Contract,
  head: string,
  base: string,
): Promise<string[] | undefined> {
  if ((contract.body?.screenshotPaths?.length ?? 0) === 0) return undefined;
  try {
    const { stdout } = await exec(
      "git",
      ["diff", "--name-only", "--no-renames", "-z", "--end-of-options", base + "..." + head, "--"],
      {
        cwd: root,
        timeout: 15000,
        maxBuffer: 1024 * 1024,
      },
    );
    return stdout.split("\0").filter(Boolean);
  } catch {
    throw new PublicationError(
      "screenshot_diff_unavailable",
      "Fetch the PR base branch and retry. Publisher needs the base and head commits to check the screenshot rule.",
    );
  }
}
