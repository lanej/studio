import { extname } from "node:path";
import {
  type ExtensionAPI,
  getLanguageFromPath,
  getMarkdownTheme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { z } from "zod";
import { registerCodingRenderer } from "./rendering.ts";

const readArgs = z.object({
  path: z.string().nullish(),
  file_path: z.string().nullish(),
  limit: z.number().nullish(),
});
const noDetails = z.strictObject({});

// Pi appends a plain-text continuation after the requested source lines. Keep
// it outside the document even when the excerpt ends inside a Markdown fence.
function splitRangeNotice(text: string, limit: number | null | undefined) {
  if (limit != null) {
    const lines = text.split("\n");
    const notice = lines[limit + 1];
    if (
      lines.length === limit + 2 &&
      lines[limit] === "" &&
      notice !== undefined &&
      /^\[\d+ more lines in file\. Use offset=\d+ to continue\.\]$/u.test(notice)
    )
      return { source: lines.slice(0, limit).join("\n"), notice };
  }
  return { source: text };
}

export function markdownReadRenderers(base: ToolRenderers, markdownTheme = getMarkdownTheme): ToolRenderers {
  const render = base.renderResult;
  if (!render) return base;
  const painted = new WeakSet<Component>();
  return {
    ...base,
    renderResult(result, options, theme, context) {
      const args = readArgs.safeParse(context.args);
      const path = args.data?.file_path ?? args.data?.path;
      const block = result.content[0];
      if (
        !options.expanded ||
        options.isPartial ||
        context.isError ||
        result.isError === true ||
        path == null ||
        getLanguageFromPath(extname(path)) !== "markdown" ||
        (result.details !== undefined && !noDetails.safeParse(result.details).success) ||
        result.content.length !== 1 ||
        block?.type !== "text" ||
        block.text.trim() === "" ||
        /[^\P{Cc}\n\r\t]/u.test(block.text)
      )
        return render(
          result,
          options,
          theme,
          context.lastComponent && painted.has(context.lastComponent)
            ? { ...context, lastComponent: undefined }
            : context,
        );

      const { source, notice } = splitRangeNotice(block.text, args.data?.limit);
      const markdown = new Markdown(source, 0, 0, markdownTheme());
      const body = new Container();
      body.addChild(markdown);
      if (notice !== undefined) {
        body.addChild(new Spacer());
        body.addChild(new Text(theme.fg("muted", notice), 0, 0));
      }
      painted.add(body);
      return body;
    },
  };
}

export function registerMarkdownReadRendering(pi: Pick<ExtensionAPI, "registerToolRenderer">): void {
  registerCodingRenderer(pi, (name, next) => {
    const base = next();
    return name === "read" && base ? markdownReadRenderers(base) : base;
  });
}
