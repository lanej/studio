import { stripVTControlCharacters } from "node:util";

export function compact(value: string, limit: number): string {
  const clean = Array.from(stripVTControlCharacters(value))
    .filter(
      (character) =>
        character === "\n" ||
        character === "\t" ||
        (character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127),
    )
    .join("")
    .trim();
  if (Buffer.byteLength(clean) <= limit) {
    return clean;
  }

  let text = "";
  for (const point of clean) {
    if (Buffer.byteLength(text + point) > limit - 3) {
      break;
    }

    text += point;
  }
  return text + "…";
}

export const fatalLogLine = /FATAL ERROR:|heap out of memory/iu;
export const genericExit =
  /^(?:##\[error\]\s*)?(?:Error:\s*)?(?:process completed with exit code \d+\.?|the process .+ failed with exit code \d+\.?)$/iu;
export const exceptionHeader =
  /^(?:Uncaught (?:\(in promise\) )?)?(?:[\w.$]*Error|[\w.$]*Exception)(?: \[[A-Z0-9_]+\])?:\s*\S/u;

export function logExcerpt(log: string): string | undefined {
  const lines = log
    .split("\n")
    .map((line) =>
      compact(line.replace(/^(?:.*?\t[^\t]*\t)?(?:\uFEFF)?\d{4}-\d\d-\d\dT\S+\s*/, ""), 480),
    );
  let at = lines.findIndex((line) => fatalLogLine.test(line));
  if (at < 0) {
    at = lines.findIndex((line) => !genericExit.test(line) && exceptionHeader.test(line));
  }

  if (at < 0) {
    at = lines.findIndex(
      (line) =>
        !genericExit.test(line) &&
        /(?:##\[error\]|\berror\[[a-z0-9_-]+\]|\bError:|\bENOENT:|AssertionError|\(fail\)|\bFAIL\b|error TS\d)/i.test(
          line,
        ),
    );
  }

  if (at < 0) {
    return lines.find((line) => genericExit.test(line));
  }

  return compact(lines.slice(at, at + 4).join("\n"), 480);
}

// Check output may contain a whole transcript. Prefer a diagnostic and keep summaries to a single line.
export function checkOutputExcerpt(output: Record<string, unknown>): string | undefined {
  const text = output["text"];
  const summary = output["summary"];
  const title = output["title"];
  let wrapper: string | undefined;
  for (const value of [text, summary]) {
    if (typeof value !== "string") {
      continue;
    }

    const excerpt = logExcerpt(value);
    if (excerpt === undefined) {
      continue;
    }

    if (!genericExit.test(excerpt)) {
      return excerpt;
    }

    wrapper ??= excerpt;
  }
  const singleLineText = typeof text === "string" && !text.trim().includes("\n") ? text : undefined;
  for (const value of [title, summary, singleLineText]) {
    if (typeof value !== "string") {
      continue;
    }

    const line = value.split("\n").find((line) => line.trim() !== "");
    if (line !== undefined) {
      const excerpt = compact(line, 480);
      if (excerpt !== "" && !genericExit.test(excerpt)) {
        return excerpt;
      }

      if (excerpt !== "") {
        wrapper ??= excerpt;
      }
    }
  }
  return wrapper;
}
