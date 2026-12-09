import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { stateDirectory } from "../config/state.ts";

/** Host-private, disposable experiments; this is not a project source directory. */
function isWithin(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

export function researchWorkspace(discoveryId: string, stateRoot = stateDirectory(), projectRoot?: string): string {
  const id = z.uuid().parse(discoveryId);
  const root = resolve(stateRoot);
  const project = projectRoot === undefined ? undefined : realpathSync(projectRoot);
  if (project !== undefined && isWithin(project, root))
    throw new Error("Socrates research must be outside the project checkout");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink())
    throw new Error("Studio state root is not a directory");
  if (project !== undefined && isWithin(project, realpathSync(root)))
    throw new Error("Socrates research must be outside the project checkout");

  let directory = root;
  for (const name of ["research", id]) {
    directory = join(directory, name);
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0)
      throw new Error("Socrates research directory is not private");
  }
  return realpathSync(directory);
}
