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
  offset: z.number().nullish(),
  limit: z.number().nullish(),
});
const noDetails = z.strictObject({});
const truncatedRead = z.strictObject({
  truncation: z.object({
    truncated: z.literal(true),
    firstLineExceedsLimit: z.literal(false),
    content: z.string(),
  }),
});

// A file can contain an exact copy of Pi's notice. For a requested range the
// notice must occur beyond the requested lines. For a size cap Pi records the
// exact source it returned, including trailing blanks, in the result details.
function readContinuation(text: string, { offset, limit }: z.infer<typeof readArgs>, retainedSource?: string) {
  if (limit == null && retainedSource === undefined) return undefined;
  const boundary = text.lastIndexOf("\n\n[");
  if (boundary < 0) return undefined;
  const notice = text.slice(boundary + 2);
  const source = text.slice(0, boundary);
  if (retainedSource !== undefined) {
    if (
      retainedSource === source &&
      /^\[Showing lines \d+-\d+ of \d+(?: \(\d+(?:\.\d+)?(?:B|KB|MB) limit\))?\. Use offset=\d+ to continue\.\]$/u.test(
        notice,
      )
    )
      return { source, notice };
    return undefined;
  }
  if (limit == null || !Number.isSafeInteger(limit) || limit < 0) return undefined;
  const match = /^\[\d+ more lines in file\. Use offset=(\d+) to continue\.\]$/u.exec(notice);
  if (
    match &&
    Number(match[1]) === Math.max(1, offset ?? 1) + limit &&
    (limit === 0 ? source === "" : source.split("\n").length === limit)
  )
    return { source, notice };
  return undefined;
}

export function readRenderers(base: ToolRenderers, markdownTheme = getMarkdownTheme): ToolRenderers {
  const render = base.renderResult;
  if (!render) return base;
  const painted = new WeakSet<Component>();
  return {
    ...base,
    renderResult(result, options, theme, context) {
      const nativeContext =
        context.lastComponent && painted.has(context.lastComponent)
          ? { ...context, lastComponent: undefined }
          : context;
      const args = readArgs.safeParse(context.args).data;
      const path = args?.file_path ?? args?.path;
      const block = result.content[0];
      if (
        !options.expanded ||
        options.isPartial ||
        context.isError ||
        result.isError === true ||
        !args ||
        path == null ||
        result.content.length !== 1 ||
        block?.type !== "text"
      )
        return render(result, options, theme, nativeContext);

      const ordinary = result.details === undefined || noDetails.safeParse(result.details).success;
      const retainedSource = ordinary ? undefined : truncatedRead.safeParse(result.details).data?.truncation.content;
      if (!ordinary && retainedSource === undefined) return render(result, options, theme, nativeContext);

      const continuation = readContinuation(block.text, args, retainedSource);
      const source = continuation?.source ?? block.text;
      const markdown =
        getLanguageFromPath(extname(path)) === "markdown" &&
        ordinary &&
        source.trim() !== "" &&
        !/[^\P{Cc}\n\r\t]/u.test(source);
      if (!markdown && !continuation) return render(result, options, theme, nativeContext);

      const body = new Container();
      if (markdown) {
        body.addChild(new Markdown(source, 0, 0, markdownTheme()));
      } else {
        // Delegate source highlighting, sanitization and truncation warnings
        // to Pi. Only this presentation copy excludes the generated footer.
        body.addChild(render({ ...result, content: [{ ...block, text: source }] }, options, theme, nativeContext));
      }
      if (continuation) {
        body.addChild(new Spacer());
        body.addChild(new Text(theme.fg("muted", continuation.notice), 0, 0));
      }
      painted.add(body);
      return body;
    },
  };
}

export function registerReadRendering(pi: Pick<ExtensionAPI, "registerToolRenderer">): void {
  registerCodingRenderer(pi, (name, next) => {
    const base = next();
    return name === "read" && base ? readRenderers(base) : base;
  });
}
