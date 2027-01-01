import { getMarkdownTheme, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { z } from "zod";
import { highlightLanguage, isJsonDocument } from "../code-intelligence/languages/highlight.ts";
import { languageFromPath } from "../code-intelligence/languages/resolve.ts";

const maxHighlightBytes = 50_000;
const previewRows = 6;
const singleUrl = z.strictObject({
  url: z.string().min(1),
  mode: z.enum(["raw", "readable"]).optional(),
});
const fetchDetails = z.object({
  urlCount: z.literal(1),
  successful: z.literal(1),
  urls: z.array(z.string()),
  title: z.string().optional(),
  totalChars: z.number(),
  mode: z.enum(["raw", "readable"]).optional(),
  mimeType: z.string().optional(),
  truncated: z.boolean().optional(),
  error: z.undefined().optional(),
});
const scriptDetails = z.object({
  calls: z.array(z.object({ name: z.string() })).optional(),
  fullOutputPath: z.string().optional(),
  truncated: z.boolean().optional(),
});

function fetchArgs(args: unknown, theme: Theme): string | undefined {
  const input = singleUrl.safeParse(args).data;
  if (!input) {
    return undefined;
  }

  const mode = input.mode !== undefined ? theme.fg("muted", ` · ${input.mode}`) : "";
  return theme.fg("accent", selectorText(input.url).replaceAll(/\s/gu, " ")) + mode;
}

// Validate the whole value, then change only whitespace. Re-serializing the parsed
// object could round large IDs, reorder numeric keys or discard repeated members.
function jsonPreview(text: string): string | undefined {
  const source = text.trim();
  if (!isJsonDocument(source)) {
    return undefined;
  }

  const tokens = source.matchAll(/"(?:[^"\\]|\\.)*"|[^\s]/gu);

  function group(depth: number): string | undefined {
    if (depth > 24) {
      return undefined;
    }

    const items: string[] = [];
    let item = "";
    for (const match of tokens) {
      const token = match[0];
      if (token === "[" || token === "{") {
        const inner = group(depth + 1);
        if (inner === undefined) {
          return undefined;
        }

        item += token + inner;
      } else if (token === "]" || token === "}") {
        if (item === "") {
          return token;
        }

        items.push(item);
        const flat = items.join(", ");
        if (depth > 1 && flat.length <= 64 && !flat.includes("\n")) {
          return flat + token;
        }

        const indent = `\n${"  ".repeat(depth)}`;
        return indent + items.join(`,${indent}`) + indent.slice(0, -2) + token;
      } else if (token === ",") {
        items.push(item);
        item = "";
      } else {
        item += token === ":" ? ": " : token;
      }
    }
    return item;
  }

  const formatted = group(0);
  if (formatted === undefined || formatted.length > 4 * maxHighlightBytes) {
    return undefined;
  }

  return highlightLanguage(formatted, "json").join("\n");
}

// Code Mode joins adjacent text() calls. These are script values, not necessarily
// the fetched document, so never infer their language from the nested URL.
function scriptOutput(output: string, theme: Theme): string | undefined {
  if (Buffer.byteLength(output) > maxHighlightBytes) {
    return undefined;
  }

  const text = selectorText(output);
  const consoleStart = text.endsWith("\n</console_output>")
    ? text.indexOf("\n<console_output>\n")
    : -1;
  const values = consoleStart < 0 ? text : text.slice(0, consoleStart);
  const items = values.split(/\n(?===> text \d+\/\d+ <==\n)/u);
  const rows: string[] = [];
  let styled = false;
  for (const [index, item] of items.entries()) {
    const label = `${String(index + 1)}/${String(items.length)}`;
    const marker = items.length === 1 ? "" : `==> text ${label} <==\n`;
    if (!item.startsWith(marker)) {
      return undefined;
    }

    const json = jsonPreview(item.slice(marker.length));
    if (json === undefined) {
      rows.push(theme.fg("toolOutput", item));
      continue;
    }

    styled = true;
    const heading = marker === "" ? "" : `${theme.fg("muted", `${label}  JSON`)}\n`;
    rows.push(heading + json);
  }
  if (!styled) {
    return undefined;
  }

  if (consoleStart >= 0) {
    rows.push(theme.fg("toolOutput", text.slice(consoleStart + 1)));
  }

  return rows.join("\n\n");
}

