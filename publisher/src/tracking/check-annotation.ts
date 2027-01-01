import { stripVTControlCharacters } from "node:util";
import { possibleFailedStepWindows } from "./job-logs.js";
import { compact, exceptionHeader, genericExit } from "./excerpts.js";

interface CheckAnnotation {
  excerpt: string;
  path?: string;
  line?: number;
  endLine?: number;
}

function sourceLine(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 4_294_967_295
    ? value
    : undefined;
}

function sourcePath(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value !== value.trim() ||
    value === ".github" ||
    Buffer.byteLength(value) > 480 ||
    /[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ||
    /^(?:[a-z][a-z0-9+.-]*:|~\/)/iu.test(value) ||
    value.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    return undefined;
  }

  return value;
}

export function failedCheckAnnotation(value: unknown): CheckAnnotation | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const rows: unknown[] = value;
  let best: CheckAnnotation | undefined;
  let bestRank = -1;
  for (const row of rows.slice(0, 100)) {
    if (
      typeof row !== "object" ||
      row === null ||
      !("annotation_level" in row) ||
      row.annotation_level !== "failure"
    ) {
      continue;
    }

    const texts = [
      "message" in row ? row.message : undefined,
      "title" in row ? row.title : undefined,
    ]
      .filter((text): text is string => typeof text === "string")
      .map((text) => compact(text, 480))
      .filter((text) => text !== "");
    const excerpt = texts.find((text) => !genericExit.test(text)) ?? texts[0];
    if (excerpt === undefined) {
      continue;
    }

    const path = sourcePath("path" in row ? row.path : undefined);
    const line = path !== undefined && "start_line" in row ? sourceLine(row.start_line) : undefined;
    const end = "end_line" in row ? sourceLine(row.end_line) : undefined;
    const rank = (genericExit.test(excerpt) ? 0 : 2) + (line === undefined ? 0 : 1);
    if (rank <= bestRank) {
      continue;
    }

    best = {
      excerpt,
      ...(path === undefined ? {} : { path }),
      ...(line === undefined ? {} : { line }),
      ...(line !== undefined && end !== undefined && end > line ? { endLine: end } : {}),
    };
    bestRank = rank;
    if (rank === 3) {
      break;
    }
  }
  return best;
}

const locatedFrame = /^at\s+[^\r\n]+:[1-9]\d*:[1-9]\d*\)?$/u;

// The caller has verified this job belongs to the check. Join only an adjacent, timestamped exception and exact frame.
export function annotationLogExcerpt(log: string, annotation: string, metadata: unknown): string {
  const frame = stripVTControlCharacters(annotation).trim();
  const original = compact(frame, 480);
  if (!locatedFrame.test(frame)) {
    return original;
  }

  const windows = possibleFailedStepWindows(metadata);
  if (windows.length === 0) {
    return original;
  }

  let previous: { text: string; at: number } | undefined;
  let header: string | undefined;
  for (const line of log.split("\n")) {
    const match = /^\uFEFF?(\d{4}-\d\d-\d\dT\S+)\s+(.*)$/u.exec(line.trimEnd());
    const at = Date.parse(match?.[1] ?? "");
    const text = match?.[2] === undefined ? undefined : stripVTControlCharacters(match[2]).trim();
    if (text === frame && windows.some((window) => at >= window.start && at < window.end)) {
      if (previous === undefined || previous.at > at || !exceptionHeader.test(previous.text)) {
        return original;
      }

      const headerAt = previous.at;
      if (!windows.some((window) => headerAt >= window.start && at < window.end)) {
        return original;
      }

      if (header !== undefined && header !== previous.text) {
        return original;
      }

      header = previous.text;
    }

    previous = text !== undefined && Number.isFinite(at) ? { text, at } : undefined;
  }
  return header === undefined ? original : compact(`${header}\n${frame}`, 480);
}
