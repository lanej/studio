import { defaultMermaidLabelCellRatio } from "../config.ts";

/** Only rewrite the top-level flowchart declaration, never labels or subgraphs. */
export function alternateFlowchart(source: string): string | undefined {
  const header =
    /^(?:\uFEFF)?(?:---\r?\n[\s\S]*?\r?\n---\r?\n)?(?:[ \t]*(?:%%[^\r\n]*)?\r?\n)*[ \t]*(?:flowchart|graph)[ \t]+(TD|TB|LR)(?=[ \t;\r\n]|$)/u.exec(
      source,
    );
  if (header === null) {
    return undefined;
  }

  const direction = header[1];

  return (
    source.slice(0, header[0].length - 2) +
    (direction === "LR" ? "TD" : "LR") +
    source.slice(header[0].length)
  );
}

export interface DiagramBounds {
  width: number;
  height: number;
  fontSize: number;
}

/** Mermaid CLI's SVG viewBox is in layout units, unlike the exported PNG pixels. */
export function diagramBounds(svg: string): DiagramBounds | undefined {
  const root = /<svg\b[^>]*>/u.exec(svg)?.[0];
  const viewBox = root === undefined ? undefined : /\bviewBox=["']([^"']+)["']/u.exec(root)?.[1];
  if (viewBox === undefined) {
    return undefined;
  }

  const [, , width, height] = viewBox
    .trim()
    .split(/[\s,]+/u)
    .map(Number);
  if (
    width === undefined ||
    height === undefined ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }

  // Count label-specific class styles and SVG presentation attributes too.
  // Do not count the hidden HTML tooltip's unrelated font.
  const styles = [...svg.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gu)]
    .flatMap((match) => [...(match[1] ?? "").matchAll(/([^{}]+)\{([^{}]*)\}/gu)])
    .filter(
      (match) =>
        !(match[1] ?? "").includes(".mermaidTooltip") && !(match[1] ?? "").includes(".tooltip"),
    )
    .map((match) => match[2] ?? "");
  const labels = [...svg.matchAll(/<(?:text|tspan|span|p|div|g)\b[^>]*>/gu)].map(
    (match) => match[0],
  );
  const sizes = [...styles, ...labels].flatMap((style) =>
    [...style.matchAll(/\bfont-size\s*[:=]\s*["']?(\d+(?:\.\d+)?)px/gu)].map((match) =>
      Number(match[1]),
    ),
  );
  // Unitless presentation attributes are CSS pixels in SVG (unlike a CSS declaration).
  for (const label of labels) {
    for (const match of label.matchAll(/\bfont-size=["'](\d+(?:\.\d+)?)["']/gu)) {
      sizes.push(Number(match[1]));
    }
  }
  return { width, height, fontSize: Math.min(16, ...sizes.filter((size) => size > 0)) };
}

export interface DiagramRaster extends DiagramBounds {
  pixelWidth: number;
  pixelHeight: number;
}

export interface DiagramViewport {
  widthPx: number;
  heightPx: number;
  cellWidthPx: number;
  cellHeightPx: number;
  minLabelCellRatio?: number;
}

export interface DiagramPlacement {
  columns: number;
  rows: number;
  labelPx: number;
}

/**
 * Plan in whole cells, accounting for the actual PNG aspect ratio and Kitty's
 * possible downward row rounding. The limiting axis determines label size.
 */
export function readablePlacement(
  variant: DiagramRaster,
  viewport: DiagramViewport,
): DiagramPlacement | undefined {
  const { cellWidthPx, cellHeightPx } = viewport;
  const minimum = cellHeightPx * (viewport.minLabelCellRatio ?? defaultMermaidLabelCellRatio);
  const rasterLabelPx =
    variant.fontSize *
    Math.min(variant.pixelWidth / variant.width, variant.pixelHeight / variant.height);
  if (
    ![
      variant.width,
      variant.height,
      variant.fontSize,
      variant.pixelWidth,
      variant.pixelHeight,
      cellWidthPx,
      cellHeightPx,
      minimum,
    ].every((value) => Number.isFinite(value) && value > 0) ||
    rasterLabelPx < minimum
  ) {
    return undefined;
  }

  const scale = minimum / variant.fontSize;
  const minimumRows = Math.ceil((variant.height * scale) / cellHeightPx);
  const aspect = variant.pixelWidth / variant.pixelHeight;
  const minimumColumns = Math.ceil(
    Math.max(variant.width * scale, minimumRows * cellHeightPx * aspect) / cellWidthPx,
  );
  // The terminal may round to either adjacent row count. Plan for the smaller one.
  const rows = Math.floor((minimumColumns * cellWidthPx) / (aspect * cellHeightPx));
  const labelPx =
    variant.fontSize *
    Math.min(
      (minimumColumns * cellWidthPx) / variant.width,
      (rows * cellHeightPx) / variant.height,
    );
  if (labelPx + 1e-8 < minimum) {
    return undefined;
  }

  return { columns: minimumColumns, rows, labelPx };
}

/** Prefer a readable fit; otherwise allow vertical scrolling, not smaller labels. */
export function chooseDiagram<T extends DiagramRaster>(
  variants: readonly T[],
  viewport: DiagramViewport,
) {
  const candidates = variants.flatMap((variant) => {
    const placement = readablePlacement(variant, viewport);
    if (!placement || placement.columns * viewport.cellWidthPx > viewport.widthPx) {
      return [];
    }

    const idealRows =
      (placement.columns * viewport.cellWidthPx * variant.pixelHeight) /
      variant.pixelWidth /
      viewport.cellHeightPx;

    return [
      {
        variant,
        ...placement,
        fits: Math.ceil(idealRows) * viewport.cellHeightPx <= viewport.heightPx,
      },
    ];
  });
  // Preserve the authored direction when both layouts fit. Never trade label
  // size for a height cap (the conversation itself is vertically scrollable).
  return candidates.find((candidate) => candidate.fits) ?? candidates[0];
}

/** mmdc's default 800px viewport leaves 784px after page margins. Rasterize wider SVGs at sufficient pixel density. */
export function diagramRasterScale(bounds: DiagramBounds | undefined): number {
  if (bounds === undefined) {
    return 1;
  }

  const browserWidth = Math.min(784, bounds.width);
  const browserHeight = (browserWidth * bounds.height) / bounds.width;
  const pixelBudgetScale = Math.floor(Math.sqrt(15_000_000 / (browserWidth * browserHeight)));
  return Math.max(1, Math.min(4, Math.ceil((2 * bounds.width) / browserWidth), pixelBudgetScale));
}
