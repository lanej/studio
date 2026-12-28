import { loadConfig } from "../config.ts";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getCapabilities, getCellDimensions, Image, hyperlink, Text } from "@earendil-works/pi-tui";
import { selectorText } from "@lanej/pi-components";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { stateDirectory } from "../config/state.ts";
import { alternateFlowchart, chooseDiagram, diagramBounds, type DiagramBounds } from "./mermaid-layout.ts";
import { mermaidSourceLimit, renderMermaidArtifact, type MermaidArtifact } from "./mermaid-artifact.ts";

export const mermaidTool = "render_mermaid";
export const claudeMermaidTool = "RenderMermaid";

const parameters = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 120 }),
    layout: Type.Optional(
      Type.Union([Type.Literal("auto"), Type.Literal("preserve")], {
        description:
          "Preserve the authored direction when the user explicitly requests it; otherwise adapt flowcharts to the viewport.",
      }),
    ),
    source: Type.String({
      minLength: 1,
      maxLength: mermaidSourceLimit,
      description: "Complete Mermaid source without a Markdown code fence.",
    }),
  },
  { additionalProperties: false },
);

type Preview = DiagramBounds & { artifact: Extract<MermaidArtifact, { status: "rendered" }>; data: string };
type Receipt = MermaidArtifact & { previews?: (Omit<Preview, "data"> & { data?: string })[] };
type DisplayReceipt = MermaidArtifact & { previews?: Preview[] };

function files(artifact: MermaidArtifact) {
  const source = { label: "Mermaid source", path: artifact.sourcePath };
  return artifact.status === "rendered"
    ? [source, { label: "SVG", path: artifact.svgPath }, { label: "PNG", path: artifact.pngPath }]
    : [source];
}

async function inlinePreview(artifact: MermaidArtifact): Promise<Preview | undefined> {
  if (artifact.status !== "rendered") return undefined;
  const [png, svg] = await Promise.all([readFile(artifact.pngPath), readFile(artifact.svgPath, "utf8")]);
  const bounds = diagramBounds(svg);
  if (!bounds || png.length > 3 * 1024 * 1024) return undefined;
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
  ) {}
  update(receipt: DisplayReceipt, expanded: boolean, showImages: boolean, widthCells: number | "auto") {
    this.receipt = receipt;
    this.expanded = expanded;
    this.showImages = showImages;
    this.widthCells = widthCells;
  }
  invalidate() {
    this.image?.invalidate();
  }
  render(width: number): readonly string[] {
    const cell = getCellDimensions();
    const available = Math.max(1, Math.min(width - 2, this.widthCells === "auto" ? Infinity : this.widthCells));
    const rows = Math.max(1, (process.stdout.isTTY === true ? process.stdout.rows : 32) - 6);
    const selected =
      this.showImages && getCapabilities().images !== null && this.receipt.previews
        ? chooseDiagram(this.receipt.previews, {
            widthPx: available * cell.widthPx,
            heightPx: rows * cell.heightPx,
            cellHeightPx: cell.heightPx,
          })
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
              ? "no readable inline preview fits this pane."
              : "inline images are unavailable or disabled.")
          : "";
    const lines = new Text(this.color([notice, links].filter(Boolean).join("\n")), 0, 0).render(width);
    if (!selected) return lines;
    const columns = Math.max(1, Math.min(available, Math.ceil(selected.widthPx / cell.widthPx)));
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

export function mermaidDefinition(name = mermaidTool) {
  return defineTool<typeof parameters, Receipt | undefined>({
    name,
    label: "Render Mermaid",
    description:
      "Render Mermaid source as a reusable diagram. Saves the editable .mmd, a scalable SVG and a PNG preview in Studio's artifact directory. Use when event order, acknowledgments, or failure paths would clarify a design decision, or when the user wants an artifact to edit or share. If rendering fails, returns the source file and diagnostic.",
    promptSnippet: "Render a reusable Mermaid artifact and display its image.",
    promptGuidelines: [
      "Use the interactive C4 diagram for ownership and boundaries. Render a sequence when timing matters to the decision. Keep ordinary drafting lightweight.",
      "Use self-contained Mermaid source unless the user supplies an external asset for the diagram.",
      "Prefer flowchart LR for deep decision trees in wide terminals; split complex graphs. Set layout to preserve only when direction is explicitly required.",
    ],
    exposure: "model-only",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: true,
    },
    parameters,
    async execute(_call, args, signal) {
      const { timeout_ms: timeoutMs, executable, ...appearance } = (await loadConfig()).display.mermaid;
      const root = join(stateDirectory(), "artifacts", "mermaid");
      const render = (source: string) =>
        renderMermaidArtifact(root, source, {
          ...(signal ? { signal } : {}),
          appearance,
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
      const image = primary ? { type: "image" as const, mimeType: "image/png", data: primary.data } : undefined;
      signal?.throwIfAborted();
      const message = [
        artifact.status === "rendered" ? "Rendered Mermaid diagram." : artifact.reason,
        ...(artifact.status === "rendered" && !image ? ["Open the PNG file to view this diagram."] : []),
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
        context.argsComplete || !context.isPartial ? selectorText(args.title).replace(/\s+/gu, " ").trim() : "";
      return new Text(theme.fg("toolTitle", theme.bold(title.length > 0 ? title : "Mermaid diagram")), 0, 0);
    },
    renderResult(result, options, theme, ctx) {
      const receipt = result.details;
      if (!receipt || ctx.isError) {
        const text = result.content.flatMap((part) => (part.type === "text" ? [selectorText(part.text)] : []));
        return new Text(theme.fg("error", text.join("\n")), 0, 0);
      }
      // Retained legacy results still use the host's generic image preview.
      if (receipt.previews === undefined)
        return new Text(
          theme.fg(
            "muted",
            files(receipt)
              .map(({ label, path }) => `${label}: ${selectorText(path)}`)
              .join("\n"),
          ),
          0,
          0,
        );
      const primary = result.content.find((part) => part.type === "image");
      const previews = receipt.previews.flatMap((preview) => {
        const data = preview.data ?? primary?.data;
        return data !== undefined ? [{ ...preview, data }] : [];
      });
      const display = { ...receipt, previews };
      const existing = ctx.lastComponent;
      if (existing instanceof MermaidResultView) {
        existing.update(display, options.expanded, ctx.showImages, ctx.imageWidthCells ?? "auto");
        return existing;
      }
      return new MermaidResultView(display, options.expanded, ctx.showImages, ctx.imageWidthCells ?? "auto", (text) =>
        theme.fg("muted", text),
      );
    },
  });
}

export function registerMermaidTool(pi: ExtensionAPI): void {
  pi.registerTool({
    ...mermaidDefinition(),
    modelOnlyAliases: [claudeMermaidTool],
  });
}
