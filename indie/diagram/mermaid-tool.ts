import { defaultMermaidLabelCellRatio, loadConfig } from "../config.ts";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  getCapabilities,
  getCellDimensions,
  getPngDimensions,
  Image,
  hyperlink,
  Text,
} from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { z } from "zod";
import { defaultPaneKeybindings, type PaneKeybindings } from "../components/pane-keybindings.ts";
import { isEntry, isMessageRole, PiEntryType, PiMessageRole } from "../integrations/pi-contract.ts";
import { MermaidPanView } from "./mermaid-pan.ts";
import { stateDirectory } from "../config/state.ts";
import {
  alternateFlowchart,
  chooseDiagram,
  diagramBounds,
  readablePlacement,
  type DiagramBounds,
  type DiagramRaster,
} from "./mermaid-layout.ts";
import {
  mermaidSourceLimit,
  renderMermaidArtifact,
  type MermaidArtifact,
} from "./mermaid-artifact.ts";

export const mermaidTool = "render_mermaid";
export const claudeMermaidTool = "RenderMermaid";

const parameters = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 120 }),
    layout: Type.Optional(
      Type.Union([Type.Literal("auto"), Type.Literal("preserve")], {
        description: "Preserve direction only on explicit request.",
      }),
    ),
    source: Type.String({
      minLength: 1,
      maxLength: mermaidSourceLimit,
      description: "Unfenced Mermaid source.",
    }),
  },
  { additionalProperties: false },
);

export type Preview = DiagramBounds & {
  artifact: Extract<MermaidArtifact, { status: "rendered" }>;
  data: string;
};

type Receipt = MermaidArtifact & { previews?: (Omit<Preview, "data"> & { data?: string })[] };

type DisplayReceipt = MermaidArtifact & { previews?: Preview[] };

export type RasterPreview = Preview & DiagramRaster;

export function rasterPreviews(previews: readonly Preview[]): RasterPreview[] {
  return previews.flatMap((preview) => {
    const dimensions = getPngDimensions(preview.data.slice(0, 32));
    if (!dimensions || dimensions.widthPx * dimensions.heightPx > 16_000_000) {
      return [];
    }

    return [{ ...preview, pixelWidth: dimensions.widthPx, pixelHeight: dimensions.heightPx }];
  });
}

function files(artifact: MermaidArtifact) {
  const source = { label: "Mermaid source", path: artifact.sourcePath };

  return artifact.status === "rendered"
    ? [source, { label: "SVG", path: artifact.svgPath }, { label: "PNG", path: artifact.pngPath }]
    : [source];
}

async function inlinePreview(artifact: MermaidArtifact): Promise<Preview | undefined> {
  if (artifact.status !== "rendered") {
    return undefined;
  }

  const [png, svg] = await Promise.all([
    readFile(artifact.pngPath),
    readFile(artifact.svgPath, "utf8"),
  ]);
  const bounds = diagramBounds(svg);
  if (!bounds || png.length > 3 * 1024 * 1024) {
    return undefined;
  }

  return { ...bounds, artifact, data: png.toString("base64") };
}

