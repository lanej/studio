import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { processFailure } from "../process.ts";
import { previewHtml } from "./html-preview.ts";

export const htmlLimit = 128_000;
const maximumBytes = htmlLimit * 6 + 4096;
const digest = (html: string) => createHash("sha256").update(html).digest("hex");

function browserDocument(source: string) {
  const escaped = source
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; webrtc 'block'">
<meta name="referrer" content="no-referrer">
<title>Indie visualization</title>
<style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style>
<iframe title="Visualization" sandbox="allow-scripts" srcdoc="${escaped}"></iframe>`;
}

export function visualizationPath(root: string, revision: string) {
  if (!/^[a-f0-9]{64}$/u.test(revision)) throw new Error("Invalid visualization revision.");
  return join(root, `${revision}.html`);
}

export async function verifyVisualization(root: string, revision: string) {
  const file = visualizationPath(root, revision);
  try {
    if (!(await lstat(root)).isDirectory()) throw new Error("Invalid visualization directory.");
    const input = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await input.stat();
      if (!stat.isFile() || stat.size > maximumBytes || digest(await input.readFile("utf8")) !== revision)
        throw new Error("Changed visualization.");
    } finally {
      await input.close();
    }
  } catch (error) {
    throw new Error("The visualization is missing or changed. Render it again to create a new revision.", {
      cause: error,
    });
  }
  return file;
}

export async function saveVisualization(root: string, html: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (html.length > htmlLimit || html.trim().length === 0)
    throw new Error("Supply a complete visualization up to 128,000 characters.");
  const document = browserDocument(html);
  const revision = digest(document);
  const file = visualizationPath(root, revision);
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await lstat(root)).isDirectory()) throw new Error("Expected a private visualization directory.");
  const stage = await mkdtemp(join(root, ".render-"));
  try {
    const draft = join(stage, "view.html");
    await writeFile(draft, document, { mode: 0o600, signal });
    const png = await previewHtml(html, signal);
    signal?.throwIfAborted();
    try {
      await link(draft, file);
    } catch (error) {
      if (processFailure(error).code !== "EEXIST") throw error;
      await verifyVisualization(root, revision);
    }
    return { revision, png };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
