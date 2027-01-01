import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

export const sourceManifest = "source-files.json";
export const sourceRoot = fileURLToPath(new URL("../", import.meta.url));
const ignored = new Set([".git", ".socrates", "node_modules", ".aot", "__pycache__"]);
const copydeskSource = "vendor/copydesk";

export function selectSourceFiles(directory: string): string[] {
  const root = realpathSync(directory);
  const git = (args: string[]) =>
    spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const top = git(["rev-parse", "--show-toplevel"]);
  const belongsToGit =
    top.status === 0 &&
    (realpathSync(top.stdout.trim()) === root ||
      git(["ls-files", "--error-unmatch", "--", "package.json"]).status === 0);
  let names: unknown;
  if (belongsToGit) {
    const listed = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "."]);
    if (listed.status !== 0) {
      throw new Error("Could not list Studio sources", { cause: listed.error ?? listed.stderr });
    }

    names = listed.stdout.split("\0").filter((name) => name !== "");
  } else {
    const manifest = join(root, sourceManifest);
    if (lstatSync(manifest, { throwIfNoEntry: false })?.isFile() !== true) {
      throw new Error(
        "Source selection requires a Git checkout or exported source-files.json manifest",
      );
    }

    names = JSON.parse(readFileSync(manifest, "utf8"));
  }

  if (!Array.isArray(names) || !names.every((name): name is string => typeof name === "string")) {
    throw new Error("Invalid source manifest");
  }

  const selected = [...new Set(names)].sort().filter((name) => {
    const parts = name.split("/");
    if (
      isAbsolute(name) ||
      name.includes("\\") ||
      name.includes("\0") ||
      parts.some((part) => part === ".." || part === "." || part === "")
    ) {
      throw new Error(`Invalid source path: ${name}`);
    }

    if (parts.some((part) => ignored.has(part))) {
      return false;
    }

    let current = root;
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      const info = lstatSync(current, { throwIfNoEntry: false });
      if (info === undefined) {
        if (belongsToGit) {
          return false;
        }

        throw new Error(`Missing declared source: ${name}`);
      }

      if (info.isSymbolicLink()) {
        if (name === copydeskSource && current === join(root, copydeskSource)) {
          return true;
        }

        throw new Error(`Refusing source symlink: ${name}`);
      }

      const last = index === parts.length - 1;
      if (last ? !info.isFile() : !info.isDirectory()) {
        throw new Error(`Source is not a regular file: ${name}`);
      }
    }
    return true;
  });

  return selected
    .flatMap((name) => {
      if (name !== copydeskSource) {
        return [name];
      }

      const physical = realpathSync(join(root, name));
      const sibling = join(dirname(root), "copydesk");
      if (!lstatSync(sibling).isDirectory() || physical !== sibling) {
        throw new Error("Copydesk link must target the collection's Copydesk source");
      }

      return selectSourceFiles(physical).map((file) => `${copydeskSource}/${file}`);
    })
    .sort();
}