export class MermaidResultView {
  // The host must not append its generic, height-capped image after this renderer.
  readonly handlesImages = true;
  private image: Image | undefined;
  private imageKey = "";
  constructor(
    private receipt: DisplayReceipt,
    private expanded: boolean,
    private showImages: boolean,
    private widthCells: number | "auto",
    private color: (text: string) => string,
    private minLabelCellRatio = defaultMermaidLabelCellRatio,
  ) {}
  update(
    receipt: DisplayReceipt,
    expanded: boolean,
    showImages: boolean,
    widthCells: number | "auto",
    minLabelCellRatio: number,
  ) {
    this.receipt = receipt;
    this.expanded = expanded;
    this.showImages = showImages;
    this.widthCells = widthCells;
    this.minLabelCellRatio = minLabelCellRatio;
  }
  invalidate() {
    this.image?.invalidate();
  }
  render(width: number): readonly string[] {
    const cell = getCellDimensions();
    const available = Math.max(
      1,
      Math.min(width - 2, this.widthCells === "auto" ? Infinity : this.widthCells),
    );
    const rows = Math.max(1, (process.stdout.isTTY ? process.stdout.rows : 32) - 6);
    const previews = rasterPreviews(this.receipt.previews ?? []);
    const viewport = {
      widthPx: available * cell.widthPx,
      heightPx: rows * cell.heightPx,
      cellWidthPx: cell.widthPx,
      cellHeightPx: cell.heightPx,
      minLabelCellRatio: this.minLabelCellRatio,
    };
    const selected =
      this.showImages && getCapabilities().images !== null
        ? chooseDiagram(previews, viewport)
        : undefined;
    const artifact = selected?.variant.artifact ?? this.receipt;
    const links = [
      ...files(artifact),
      ...(artifact.sourcePath !== this.receipt.sourcePath
        ? [{ label: "Original source", path: this.receipt.sourcePath }]
        : []),
    ]
      .map(({ label, path }) =>
        getCapabilities().hyperlinks && !this.expanded
          ? hyperlink(label, pathToFileURL(path).href)
          : `${label}: ${selectorText(path)}`,
      )
      .join(getCapabilities().hyperlinks && !this.expanded ? "  ·  " : "\n");
    const notice =
      this.receipt.status === "source-only"
        ? selectorText(this.receipt.reason)
        : !selected
          ? "Open the SVG at full size; " +
            (this.showImages && getCapabilities().images !== null
              ? "no readable inline preview fits this pane. Use /mermaid to inspect at readable scale."
              : "inline images are unavailable or disabled.")
          : "";
    const lines = new Text(this.color([notice, links].filter(Boolean).join("\n")), 0, 0).render(
      width,
    );
    if (!selected) {
      return lines;
    }

    const columns = selected.columns;
    const key = `${selected.variant.artifact.pngPath}:${String(columns)}:${String(cell.widthPx)}:${String(cell.heightPx)}`;
    if (this.imageKey !== key || this.image === undefined) {
      this.image = new Image(
        selected.variant.data,
        "image/png",
        { fallbackColor: this.color },
        {
          maxWidthCells: columns,
          maxHeightCells: Number.MAX_SAFE_INTEGER,
        },
      );
      this.imageKey = key;
    }

    return [...lines, "", ...this.image.render(width)];
  }
}

