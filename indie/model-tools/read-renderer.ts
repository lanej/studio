import {
  type ExtensionAPI,
  getMarkdownTheme,
  type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, getCapabilities, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { z } from "zod";
import { languageFromPath } from "../code-intelligence/languages/resolve.ts";
import { MarkdownImages } from "./markdown-images.ts";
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
    truncatedBy: z.enum(["lines", "bytes"]),
    outputLines: z.int().nonnegative(),
    totalLines: z.int().nonnegative(),
    content: z.string(),
  }),
});

// A file can contain an exact copy of Pi's notice. For a requested range the
// notice must occur beyond the requested lines. For a size cap Pi records the
// exact source it returned, including trailing blanks, in the result details.
function readContinuation(
  text: string,
  { offset, limit }: z.infer<typeof readArgs>,
  retainedSource?: string,
) {
  if (limit == null && retainedSource === undefined) {
    return undefined;
  }

  const boundary = text.lastIndexOf("\n\n[");
  if (boundary < 0) {
    return undefined;
  }

  const notice = text.slice(boundary + 2);
  const source = text.slice(0, boundary);
  if (retainedSource !== undefined) {
    if (
      retainedSource === source &&
      /^\[Showing lines \d+-\d+ of \d+(?: \(\d+(?:\.\d+)?(?:B|KB|MB) limit\))?\. Use offset=\d+ to continue\.\]$/u.test(
        notice,
      )
    ) {
      return { source, notice };
    }

    return undefined;
  }

  if (limit == null || !Number.isSafeInteger(limit) || limit < 0) {
    return undefined;
  }

  const match = /^\[\d+ more lines in file\. Use offset=(\d+) to continue\.\]$/u.exec(notice);
  if (
    match &&
    Number(match[1]) === Math.max(1, offset ?? 1) + limit &&
    (limit === 0 ? source === "" : source.split("\n").length === limit)
  ) {
    return { source, notice };
  }

  return undefined;
}

class ReadBody extends Container {
  images?: MarkdownImages;
  source?: string;
}

type ReadDirectory = (
  toolCallId: string,
  currentCwd: string,
  invalidate: () => void,
) => string | undefined;

export function readRenderers(
  base: ToolRenderers,
  markdownTheme = getMarkdownTheme,
  readDirectory?: ReadDirectory,
): ToolRenderers {
  const render = base.renderResult;
  if (!render) {
    return base;
  }

  return {
    ...base,
    renderResult(result, options, theme, context) {
      const previous =
        context.lastComponent instanceof ReadBody ? context.lastComponent : undefined;
      const nativeContext = previous ? { ...context, lastComponent: undefined } : context;
      const nativeResult = () => {
        previous?.images?.dispose();
        return render(result, options, theme, nativeContext);
      };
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
      ) {
        return nativeResult();
      }

      const ordinary = result.details === undefined || noDetails.safeParse(result.details).success;
      const retainedSource = ordinary
        ? undefined
        : truncatedRead.safeParse(result.details).data?.truncation.content;
      const continuation = readContinuation(block.text, args, retainedSource);
      if (!ordinary && (retainedSource === undefined || !continuation)) {
        return nativeResult();
      }

      const source = continuation?.source ?? block.text;
      const markdown =
        languageFromPath(path) === "markdown" &&
        source.trim() !== "" &&
        !/[^\P{Cc}\n\r\t]/u.test(source);
      if (!markdown && !continuation) {
        return nativeResult();
      }

      const body = new ReadBody();
      if (markdown) {
        const protocol =
          context.showImages && source.includes("![") ? getCapabilities().images : null;
        const widthCells = context.imageWidthCells ?? "auto";
        let gallery = previous?.images;
        const cwd =
          protocol === null
            ? undefined
            : readDirectory
              ? readDirectory(context.toolCallId, context.cwd, context.invalidate)
              : context.cwd;
        if (protocol !== null && cwd !== undefined) {
          if (
            gallery?.path !== path ||
            gallery.cwd !== cwd ||
            previous?.source !== source ||
            gallery.protocol !== protocol ||
            gallery.widthCells !== widthCells
          ) {
            gallery = new MarkdownImages(path, cwd, protocol, widthCells, context.invalidate);
          }

          body.images = gallery;
          body.source = source;
        }

        const images = body.images;
        body.addChild(
          new Markdown(
            source,
            0,
            0,
            markdownTheme(),
            undefined,
            images
              ? {
                  renderImage: (href, alt, _width, occurrence) =>
                    images.render(href, alt, occurrence),
                }
              : undefined,
          ),
        );
      }

      if (previous?.images !== body.images) {
        previous?.images?.dispose();
      }

      if (!markdown || !ordinary) {
        // Pi owns source highlighting and truncation warnings. Capped Markdown already
        // displays the retained source above, so ask Pi for just the warning.
        const content = markdown ? [] : [{ ...block, text: source }];
        const native = render({ ...result, content }, options, theme, nativeContext);
        // With no source, Pi still adds the source's top margin before the warning's own margin.
        body.addChild(
          markdown
            ? {
                invalidate() {
                  native.invalidate();
                },
                render(width) {
                  const rows = native.render(width);
                  return rows[0]?.trim() === "" && rows[1]?.trim() === "" ? rows.slice(1) : rows;
                },
              }
            : native,
        );
      }

      if (continuation) {
        body.addChild(new Spacer());
        body.addChild(new Text(theme.fg("muted", continuation.notice), 0, 0));
      }

      return body;
    },
  };
}

export function registerReadRendering(
  pi: Pick<ExtensionAPI, "registerToolRenderer">,
  readDirectory?: ReadDirectory,
): void {
  registerCodingRenderer(pi, (name, next) => {
    const base = next();
    return name === "read" && base ? readRenderers(base, getMarkdownTheme, readDirectory) : base;
  });
}
