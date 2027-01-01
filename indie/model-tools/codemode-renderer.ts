import {
  getMarkdownTheme,
  highlightCode,
  keyHint,
  type Theme,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { tokenizer } from "acorn";
import { z } from "zod";
import { highlightShellCommand, highlightSpans, isBunCall } from "./shell-preview.ts";

const script = z.object({ code: z.string().min(1) });

type ShellLiteral = { start: number; raw: string };

type CodePart = { code: string; shells?: ShellLiteral[] };

type Part = CodePart | { markdown: string };

// Only static, untagged templates have a known value without running user code.
export async function formatScript(source: string): Promise<Part[]> {
  const [prettier, acorn, walk] = await Promise.all([
    import("prettier"),
    import("acorn"),
    import("acorn-walk"),
  ]);
  const code = (
    await prettier.format(source, {
      parser: "babel",
      embeddedLanguageFormatting: "off",
      printWidth: 88,
    })
  ).trimEnd();
  const tree = acorn.parse(code, {
    ecmaVersion: "latest",
    sourceType: "module",
    allowReturnOutsideFunction: true,
  });
  const parts: Part[] = [];
  let start = 0;
  let shells: ShellLiteral[] = [];

  function addCode(end: number) {
    const text = code.slice(start, end);
    parts.push(shells.length > 0 ? { code: text, shells } : { code: text });
    shells = [];
  }

  walk.ancestor(tree, {
    Property(node, _, parents) {
      const call = parents.at(-3);
      if (
        call?.type !== "CallExpression" ||
        call.arguments[0] !== parents.at(-2) ||
        node.computed ||
        node.key.type !== "Identifier" ||
        node.key.name !== "command"
      ) {
        return;
      }

      const target = call.callee;
      if (
        target.type !== "MemberExpression" ||
        target.computed ||
        target.object.type !== "Identifier" ||
        target.object.name !== "tools" ||
        target.property.type !== "Identifier"
      ) {
        return;
      }

      // Only replace a verbatim literal. An escape or interpolation would put
      // Bash offsets in the decoded command instead of the visible JavaScript.
      const value = node.value;
      let command: unknown;
      if (value.type === "Literal") {
        command = value.value;
      }

      if (value.type === "TemplateLiteral" && value.expressions.length === 0) {
        command = value.quasis[0]?.value.cooked;
      }

      if (
        typeof command !== "string" ||
        value.start < start ||
        command !== code.slice(value.start + 1, value.end - 1) ||
        !isBunCall(target.property.name, command)
      ) {
        return;
      }

      shells.push({ start: value.start + 1 - start, raw: command });
    },
    TemplateLiteral(node, _, parents) {
      if (node.expressions.length > 0 || parents.at(-2)?.type === "TaggedTemplateExpression") {
        return;
      }

      const value = node.quasis[0]?.value.cooked;
      if (value == null || !isDocument(value)) {
        return;
      }

      addCode(node.start);
      parts.push({ markdown: value.trim() });
      start = node.end;
    },
  });
  addCode(code.length);
  return parts;
}

// Keep template delimiters outside the highlighter so a closing backtick
// cannot turn the rest of the script into a string.
function codeBlock({ code, shells }: CodePart, theme: Theme, closing: boolean, opening: boolean) {
  const tick = theme.fg("syntaxString", "`");
  const lines = highlightCode(shells ? code : code.replaceAll("\t", "  "), "javascript");
  const syntax = shells
    ? highlightSpans(code.split("\n"), lines, shells, ({ raw }) =>
        highlightShellCommand(raw, theme),
      ).replaceAll("\t", "  ")
    : lines.join("\n");
  const text = (closing ? tick : "") + syntax + (opening ? tick : "");
  const rows = text.split("\n");
  const indents = code.split("\n").map((line) => /^ */u.exec(line)?.[0] ?? "");
  let cached: { width: number; lines: string[] } | undefined;

  return {
    invalidate() {
      cached = undefined;
    },
    render(width: number) {
      if (cached?.width === width) {
        return cached.lines;
      }

      const lines = rows.flatMap((row, i) => {
        const indent = (indents[i] ?? "").slice(0, Math.floor(width / 2));
        if (indent === "") {
          return wrapTextWithAnsi(row, width);
        }

        // Text may start with a color escape before its indentation.
        const wrapped = wrapTextWithAnsi(row.replace(indent, ""), width - indent.length);
        return wrapped.map((line) => indent + line);
      });
      cached = { width, lines };
      return lines;
    },
  };
}

// The tokenizer yields complete tokens even when the last string, call or
// array is unfinished. Keep the unparsed suffix verbatim on every frame.
function streamingScript(source: string): Part[] {
  const parts: Part[] = [];
  let code = "";
  let cursor = 0;
  let depth = 0;
  let previous = "";
  let beforePrevious = "";

  const flushDocument = (value: string) => {
    parts.push({ code: code.slice(0, -1) }, { markdown: value.trim() });
    code = "";
  };
  try {
    for (const token of tokenizer(source, { ecmaVersion: "latest" })) {
      const label = token.type.label;
      const gap = source.slice(cursor, token.start);
      const raw = source.slice(token.start, token.end);
      if (token.start < cursor) {
        continue;
      }

      if (
        label === "template" &&
        previous === "`" &&
        canStartDocument(beforePrevious) &&
        source[token.end] === "`" &&
        "value" in token &&
        typeof token.value === "string" &&
        isDocument(token.value)
      ) {
        flushDocument(token.value);
        cursor = token.end + 1;
        previous = "document";
        continue;
      }

      const closing = [")", "]", "}"].includes(label);
      if (closing) {
        depth = Math.max(0, depth - 1);
      }

      const opening = ["(", "[", "{", "${"].includes(label);
      const afterOpen = ["(", "[", "{"].includes(previous);
      const breakHere = previous === ";" || previous === "," || afterOpen !== closing;
      if (gap.trim() !== "" || gap.includes("\n")) {
        code += gap;
      } else if (breakHere) {
        code += lineBreak(depth);
      } else if (["=", "=>", ":"].includes(previous) || ["=", "=>"].includes(label)) {
        code += " ";
      } else {
        code += gap;
      }

      code += raw;
      if (opening) {
        depth++;
      }

      beforePrevious = previous;
      previous = label;
      cursor = token.end;
    }
  } catch {
    // Acorn stops at a partial token. An open Markdown body can already be read.
    const rest = source.slice(cursor);
    if (
      previous === "`" &&
      canStartDocument(beforePrevious) &&
      isDocument(rest) &&
      !rest.includes("${")
    ) {
      flushDocument(rest.replaceAll("\\`", "`"));
      return parts;
    }
  }
  const suffix = source.slice(cursor);
  if (suffix.trim() !== "" && [",", ";", "(", "[", "{"].includes(previous)) {
    code += lineBreak(depth);
  }

  parts.push({ code: code + suffix });
  return parts;
}

function lineBreak(depth: number) {
  return `\n${"  ".repeat(Math.min(depth, 12))}`;
}

function canStartDocument(previous: string) {
  return ["", "=", "(", "[", ",", ":", "return", "=>", ";"].includes(previous);
}

function isDocument(value: string) {
  return (
    value.includes("\n") && /^ {0,3}#{1,6}[ \t]+\S/mu.test(value) && !/[^\P{Cc}\n\r\t]/u.test(value)
  );
}

// Only the last ten rows are visible while collapsed. Keep extra context
// for wrapping and syntax, without highlighting the whole history per frame.
function liveTail(parts: Part[]): Part[] {
  let remaining = 4096;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (!part) {
      continue;
    }

    const text = "code" in part ? part.code : part.markdown;
    remaining -= text.length;
    if (remaining >= 0) {
      continue;
    }

    // Never cut away the opener of a Markdown code fence.
    if ("markdown" in part && /^ {0,3}(?:`{3}|~{3})/mu.test(text)) {
      return i === 0 ? parts : parts.slice(i);
    }

    const start = -remaining;
    const line = text.lastIndexOf("\n", start - 1) + 1;
    const tail = text.slice(Math.max(line, start - 512));
    const first = "code" in part ? { code: tail } : { markdown: tail };
    return [first, ...parts.slice(i + 1)];
  }
  return parts;
}

interface Preview {
  source: string;
  parts: Part[];
  requested: boolean;
}

export function registerCodemodeRendering(pi: Pick<ExtensionAPI, "registerToolRenderer">) {
  const previews = new WeakMap<object, Preview>();
  pi.registerToolRenderer((name, next) => {
    const base = next();
    const call = base?.renderCall;
    if (name !== "codemode" || !call) {
      return base;
    }

    return {
      ...base,
      renderCall(args, theme, context) {
        const parsed = script.safeParse(args);
        const native = (raw: unknown) => call(raw, theme, { ...context, lastComponent: undefined });
        if (!parsed.success) {
          return native(args);
        }

        const source = selectorText(parsed.data.code.replaceAll("\r\n", "\n"));
        const streaming = !context.argsComplete && context.isPartial && !context.executionStarted;
        const state: unknown = context.state;
        if (typeof state !== "object" || state === null) {
          return native(args);
        }

        const cached = previews.get(state);
        const preview =
          cached?.source === source
            ? cached
            : { source, parts: streamingScript(source), requested: false };
        previews.set(state, preview);
        // Keep the live layout until a complete parse succeeds. Never blank a
        // partial call or replace its formatted prefix with the raw script.
        if (!streaming && !preview.requested && source.length <= 65536) {
          preview.requested = true;
          formatScript(source).then(
            (parts) => {
              if (previews.get(state) !== preview) {
                return;
              }

              preview.parts = parts;
              context.invalidate();
            },
            () => {
              // Keep the token view for malformed or unsupported JavaScript.
            },
          );
        }

        const parts = streaming && !context.expanded ? liveTail(preview.parts) : preview.parts;
        const clipped = parts !== preview.parts;
        const body = new Container();
        body.addChild(native({ code: "" }));
        for (const [index, part] of parts.entries()) {
          if ("markdown" in part) {
            body.addChild(new Markdown(part.markdown, 2, 0, getMarkdownTheme()));
          } else {
            body.addChild(codeBlock(part, theme, index > 0, index < parts.length - 1));
          }
        }

        if (context.expanded) {
          return body;
        }

        return {
          invalidate() {
            body.invalidate();
          },
          render(width) {
            const rows = body.render(width);
            if (!clipped && rows.length <= 11) {
              return rows;
            }

            const count = clipped ? "" : `${String(rows.length - 11)} `;
            const hint = new Text(
              theme.fg(
                "muted",
                `… ${count}${streaming ? "earlier" : "more"} lines · ${keyHint("app.tools.expand", "to expand")}`,
              ),
              0,
              0,
            );
            if (streaming) {
              return [...rows.slice(0, 1), ...hint.render(width), ...rows.slice(1).slice(-10)];
            }

            return [...rows.slice(0, 11), ...hint.render(width)];
          },
        };
      },
    };
  });
}
