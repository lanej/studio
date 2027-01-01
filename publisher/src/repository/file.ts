import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const publisherPolicyNames = ["publisher.toml", "octo-manager.toml"] as const;

export function readRepositoryFile(path: string): string | undefined {
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.size > 65536) {
      throw new Error("Policy files must be regular files of at most 64 KiB");
    }

    return readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }

    throw error;
  }
}

export function readPublisherPolicy(root: string) {
  for (const name of publisherPolicyNames) {
    const source = readRepositoryFile(join(root, name));
    if (source !== undefined) {
      return { name, source };
    }
  }
  return undefined;
}
