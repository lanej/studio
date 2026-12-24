import { createHash } from "node:crypto";
import { sha } from "@lanej/indie/execution/delivery-record.ts";

export type Git = (args: string[]) => Promise<string>;
export const fileLimit = 16 * 1024;
export const sessionLimit = 48 * 1024;

export function relativePath(path: string): string {
  if (
    path.length > 1024 ||
    /[\\\p{Cc}\uFFFD]/u.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === ".." || part === ".git")
  ) {
    throw new Error("Expected a normalized, repository-relative guidance path");
  }
  return path;
}

export interface Document {
  path: string;
  oid: string;
  text: string;
}

export function validateText({ path, text, oid }: Document): void {
  const size = Buffer.byteLength(text);
  // Git's blob identity also detects any lossy UTF-8 decoding by the process adapter.
  const actual = createHash("sha1").update(`blob ${size}\0`).update(text).digest("hex");
  if (size > fileLimit || text.includes("\0") || actual !== oid || !text.trim()) {
    throw new Error(`Invalid, empty or oversized guidance text at ${path}`);
  }
}

/** Index exactly one commit, including unusable entries so links cannot silently fall back. */
export async function snapshot(git: Git, commit: string) {
  const files = new Map<string, string | null>();
  const rows = await git(["ls-tree", "-rz", "--full-tree", sha.parse(commit)]);
  for (const row of rows.split("\0")) {
    if (!row) continue;
    const match = /^(\d+) (?:blob|commit) ([\da-f]{40})\t([\s\S]+)$/u.exec(row);
    if (!match?.[3] || !match[2] || files.has(match[3])) throw new Error("Invalid guidance tree entry");
    if (match[3].length > 4096 || match[3].split("/").length > 128)
      throw new Error("Guidance tree path exceeds limits");
    files.set(match[3], match[1] === "100644" || match[1] === "100755" ? match[2] : null);
    if (files.size > 50000) throw new Error("Guidance snapshot exceeds 50,000 entries");
  }
  const cache = new Map<string, Promise<Document>>();
  async function load(path: string): Promise<Document> {
    const oid = files.get(relativePath(path));
    if (!oid) throw new Error(`Missing or non-regular guidance file: ${path}`);
    const size = Number((await git(["cat-file", "-s", oid])).trim());
    if (!Number.isSafeInteger(size) || size < 1 || size > fileLimit) {
      throw new Error(`Guidance must be between 1 byte and 16 KiB: ${path}`);
    }
    const doc = { path, oid, text: await git(["cat-file", "blob", oid]) };
    validateText(doc);
    return doc;
  }
  return {
    files,
    read(path: string) {
      const prior = cache.get(path);
      if (prior) return prior;
      if (cache.size >= 256) throw new Error("Guidance discovery exceeds 256 documents");
      const next = load(path);
      cache.set(path, next);
      return next;
    },
  };
}
export type Snapshot = Awaited<ReturnType<typeof snapshot>>;
