import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { processFailure } from "../process.ts";
import { previewSvg } from "./svg-preview.ts";

export const svgLimit = 128_000;
const maximumBytes = 1024 * 1024;
const digest = (png: Uint8Array) => createHash("sha256").update(png).digest("hex");

export function visualizationPath(root: string, revision: string) {
  if (!/^[a-f0-9]{64}$/u.test(revision)) {
    throw new Error("Invalid visualization revision.");
  }

  return join(root, `${revision}.png`);
}

export async function verifyVisualization(root: string, revision: string) {
  const file = visualizationPath(root, revision);
  try {
    if (!(await lstat(root)).isDirectory()) {
      throw new Error("Invalid visualization directory.");
    }

    const input = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await input.stat();
      if (
        !stat.isFile() ||
        stat.size > maximumBytes ||
        digest(await input.readFile()) !== revision
      ) {
        throw new Error("Changed visualization.");
      }
    } finally {
      await input.close();
    }
  } catch (error) {
    throw new Error(
      "The visualization is missing or changed. If the file still exists, move it aside before rendering again.",
      {
        cause: error,
      },
    );
  }
  return file;
}

export async function saveVisualization(root: string, svg: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (svg.length > svgLimit || svg.trim().length === 0) {
    throw new Error("Supply one complete SVG up to 128,000 characters.");
  }

  const png = await previewSvg(svg, signal);
  const bytes = Buffer.from(png, "base64");
  const revision = digest(bytes);
  const file = visualizationPath(root, revision);
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) {
    throw new Error("Expected a private visualization directory.");
  }

  const stage = await mkdtemp(join(root, ".render-"));
  try {
    const draft = join(stage, "view.png");
    await writeFile(draft, bytes, { mode: 0o600, signal });
    signal?.throwIfAborted();
    try {
      await link(draft, file);
    } catch (error) {
      if (processFailure(error).code !== "EEXIST") {
        throw error;
      }

      await verifyVisualization(root, revision);
    }
    return { revision, png };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
