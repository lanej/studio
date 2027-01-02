import { join, normalize } from "node:path";
import { packageRoot } from "../package-root.js";

interface CommittedFile {
  regular: boolean;
  contents?: string;
}

interface GitLibrary {
  initialize(path: string, branch: string): void;
  commonDir(cwd: string): string;
  statusPaths(cwd: string, filters: "plain" | "check-filters"): string[];
  stage(cwd: string, path: string): void;
  newCommit(cwd: string, message: string, name: string, email: string): string;
  requireIdle(cwd: string): void;
  createBranch(cwd: string, name: string): void;
  checkout(cwd: string, revision: string): void;
  conflictPaths(cwd: string): string[];
  conflictBlobs(cwd: string, path: string): { base?: string; target?: string; replayed?: string };
  tracked(cwd: string, path: string): boolean;
  metadataPath(cwd: string): string;
  indexEntries(
    cwd: string,
  ): { path: string; oid: string; stage: number; regular: boolean }[] | undefined;
  blobBytes(cwd: string, oid: string, scope: "repair" | "evidence"): Buffer | undefined;
  isAncestor(cwd: string, base: string, head: string): boolean;
  rejectMerges(cwd: string, base: string, head: string): void;
  rebase(cwd: string, base: string, name: string, email: string): string[] | undefined;
  mergeFixture(cwd: string, head: string): void;
  mergeText(base: string, target: string, replayed: string): string | undefined;
  version(): string;
  network(
    operation: "fetch" | "push" | "remoteHead",
    root: string,
    url: string,
    first: string,
    second: string,
    expected: string,
    token: string,
    flag: Buffer,
  ): Promise<string>;
  root(cwd: string): string;
  branch(cwd: string): string;
  defaultBranch(cwd: string): string;
  remoteUrl(cwd: string, remote: string): string;
  remoteUrls(cwd: string): string[];
  validBranch(branch: string): boolean;
  commit(cwd: string, revision: string): string;
  mergeBase(cwd: string, base: string, head: string): string;
  changedPaths(cwd: string, base: string, head: string): string[];
  committedFile(
    cwd: string,
    commit: string,
    path: string,
    limit: "intake" | "source",
  ): CommittedFile | undefined;
}

let library: GitLibrary | undefined;

export function nativeGit(): GitLibrary {
  if (library === undefined) {
    const path = join(packageRoot(), "dist/git/native.node");
    try {
      const module: { exports: unknown } = { exports: {} };
      process.dlopen(module, path);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- The staged Node-API addon defines this interface.
      library = module.exports as GitLibrary;
    } catch (cause) {
      throw new Error(
        "Cannot load Publisher's native Git library. Build Publisher and install libgit2.",
        { cause },
      );
    }
  }

  return library;
}

export function repositoryRoot(cwd: string): string {
  const root = normalize(nativeGit().root(cwd));
  return root.length > 1 && root.endsWith("/") ? root.slice(0, -1) : root;
}