export function mermaidDefinition(
  name = mermaidTool,
  labelCellRatio = () => defaultMermaidLabelCellRatio,
) {
  return defineTool<typeof parameters, Receipt | undefined>({
    name,
    label: "Render Mermaid",
    description:
      "Save Mermaid as .mmd, SVG and PNG. On failure return source and diagnostic. Use sequences for timing, acknowledgments and failures.",
    promptSnippet: "Preview and save Mermaid.",
    promptGuidelines: [
      "Prefer C4 for boundaries. Keep drafts light. Use self-contained Mermaid unless given assets. Split complex graphs. Prefer LR for deep trees on wide screens.",
    ],
    exposure: "model-only",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    parameters,
    async execute(_call, args, signal) {
      const {
        timeout_ms: timeoutMs,
        executable,
        theme,
        background,
      } = (await loadConfig()).display.mermaid;
      const root = join(stateDirectory(), "artifacts", "mermaid");
      const render = (source: string) =>
        renderMermaidArtifact(root, source, {
          ...(signal ? { signal } : {}),
          appearance: { theme, background },
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          ...(executable === undefined ? {} : { executable }),
        });
      const alternate = args.layout === "preserve" ? undefined : alternateFlowchart(args.source);
      const [artifact, other] = await Promise.all([
        render(args.source),
        alternate !== undefined ? render(alternate) : undefined,
      ]);
      const previews = (
        await Promise.all(
          [artifact, artifact.status === "rendered" ? other : undefined].flatMap((item) =>
            item ? [inlinePreview(item).catch(() => undefined)] : [],
          ),
        )
      ).filter((item): item is Preview => item !== undefined);
      const primary = previews.find((item) => item.artifact.sourcePath === artifact.sourcePath);
      const image = primary
        ? { type: "image" as const, mimeType: "image/png", data: primary.data }
        : undefined;
      signal?.throwIfAborted();
      const message = [
        artifact.status === "rendered" ? "Rendered Mermaid diagram." : artifact.reason,
        ...(artifact.status === "rendered" && !image
          ? ["Open the PNG file to view this diagram."]
          : []),
        ...files(artifact).map((file) => `${file.label}: ${file.path}`),
      ].join("\n");

      return {
        content: [{ type: "text", text: message }, ...(!image ? [] : [image])],
        details: {
          ...artifact,
          previews: previews.map(({ data, ...metadata }) =>
            metadata.artifact.sourcePath === artifact.sourcePath ? metadata : { ...metadata, data },
          ),
        },
      };
    },
    renderCall(args, theme, context) {
      const title =
        context.argsComplete || !context.isPartial
          ? selectorText(args.title).replace(/\s+/gu, " ").trim()
          : "";

      return new Text(
        theme.fg("toolTitle", theme.bold(title.length > 0 ? title : "Mermaid diagram")),
        0,
        0,
      );
    },
    renderResult(result, options, theme, ctx) {
      const receipt = result.details;
      if (!receipt || ctx.isError) {
        const text = result.content.flatMap((part) =>
          part.type === "text" ? [selectorText(part.text)] : [],
        );
        return new Text(theme.fg("error", text.join("\n")), 0, 0);
      }

      // Older receipts without measured bounds must not fall back to a shrinking generic image.
      const primary = result.content.find((part) => part.type === "image");
      const previews = (receipt.previews ?? []).flatMap((preview) => {
        const data =
          preview.data ??
          (preview.artifact.sourcePath === receipt.sourcePath ? primary?.data : undefined);
        return data !== undefined ? [{ ...preview, data }] : [];
      });
      const display = { ...receipt, previews };
      const existing = ctx.lastComponent;
      if (existing instanceof MermaidResultView) {
        existing.update(
          display,
          options.expanded,
          ctx.showImages,
          ctx.imageWidthCells ?? "auto",
          labelCellRatio(),
        );
        return existing;
      }

      return new MermaidResultView(
        display,
        options.expanded,
        ctx.showImages,
        ctx.imageWidthCells ?? "auto",
        (text) => theme.fg("muted", text),
        labelCellRatio(),
      );
    },
  });
}

const retainedArtifact = z.object({
  status: z.literal("rendered"),
  sourcePath: z.string(),
  svgPath: z.string(),
  pngPath: z.string(),
});
const retainedReceipt = retainedArtifact.extend({
  previews: z
    .array(
      z.object({
        width: z.number().positive(),
        height: z.number().positive(),
        fontSize: z.number().positive(),
        artifact: retainedArtifact,
        data: z.string().optional(),
      }),
    )
    .optional(),
});

