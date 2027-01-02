import { readFile, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { IssueRecord } from "./contracts.js";
import { nativeGit, repositoryRoot } from "../git/repository.js";
import { gitTransfer } from "../git/transport.js";

export async function issueGit(issue: IssueRecord, signal: AbortSignal, authorize: () => void) {
  const root = await realpath(issue.root);
  const workspace = await realpath(issue.workspace);
  const git = nativeGit();
  const common = await realpath(git.commonDir(root));
  const worktrees = join(common, "worktrees");
  for (const entry of await readdir(worktrees, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      continue;
    }

    const directory = join(worktrees, entry.name);
    const pointer = (await readFile(join(directory, "gitdir"), "utf8")).trim();
    if (resolve(directory, pointer) !== join(workspace, ".git")) {
      continue;
    }

    if (
      repositoryRoot(directory) !== workspace ||
      (await realpath(git.commonDir(directory))) !== common
    ) {
      break;
    }

    function permitted<T>(effect: () => T): T {
      signal.throwIfAborted();
      authorize();
      return effect();
    }

    return {
      branch: () => permitted(() => git.branch(directory)),
      head: () => permitted(() => git.commit(directory, "HEAD")),
      status: () => permitted(() => git.statusPaths(directory, "check-filters")),
      stage: () => {
        permitted(() => {
          git.stage(directory, "");
        });
      },
      commit: (message: string) => permitted(() => git.newCommit(directory, message, "", "")),
      requireIdle: () => {
        permitted(() => {
          git.requireIdle(directory);
        });
      },
      base: () => permitted(() => git.defaultBranch(directory)),
      origin: () => permitted(() => git.remoteUrl(directory, "origin")),
      push: (repository: string, head: string, ref: string) =>
        gitTransfer(
          directory,
          `https://github.com/${repository}.git`,
          {
            kind: "push",
            ref: `${head}:refs/heads/${ref}`,
          },
          signal,
          authorize,
        ),
    };
  }

  throw new Error("Workspace is not a registered linked checkout of the enrolled repository");
}
