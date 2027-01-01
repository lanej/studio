import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { analyzeShell } from "../code-intelligence/shell-syntax.ts";
import { maxSyntaxSourceBytes } from "../code-intelligence/tree-sitter.ts";
import { workflowRunLanguages } from "../code-intelligence/workflow-syntax.ts";
import type { SearchSourceRow } from "./search-renderer.ts";

// Retain only the displayed source and its language. Replaying a result never
// reopens a file that may since have changed, moved, or disappeared.
export const searchSyntax = z
  .array(
    z.object({
      row: z.number().int().nonnegative(),
      source: z.string().max(50_000),
      language: z.enum(["bash", "python", "powershell"]),
    }),
  )
  .max(256);

async function workflowSource(path: string): Promise<string | undefined> {
  let file: FileHandle | undefined;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.size > maxSyntaxSourceBytes) {
      return undefined;
    }

    const buffer = Buffer.alloc(maxSyntaxSourceBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) {
        break;
      }

      length += bytesRead;
    }
    return length > maxSyntaxSourceBytes ? undefined : buffer.toString("utf8", 0, length);
  } catch {
    return undefined;
  } finally {
    await file?.close().catch(() => {});
  }
}

export async function captureSearchSyntax(
  cwd: string,
  command: string,
  rows: readonly SearchSourceRow[],
) {
  const syntax: z.infer<typeof searchSyntax> = [];
  // A shell can change directory within its command. Without a resolved path,
  // the session directory is insufficient evidence for a relative result.
  const changesDirectory = analyzeShell(command)?.styles.some(
    (style) => style.role === "syntaxFunction" && basename(style.raw) === "cd",
  );
  const files = new Map<string, SearchSourceRow[]>();
  for (const row of rows.slice(0, 256)) {
    if (!/(?:^|[/\\])\.github[/\\]workflows[/\\][^/\\]+\.ya?ml$/iu.test(row.path)) {
      continue;
    }

    if (changesDirectory === true && !isAbsolute(row.path)) {
      continue;
    }

    const path = resolve(cwd, row.path);
    let matches = files.get(path);
    if (!matches) {
      if (files.size >= 8) {
        continue;
      }

      matches = [];
      files.set(path, matches);
    }

    matches.push(row);
  }
  for (const [path, matches] of files) {
    const source = await workflowSource(path);
    if (source === undefined) {
      continue;
    }

    const lines = source.split(/\r?\n/u);
    const languages = workflowRunLanguages(source);
    for (const match of matches) {
      const language = languages.get(match.line);
      if (language === undefined || lines[match.line - 1] !== match.source) {
        continue;
      }

      const entry = searchSyntax.element.safeParse({
        row: match.row,
        source: match.source,
        language,
      });
      if (entry.success) {
        syntax.push(entry.data);
      }
    }
  }
  return syntax;
}