export function registerMermaidTool(
  pi: ExtensionAPI,
  keys: PaneKeybindings["diagram"] = defaultPaneKeybindings.diagram,
  initialRatio = defaultMermaidLabelCellRatio,
): void {
  let ratio = initialRatio;
  pi.on("session_start", async () => {
    ratio =
      (await loadConfig().catch(() => undefined))?.display.mermaid.min_label_cell_ratio ??
      initialRatio;
  });
  pi.registerTool({
    ...mermaidDefinition(mermaidTool, () => ratio),
    modelOnlyAliases: [claudeMermaidTool],
  });
  pi.registerCommand("mermaid", {
    description: "Pan a rendered Mermaid diagram from this conversation at readable scale",
    async handler(_args, ctx) {
      if (!ctx.hasUI || ctx.mode !== "tui") {
        return;
      }

      if (getCapabilities().images === null) {
        ctx.ui.notify("Inline graphics are unavailable; open the linked SVG instead.", "info");
        return;
      }

      const diagrams = ctx.sessionManager
        .getBranch()
        .flatMap((entry) => {
          if (
            !isEntry(entry, PiEntryType.Message) ||
            !isMessageRole(entry.message, PiMessageRole.ToolResult)
          ) {
            return [];
          }

          const message = entry.message;
          if (message.isError || ![mermaidTool, claudeMermaidTool].includes(message.toolName)) {
            return [];
          }

          const parsed = retainedReceipt.safeParse(message.details);
          if (!parsed.success) {
            return [];
          }

          const primary = message.content.find((part) => part.type === "image");
          const previews = (parsed.data.previews ?? []).flatMap((preview) => {
            const data =
              preview.data ??
              (preview.artifact.sourcePath === parsed.data.sourcePath ? primary?.data : undefined);
            return data === undefined ? [] : [{ ...preview, data }];
          });
          return [{ artifact: parsed.data, previews, id: message.toolCallId }];
        })
        .reverse();
      if (diagrams.length === 0) {
        ctx.ui.notify("No rendered Mermaid diagram on this conversation branch.", "info");
        return;
      }

      // Recover the title from the corresponding tool call, including retained sessions.
      const titles = new Map<string, string>();
      for (const entry of ctx.sessionManager.getBranch()) {
        if (
          !isEntry(entry, PiEntryType.Message) ||
          !isMessageRole(entry.message, PiMessageRole.Assistant)
        ) {
          continue;
        }

        for (const part of entry.message.content) {
          if (part.type !== "toolCall") {
            continue;
          }

          const parsed = z.object({ title: z.string() }).safeParse(part.arguments);
          if (parsed.success) {
            titles.set(part.id, selectorText(parsed.data.title));
          }
        }
      }
      const choices = diagrams.map(
        (diagram, index) => `${String(index + 1)}. ${titles.get(diagram.id) ?? "Mermaid diagram"}`,
      );
      const choice =
        diagrams.length === 1
          ? choices[0]
          : await ctx.ui.select("Inspect Mermaid diagram", choices);
      if (choice === undefined) {
        return;
      }

      const diagram = diagrams[choices.indexOf(choice)];
      if (!diagram) {
        return;
      }

      // Older receipts can be inspected from their saved artifact without altering it.
      const previews =
        diagram.previews.length > 0
          ? diagram.previews
          : [await inlinePreview(diagram.artifact).catch(() => undefined)].filter(
              (item): item is Preview => item !== undefined,
            );
      const candidates = rasterPreviews(previews);
      await ctx.ui.custom<undefined>((tui, theme, _bindings, done) => {
        const cell = getCellDimensions();
        const viewport = {
          widthPx: Math.max(1, tui.terminal.columns - 2) * cell.widthPx,
          heightPx: Math.max(1, tui.terminal.rows - 6) * cell.heightPx,
          cellWidthPx: cell.widthPx,
          cellHeightPx: cell.heightPx,
          minLabelCellRatio: ratio,
        };
        const selected =
          chooseDiagram(candidates, viewport)?.variant ??
          candidates
            .flatMap((variant) => {
              const placement = readablePlacement(variant, viewport);
              return placement ? [{ variant, placement }] : [];
            })
            .sort((a, b) => a.placement.columns - b.placement.columns)[0]?.variant;

        return new MermaidPanView(
          selected,
          titles.get(diagram.id) ?? "Mermaid diagram",
          diagram.artifact.svgPath,
          ratio,
          keys,
          theme,
          () => tui.terminal.rows,
          () => {
            tui.requestRender();
          },
          () => {
            done(undefined);
          },
        );
      });
    },
  });
}
