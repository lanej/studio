import { cpSync, lstatSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { selectSourceFiles, sourceManifest, sourceRoot } from "./source-files.ts";

function resolveDestination(path: string): string {
  const info = lstatSync(path, { throwIfNoEntry: false });

  return info !== undefined
    ? realpathSync(path)
    : join(resolveDestination(dirname(path)), basename(path));
}

export function exportSource(destination: string): void {
  const root = realpathSync(sourceRoot);
  const target = resolveDestination(resolve(destination));
  const withinSource = relative(root, target);
  if (
    withinSource === "" ||
    (!isAbsolute(withinSource) && withinSource !== ".." && !withinSource.startsWith(`..${sep}`))
  ) {
    throw new Error("Export outside the source package");
  }

  const names = selectSourceFiles(root);
  mkdirSync(target, { recursive: true });
  if (readdirSync(target).length > 0) {
    throw new Error("Export destination must be empty");
  }

  for (const name of names) {
    const to = join(target, name);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(root, name), to, { errorOnExist: true, force: false, preserveTimestamps: true });
  }
  writeFileSync(
    join(target, sourceManifest),
    `${JSON.stringify([...new Set([...names, sourceManifest])].sort(), null, 2)}\n`,
  );
  console.log(`Exported standalone Studio source to ${target}`);
}

if (import.meta.main) {
  try {
    const destination = process.argv[2];
    if (destination === undefined) {
      throw new Error("Usage: bun scripts/export.ts DESTINATION");
    }

    exportSource(destination);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
