import { constants, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { createHash } from "node:crypto";
import { PublicationError } from "../contract.js";

export function readEvidenceFile(file: string, maxBytes: number, label: string): Buffer {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes) {
        throw new Error("Not a bounded regular file");
      }

      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (count === 0) {
          break;
        }

        length += count;
      }
      if (length !== stat.size) {
        throw new Error("File changed during read");
      }

      return buffer.subarray(0, length);
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new PublicationError(
      "evidence_file",
      "Could not read bounded regular " + label + " file (no symlinks).",
    );
  }
}

export function evidenceJSON(bytes: Buffer, label: string): unknown {
  try {
    const result: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return result;
  } catch {
    throw new PublicationError("evidence_json", "Invalid JSON in " + label + ".");
  }
}

export function evidenceDigest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
