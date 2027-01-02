import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, lstat, readFile, writeFile } from "node:fs/promises";
import { join, resolve, relative, isAbsolute } from "node:path";
import type { RebaseSource } from "./types.js";
import type { ConflictVersions } from "./yaml.js";
import { nativeGit } from "../git/repository.js";
import { gitTransfer } from "../git/transport.js";

const exec = promisify(execFile);

export class RebaseWorkspace {
  private identity = { name: "", email: "" };

  constructor(
    readonly directory: string,
    readonly source: RebaseSource,
    private signal: AbortSignal,
    private remote = `https://github.com/${source.repository}.git`,
  ) {}

  usePublisherIdentity(): void {
    this.identity = { name: "Publisher", email: "publisher@localhost" };
  }

  toolVersion(): string {
    return nativeGit().version();
  }

  commit(message: string): string {
    this.signal.throwIfAborted();
    return nativeGit().newCommit(this.directory, message, this.identity.name, this.identity.email);
  }

  async prepare(): Promise<void> {
    this.signal.throwIfAborted();
    const git = nativeGit();
    for (const ref of [this.source.headRef, this.source.targetRef]) {
      if (!git.validBranch(ref)) {
        throw new Error("Invalid repair branch name");
      }
    }

    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    git.initialize(this.directory, "main");
    await gitTransfer(
      this.directory,
      this.remote,
      {
        kind: "fetch",
        refs: [
          `+refs/heads/${this.source.headRef}:refs/remotes/origin/source`,
          `+refs/heads/${this.source.targetRef}:refs/remotes/origin/target`,
        ],
      },
      this.signal,
    );
    this.signal.throwIfAborted();
    if (
      git.commit(this.directory, "refs/remotes/origin/source") !== this.source.headSha ||
      git.commit(this.directory, "refs/remotes/origin/target") !== this.source.targetSha
    ) {
      throw new Error("Branches moved before rebase; request a fresh attempt");
    }

    git.rejectMerges(this.directory, this.source.targetSha, this.source.headSha);
    git.checkout(this.directory, this.source.headSha);
  }

  rebase(continuing = false): string[] {
    this.signal.throwIfAborted();
    if (!continuing && nativeGit().isAncestor(this.directory, this.source.targetSha, "HEAD")) {
      return [];
    }

    return (
      nativeGit().rebase(
        this.directory,
        continuing ? "" : this.source.targetSha,
        this.identity.name,
        this.identity.email,
      ) ?? []
    );
  }

  async safePath(path: string, write = false): Promise<string> {
    if (
      path === "" ||
      isAbsolute(path) ||
      path.includes("\0") ||
      path.split(/[\\/]/u).some((part) => part === ".git" || part === "..") ||
      relative(this.directory, resolve(this.directory, path)).startsWith("..") ||
      resolve(this.directory, path) === this.directory
    ) {
      throw new Error("Invalid repair file path");
    }

    this.signal.throwIfAborted();
    if (!nativeGit().tracked(this.directory, path)) {
      throw new Error("Repair reads are limited to tracked files");
    }

    let current = this.directory;
    for (const part of path.split("/")) {
      current = join(current, part);
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new Error("Symlinks require manual repair");
      }
    }
    const info = await lstat(current);
    if (!info.isFile() || info.size > 256 * 1024) {
      throw new Error("Binary, deleted, or oversized files require manual repair");
    }

    if (write && !nativeGit().conflictPaths(this.directory).includes(path)) {
      throw new Error("Writes are limited to current conflicted files");
    }

    return current;
  }

  async read(path: string): Promise<string> {
    const text = await readFile(await this.safePath(path), "utf8");
    if (text.includes("\0")) {
      throw new Error("Binary conflict requires manual repair");
    }

    return text;
  }

  async write(path: string, content: string): Promise<void> {
    if (
      Buffer.byteLength(content) > 256 * 1024 ||
      /^(<<<<<<< |=======\s*$|>>>>>>> )/mu.test(content)
    ) {
      throw new Error("Resolution is too large or retains conflict markers");
    }

    await writeFile(await this.safePath(path, true), content);
  }

  async stage(paths: string[]): Promise<void> {
    for (const path of paths) {
      const content = await this.read(path);
      if (/^(<<<<<<< |=======\s*$|>>>>>>> )/mu.test(content)) {
        throw new Error("Conflict markers remain");
      }

      this.signal.throwIfAborted();
      nativeGit().stage(this.directory, path);
    }
  }

  async validate(checks: string[][], timeout: number): Promise<string> {
    this.signal.throwIfAborted();
    nativeGit().requireIdle(this.directory);
    if (nativeGit().statusPaths(this.directory, "plain").length > 0) {
      throw new Error("Rebase did not leave a clean worktree");
    }

    if (!nativeGit().isAncestor(this.directory, this.source.targetSha, "HEAD")) {
      throw new Error("Target commit is not an ancestor of the rebased head");
    }

    for (const command of checks) {
      const [binary, ...args] = command;
      if (binary === undefined || binary === "") {
        throw new Error("Missing check command");
      }

      try {
        await exec(binary, args, {
          cwd: this.directory,
          signal: this.signal,
          timeout,
          maxBuffer: 1024 * 1024,
        });
      } catch {
        throw new Error(`Validation failed: ${binary} ${args.join(" ")}`);
      }
    }
    if (nativeGit().statusPaths(this.directory, "plain").length > 0) {
      throw new Error("Validation modified tracked or untracked files; inspect before pushing");
    }

    return nativeGit().commit(this.directory, "HEAD");
  }

  conflictInputs(path: string): { refs: Partial<ConflictVersions>; inputs?: ConflictVersions } {
    this.signal.throwIfAborted();
    const git = nativeGit();
    const refs = git.conflictBlobs(this.directory, path);
    const texts: Partial<ConflictVersions> = {};
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    for (const side of ["base", "target", "replayed"] as const) {
      const blob = refs[side];
      if (blob === undefined) {
        continue;
      }

      try {
        const bytes = git.blobBytes(this.directory, blob, "repair");
        if (bytes !== undefined) {
          const value = decoder.decode(bytes);
          if (!value.includes("\0")) {
            texts[side] = value;
          }
        }
      } catch {
        // Unsupported blob content remains unavailable alongside its reference.
      }
    }

    if (texts.base === undefined || texts.target === undefined || texts.replayed === undefined) {
      return { refs };
    }

    return { refs, inputs: { base: texts.base, target: texts.target, replayed: texts.replayed } };
  }

  mergeText(inputs: ConflictVersions): string | undefined {
    this.signal.throwIfAborted();
    return nativeGit().mergeText(inputs.base, inputs.target, inputs.replayed);
  }

  remoteHead(ref = this.source.headRef): Promise<string> {
    return gitTransfer(
      this.directory,
      this.remote,
      { kind: "remoteHead", ref: `refs/heads/${ref}` },
      this.signal,
    );
  }

  async push(head: string, beforeSend?: () => void): Promise<void> {
    if ((await this.remoteHead(this.source.targetRef)) !== this.source.targetSha) {
      throw new Error("Target branch moved before push");
    }

    await gitTransfer(
      this.directory,
      this.remote,
      {
        kind: "push",
        ref: `+${head}:refs/heads/${this.source.headRef}`,
        expected: this.source.headSha,
      },
      this.signal,
      beforeSend,
    );
  }
}