function fetchBody(source: string, data: z.infer<typeof fetchDetails>, theme: Theme): Component {
  if (Buffer.byteLength(source) <= maxHighlightBytes && data.truncated !== true) {
    const json = jsonPreview(source);
    if (json !== undefined) {
      return new Text(json, 0, 0);
    }

    const path = URL.parse(data.urls[0] ?? "")?.pathname ?? "";
    const language = languageFromPath(path);
    if (
      language === "markdown" ||
      data.mimeType?.startsWith("text/markdown") === true ||
      (data.mode === "readable" && /^ {0,3}(?:#{1,6} |\x60{3}|~{3})/mu.test(source))
    ) {
      return new Markdown(source, 0, 0, getMarkdownTheme());
    }

    if (language !== undefined && language !== "json" && data.mode === "raw") {
      return new Text(highlightLanguage(source, language).join("\n"), 0, 0);
    }
  }

  return new Text(theme.fg("toolOutput", source), 0, 0);
}

export function registerFetchRendering(pi: Pick<ExtensionAPI, "registerToolRenderer">) {
  pi.registerToolRenderer((name, next) => {
    const base = next();
    const render = base?.renderResult;
    if (!render) {
      return base;
    }

    if (name === "codemode") {
      return {
        ...base,
        renderResult(result, options, theme, context) {
          const details = scriptDetails.safeParse(result.details).data;
          const fetched = details?.calls?.some((call) => call.name === "fetch_content") === true;

          return render(result, options, theme, {
            ...context,
            formatCodemodeArgs(tool, args) {
              if (tool !== "fetch_content") {
                return context.formatCodemodeArgs?.(tool, args);
              }

              try {
                return fetchArgs(JSON.parse(args), theme);
              } catch {
                // Pi caps the retained argument preview, sometimes mid-string.
                return undefined;
              }
            },
            formatCodemodeOutput(output) {
              if (
                options.isPartial ||
                context.isError ||
                result.isError === true ||
                details?.fullOutputPath !== undefined ||
                details?.truncated === true ||
                result.content.some((block) => block.type !== "text")
              ) {
                return undefined;
              }

              if (fetched) {
                return scriptOutput(output, theme);
              }

              if (isJsonDocument(output)) {
                return highlightLanguage(output, "json").join("\n");
              }

              return context.formatCodemodeOutput?.(output);
            },
          });
        },
      };
    }

    const call = base.renderCall;
    if (name !== "fetch_content" || !call) {
      return base;
    }

    return {
      ...base,
      renderCall(args, theme, context) {
        const target = fetchArgs(args, theme);
        if (target === undefined) {
          return call(args, theme, context);
        }

        return new Text(theme.fg("toolTitle", theme.bold("fetch ")) + target, 0, 0);
      },
      renderResult(result, options, theme, context) {
        const data = fetchDetails.safeParse(result.details).data;
        const [first, ...notes] = result.content;
        if (
          !data ||
          context.isError ||
          result.isError === true ||
          options.isPartial ||
          first?.type !== "text" ||
          notes.some((item) => item.type !== "text")
        ) {
          return render(result, options, theme, context);
        }

        const body = new Container();
        const title =
          data.title !== undefined && data.title !== ""
            ? `${theme.fg("toolTitle", selectorText(data.title))}  `
            : "";
        const count = theme.fg("muted", `${String(data.totalChars)} chars`);
        body.addChild(
          new Text(
            title + count + (data.truncated === true ? theme.fg("warning", "  [truncated]") : ""),
            0,
            0,
          ),
        );
        body.addChild(fetchBody(selectorText(first.text.replaceAll("\r\n", "\n")), data, theme));
        for (const note of notes) {
          if (note.type === "text") {
            body.addChild(new Text(theme.fg("muted", selectorText(note.text)), 0, 0));
          }
        }
        if (options.expanded) {
          return body;
        }

        return {
          invalidate() {
            body.invalidate();
          },
          render(width) {
            const lines = body.render(width);
            if (lines.length <= previewRows) {
              return lines;
            }

            const hint =
              theme.fg("muted", `… ${String(lines.length - previewRows)} more lines · `) +
              context.keyHint("app.tools.expand", "to expand");
            return [...lines.slice(0, previewRows), truncateToWidth(hint, width)];
          },
        };
      },
    };
  });
}
