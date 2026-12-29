/** Only rewrite the top-level flowchart declaration, never labels or subgraphs. */
export function alternateFlowchart(source: string): string | undefined {
  const header =
    /^(?:\uFEFF)?(?:---\r?\n[\s\S]*?\r?\n---\r?\n)?(?:[ \t]*(?:%%[^\r\n]*)?\r?\n)*[ \t]*(?:flowchart|graph)[ \t]+(TD|TB|LR)(?=[ \t;\r\n]|$)/u.exec(
      source,
    );
  if (header === null) return undefined;
  const direction = header[1];
  return source.slice(0, header[0].length - 2) + (direction === "LR" ? "TD" : "LR") + source.slice(header[0].length);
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
  if (viewBox === undefined) return undefined;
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
  )
    return undefined;
  // Use the root CSS font and inline label styles, not unrelated rules (e.g. tooltips).
  const rootFont = /<style>[^{}]*\{[^{}]*font-size\s*:\s*(\d+(?:\.\d+)?)px/u.exec(svg)?.[1];
  const sizes = [
    ...svg.matchAll(/<(?:text|tspan|span|p|div)\b[^>]*\bstyle=["'][^"']*font-size\s*:\s*(\d+(?:\.\d+)?)px/gu),
  ].map((match) => Number(match[1]));
  sizes.push(Number(rootFont ?? 16));
  return { width, height, fontSize: Math.min(16, ...sizes.filter((size) => size > 0)) };
}

export interface DiagramViewport {
  widthPx: number;
  heightPx: number;
  cellHeightPx: number;
}

/** Prefer a readable fit; otherwise allow vertical scrolling, not smaller labels. */
export function chooseDiagram<T extends DiagramBounds>(variants: readonly T[], viewport: DiagramViewport) {
  // Typical terminal glyphs are about 80% of a row; target 90% of that.
  const minimum = viewport.cellHeightPx * 0.72;
  const candidates = variants.map((variant) => {
    const widthScale = Math.min(1.5, viewport.widthPx / variant.width);
    const fitScale = Math.min(widthScale, viewport.heightPx / variant.height);
    return { variant, widthScale, fitScale };
  });
  const fits = candidates.filter(({ variant, fitScale }) => variant.fontSize * fitScale >= minimum);
  const scrollable = candidates.filter(({ variant, widthScale }) => variant.fontSize * widthScale >= minimum);
  const fitting = fits.length > 0;
  const eligible = fitting ? fits : scrollable;
  const score = (candidate: (typeof candidates)[number]) =>
    candidate.variant.fontSize * Math.min(1, fitting ? candidate.fitScale : candidate.widthScale);
  // Stable tie: keep the authored direction when both variants are equally readable.
  const selected = eligible.reduce<(typeof candidates)[number] | undefined>(
    (best, candidate) => (!best || score(candidate) > score(best) ? candidate : best),
    undefined,
  );
  if (selected === undefined) return undefined;
  const scale = Math.min(
    Math.max(1, minimum / selected.variant.fontSize),
    fitting ? selected.fitScale : selected.widthScale,
  );
  return { variant: selected.variant, widthPx: selected.variant.width * scale };
}

/** mmdc's default 800px viewport leaves 784px after page margins. Rasterize wider SVGs at sufficient pixel density. */
export function diagramRasterScale(bounds: DiagramBounds | undefined): number {
  if (bounds === undefined) return 1;
  const browserWidth = Math.min(784, bounds.width);
  const browserHeight = (browserWidth * bounds.height) / bounds.width;
  const pixelBudgetScale = Math.floor(Math.sqrt(15_000_000 / (browserWidth * browserHeight)));
  return Math.max(1, Math.min(4, Math.ceil(bounds.width / browserWidth), pixelBudgetScale));
}
