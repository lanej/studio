import { createHash } from "node:crypto";
import { defineTool, type ExtensionAPI, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { Container, Image, getCapabilities, hyperlink, Text } from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { z } from "zod";
import { stateDirectory } from "../config/state.ts";
import { isEntry, isMessageRole, PiEntryType, PiMessageRole } from "../integrations/pi-contract.ts";
import {
  svgLimit,
  saveVisualization,
  verifyVisualization,
  visualizationPath,
} from "./svg-artifact.ts";

export const svgTool = "render_svg";
export const claudeSvgTool = "RenderSVG";
export const insightTool = "show_insight";
export const claudeInsightTool = "ShowInsight";
const root = () => join(stateDirectory(), "artifacts", "visualizations");
const receipt = z.object({
  revision: z.string().regex(/^[a-f0-9]{64}$/u),
  summary: z.string().max(500),
});
const parameters = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 120 }),
    summary: Type.String({ minLength: 1, maxLength: 500 }),
    svg: Type.String({ minLength: 1, maxLength: svgLimit }),
  },
  { additionalProperties: false },
);

function label(value: string) {
  return selectorText(value).replace(/\s+/gu, " ").trim();
}

export function svgDefinition(
  name:
    | typeof svgTool
    | typeof claudeSvgTool
    | typeof insightTool
    | typeof claudeInsightTool = svgTool,
) {
  const insight = name === insightTool || name === claudeInsightTool;

  return defineTool<typeof parameters, z.infer<typeof receipt> | undefined>({
    name,
    label: insight ? "Show insight" : "Render SVG",
    exposure: "model-only",
    description: insight
      ? "Show a finding inline. Label units, source and sample data. Static SVG with themed classes fill1–6, line1–6, grid. Omit colors and background."
      : "Render a supplied or requested static SVG inline (2048×1600, 2 MP max).",
    promptGuidelines: insight
      ? [
          `Use ${name} proactively for numeric comparisons, populations, distributions and trends. Prefer tables for exact lookups. Respect text-only requests.`,
        ]
      : [],
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    parameters,
    async execute(_id, args, signal) {
      const summary = label(args.summary);
      if (summary.length === 0 || label(args.title).length === 0) {
        throw new Error("Supply a visible title and summary.");
      }

      const { revision, png } = await saveVisualization(root(), args.svg, signal);

      return {
        content: [
          {
            type: "text",
            text: `${summary}\nVisualization: ${visualizationPath(root(), revision)}`,
          },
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
    if (!isEntry(entry, PiEntryType.Message)) {
      continue;
    }

    const message = entry.message;
    if (
      !isMessageRole(message, PiMessageRole.ToolResult) ||
      message.isError ||
      ![svgTool, claudeSvgTool, insightTool, claudeInsightTool].includes(message.toolName)
    ) {
      continue;
    }

    const saved = receipt.safeParse(message.details);
    if (!saved.success || (requested !== "" && saved.data.revision !== requested)) {
      continue;
    }

    const image = message.content.find(
      (part) => part.type === "image" && part.mimeType === "image/png",
    );
    if (image?.type === "image") {
      return { ...saved.data, image };
    }
  }
  return undefined;
}

export function registerSvgTool(pi: ExtensionAPI) {
  pi.registerTool({ ...svgDefinition(), modelOnlyAliases: [claudeSvgTool] });
  pi.registerTool({ ...svgDefinition(insightTool), modelOnlyAliases: [claudeInsightTool] });
  const replayType = "indie-visualization";
  pi.on("context", (event) => {
    const messages = event.messages.filter(
      (message) => message.role !== "custom" || message.customType !== replayType,
    );
    if (messages.length !== event.messages.length) {
      return { messages };
    }

    return;
  });
  pi.registerMessageRenderer(replayType, (message, options, theme) => {
    const view = new Container();
    const replay = receipt.extend({ png: z.string() }).safeParse(message.details);
    if (!replay.success) {
      return new Text(theme.fg("error", "Invalid saved visualization."), 0, 0);
    }

    const { summary, revision, png } = replay.data;
    view.addChild(
      new Text(`${label(summary)}\n${selectorText(visualizationPath(root(), revision))}`, 0, 0),
    );
    if (getCapabilities().images !== null && pi.getSettings().terminal?.showImages !== false) {
      view.addChild(
        new Image(
          png,
          "image/png",
          { fallbackColor: (text) => theme.fg("muted", text) },
          { maxWidthCells: options.expanded ? Number.MAX_SAFE_INTEGER : "auto" },
        ),
      );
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
        await verifyVisualization(root(), saved.revision);
        pi.sendMessage(
          {
            customType: replayType,
            display: true,
            content: [],
            details: { revision: saved.revision, summary: saved.summary, png: saved.image.data },
          },
          { triggerTurn: false },
        );
      } catch (error) {
        ctx.ui.notify(
          error instanceof Error ? error.message : "Could not reopen the visualization.",
          "error",
        );
      }
    },
  });
}

export async function latestVisualization(entries: SessionEntry[]) {
  const saved = latest(entries, "");
  if (!saved) {
    return;
  }

  await verifyVisualization(root(), saved.revision);
  if (
    createHash("sha256").update(Buffer.from(saved.image.data, "base64")).digest("hex") !==
    saved.revision
  ) {
    throw new Error("Visualization content changed.");
  }

  return { summary: saved.summary, png: saved.image.data };
}
