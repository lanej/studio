import { defineTool, type ExtensionAPI, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Container, Image, getCapabilities, hyperlink, Text } from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { z } from "zod";
import { stateDirectory } from "../config/state.ts";
import { isEntry, isMessageRole, PiEntryType, PiMessageRole } from "../integrations/pi-contract.ts";
import { htmlLimit, saveVisualization, verifyVisualization, visualizationPath } from "./html-artifact.ts";

export const htmlTool = "render_html";
export const claudeHtmlTool = "RenderHTML";
const root = () => join(stateDirectory(), "artifacts", "visualizations");
const receipt = z.object({ revision: z.string().regex(/^[a-f0-9]{64}$/u), summary: z.string().max(500) });
const parameters = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 120 }),
    summary: Type.String({
      minLength: 1,
      maxLength: 500,
      description: "Key finding, units and source or sample status for text-only readers.",
    }),
    html: Type.String({
      minLength: 1,
      maxLength: htmlLimit,
      description:
        "Complete self-contained HTML. The first inline SVG is the terminal image. Use valid XML, explicit dimensions, a background, readable labels and inline styling. Put optional scripts outside SVG.",
    }),
  },
  { additionalProperties: false },
);

function label(value: string) {
  return selectorText(value).replace(/\s+/gu, " ").trim();
}

export function htmlDefinition(name = htmlTool) {
  return defineTool<typeof parameters, z.infer<typeof receipt> | undefined>({
    name,
    label: "Render visualization",
    exposure: "model-only",
    description:
      "Save a self-contained HTML visualization and show its first static SVG inline. Use simple shapes, paths and text, up to 2048 × 1600 and 2 million pixels. No external assets, image, use, filter, pattern, foreignObject or script elements inside SVG. Browser-only controls may enhance the initial graphic. Send complete replacements for revisions.",
    promptSnippet: "Display data, trends, distributions and diagrams inline from self-contained HTML with SVG.",
    promptGuidelines: [
      "Use observed or supplied data and identify illustrative values. Keep the graphic meaningful without JavaScript. Refer to the rendered result without repeating the markup.",
    ],
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    parameters,
    async execute(_id, args, signal) {
      const summary = label(args.summary);
      if (summary.length === 0 || label(args.title).length === 0)
        throw new Error("Supply a visible title and summary.");
      const { revision, png } = await saveVisualization(root(), args.html, signal);
      return {
        content: [
          { type: "text", text: `${summary}\nVisualization: ${visualizationPath(root(), revision)}` },
          { type: "image", mimeType: "image/png", data: png },
        ],
        details: { revision, summary },
      };
    },
    renderCall(args, theme, ctx) {
      const title = ctx.argsComplete || !ctx.isPartial ? label(args.title) : "Visualization";
      return new Text(theme.fg("toolTitle", theme.bold(title)), 0, 0);
    },
    renderResult(result, options, theme, ctx) {
      const saved = receipt.safeParse(result.details);
      if (!saved.success || ctx.isError) {
        const message = result.content
          .flatMap((part) => (part.type === "text" ? [selectorText(part.text)] : []))
          .join("\n");
        return new Text(theme.fg("error", message), 0, 0);
      }
      const { revision, summary } = saved.data;
      const path = visualizationPath(root(), revision);
      const link =
        getCapabilities().hyperlinks && !options.expanded
          ? hyperlink("Open visualization", pathToFileURL(path).href)
          : selectorText(path);
      return new Text(`${label(summary)}\n${theme.fg("muted", link)}`, 0, 0);
    },
  });
}

function latest(entries: SessionEntry[], requested: string) {
  for (const entry of entries.toReversed()) {
    if (!isEntry(entry, PiEntryType.Message)) continue;
    const message = entry.message;
    if (
      !isMessageRole(message, PiMessageRole.ToolResult) ||
      message.isError ||
      ![htmlTool, claudeHtmlTool].includes(message.toolName)
    )
      continue;
    const saved = receipt.safeParse(message.details);
    if (!saved.success || (requested !== "" && saved.data.revision !== requested)) continue;
    const image = message.content.find((part) => part.type === "image" && part.mimeType === "image/png");
    if (image?.type === "image") return { ...saved.data, image };
  }
  return undefined;
}

export function registerHtmlTool(pi: ExtensionAPI) {
  pi.registerTool({ ...htmlDefinition(), modelOnlyAliases: [claudeHtmlTool] });
  pi.registerMessageRenderer("indie-visualization", (message, options, theme) => {
    const view = new Container();
    if (typeof message.content === "string") return new Text(selectorText(message.content), 0, 0);
    for (const part of message.content) {
      if (part.type === "text") view.addChild(new Text(selectorText(part.text), 0, 0));
      else if (getCapabilities().images !== null && pi.getSettings().terminal?.showImages !== false) {
        view.addChild(
          new Image(
            part.data,
            part.mimeType,
            { fallbackColor: (text) => theme.fg("muted", text) },
            { maxWidthCells: options.expanded ? Number.MAX_SAFE_INTEGER : "auto" },
          ),
        );
      }
    }
    return view;
  });
  pi.registerCommand("visualization", {
    description: "Show the latest saved visualization or a revision from this conversation",
    async handler(args, ctx) {
      const saved = latest(ctx.sessionManager.getBranch(), args.trim());
      if (!saved) {
        ctx.ui.notify("No matching visualization on this conversation branch.", "info");
        return;
      }
      try {
        const path = await verifyVisualization(root(), saved.revision);
        pi.sendMessage({
          customType: "indie-visualization",
          display: true,
          content: [{ type: "text", text: `${label(saved.summary)}\n${selectorText(path)}` }, saved.image],
        });
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : "Could not reopen the visualization.", "error");
      }
    },
  });
}
