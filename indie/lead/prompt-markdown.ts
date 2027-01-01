import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  sliceByColumn,
  stripTerminalSequences,
  visibleWidth,
  type EditorTheme,
  type MarkdownTheme,
} from "@earendil-works/pi-tui";
import { Lexer, type Token } from "marked";

function inline(token: Token, md: MarkdownTheme): string {
  // Keep delimiters, escapes and URLs editable. Only the raw source can be painted.
  const { raw } = token;
  switch (token.type) {
    case "codespan":
      return md.code(raw);
    case "strong":
      return md.bold(raw);
    case "em":
      return md.italic(raw);
    case "del":
      return md.strikethrough(raw);
    case "link":
    case "image": {
      const url = raw.lastIndexOf("](");
      if (url < 0) {
        return md.link(raw);
      }

      return md.link(raw.slice(0, url + 1)) + md.linkUrl(raw.slice(url + 1));
    }
    default:
      return raw;
  }
}

function prose(line: string, md: MarkdownTheme): string {
  const quote = /^ {0,3}(?:> *)+/u.exec(line)?.[0] ?? "";
  const body = line.slice(quote.length);
  const bullet = /^ *(?:[-+*]|\d{1,9}[.)]) +(?:\[[ xX]\] +)?/u.exec(body)?.[0] ?? "";
  const text = body.slice(bullet.length);
  const content = Lexer.lexInline(text)
    .map((token) => inline(token, md))
    .join("");
  const prefix =
    (quote === "" ? "" : md.quoteBorder(quote)) + (bullet === "" ? "" : md.listBullet(bullet));
  if (/^ {0,3}#{1,6}(?: |$)/u.test(text)) {
    return prefix + md.heading(md.bold(content));
  }

  return prefix + (quote === "" ? content : md.quote(content));
}

function highlight(lines: readonly string[], md: MarkdownTheme): string[] {
  const result: string[] = [];
  const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const match = fence.exec(line);
    const marker = match?.[1];
    if (marker === undefined) {
      result.push(prose(line, md));
      continue;
    }

    result.push(md.codeBlockBorder(line));
    const start = i + 1;
    // An incomplete fence extends to the end of the draft while the user types.
    for (i = start; i < lines.length; i++) {
      const end = fence.exec(lines[i] ?? "");
      if (end?.[1]?.startsWith(marker) === true && end[2]?.trim() === "") {
        break;
      }
    }
    const code = lines.slice(start, i);
    if (code.length > 0) {
      const language = match?.[2]?.trim().split(/\s+/u)[0];
      const styled = md.highlightCode?.(code.join("\n"), language);
      result.push(...(styled?.length === code.length ? styled : code.map(md.codeBlock)));
    }

    const closing = lines[i];
    if (closing !== undefined) {
      result.push(md.codeBlockBorder(closing));
    }
  }
  return result;
}

/** Cache only this editor's current draft. Cursor motion, resizing and spinner ticks reuse the same logical lines. */
export function promptMarkdown(theme: Theme): NonNullable<EditorTheme["styleText"]> {
  let cached: { source: string; palette: Theme["colors"]; colored: string[] } | undefined;

  return (lines) => {
    const source = lines.join("\n");
    // Keep commands and large pasted documents off the interactive Markdown path.
    if (
      source === "" ||
      source.startsWith("/") ||
      (source.startsWith("!") && !source.startsWith("![")) ||
      source.length > 64 * 1024
    ) {
      cached = undefined;
      return undefined;
    }

    // Pi exposes a stable theme proxy whose palette changes on reload.
    const palette = theme.colors;
    if (cached?.source !== source || cached.palette !== palette) {
      try {
        cached = { source, palette, colored: highlight(lines, getMarkdownTheme()) };
      } catch {
        // A parser failure must never prevent editing or submitting the draft.
        cached = { source, palette, colored: [] };
      }
    }

    const { colored } = cached;

    return (row, offset, text) => {
      const line = lines[row];
      const styled = colored[row];
      if (text === "" || line === undefined || styled === undefined || styled === line) {
        return text;
      }

      const fragment =
        text === line
          ? styled
          : `${sliceByColumn(styled, visibleWidth(line.slice(0, offset)), visibleWidth(text), true)}\x1b[0m`;
      return stripTerminalSequences(fragment) === text ? fragment : text;
    };
  };
}
