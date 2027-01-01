import { parentPort, workerData } from "node:worker_threads";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import { parse, type DefaultTreeAdapterTypes } from "parse5";

function staticSvg(html: string) {
  const nodes: DefaultTreeAdapterTypes.ChildNode[] = [
    ...parse(html, { sourceCodeLocationInfo: true }).childNodes,
  ].reverse();
  while (nodes.length > 0) {
    const node = nodes.pop();
    if (!node || !("tagName" in node)) continue;
    if (node.tagName !== "svg") {
      for (const child of node.childNodes.toReversed()) nodes.push(child);
      continue;
    }
    const location = node.sourceCodeLocation;
    if (!location?.endTag) throw new Error("Close the preview SVG with </svg> and retry.");
    const source = html.slice(location.startOffset, location.endOffset);
    if (/<(?:image|use|filter|pattern|foreignObject|script|fe\w+)\b|<!ENTITY/iu.test(source))
      throw new Error("Use simple inline SVG shapes and text for the preview. Put scripts outside the SVG.");
    return node.attrs.some((a) => a.name === "xmlns")
      ? source
      : source.replace(/^<svg/iu, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  throw new Error("Include a static inline SVG in the HTML so Indie can display the visualization.");
}

async function render(source: string) {
  const svg = staticSvg(source);
  const mac = process.platform === "darwin";
  const font = Bun.file(
    mac ? "/System/Library/Fonts/Helvetica.ttc" : "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  );
  const family = mac ? "Helvetica" : "DejaVu Sans";
  await initWasm(Bun.file(new URL(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm"))).arrayBuffer());
  const renderer = new Resvg(svg, {
    font: {
      fontBuffers: (await font.exists()) ? [await font.bytes()] : [],
      defaultFontFamily: family,
      sansSerifFamily: family,
    },
  });
  try {
    if (renderer.width > 2048 || renderer.height > 1600 || renderer.width * renderer.height > 2000000)
      throw new Error("Reduce the SVG to at most 2048 × 1600 and two million pixels.");
    const bounds = renderer.getBBox();
    if (bounds === undefined)
      throw new Error("The preview SVG has no drawable content. Include visible shapes or text.");
    bounds.free();
    const image = renderer.render();
    try {
      const png = image.asPng();
      if (png.byteLength > 1024 * 1024) throw new Error("Simplify the SVG to keep its PNG under 1 MiB.");
      return { png: Buffer.from(png).toString("base64") };
    } finally {
      image.free();
    }
  } finally {
    renderer.free();
  }
}

try {
  if (typeof workerData !== "string") throw new Error("Missing visualization source.");
  parentPort?.postMessage(await render(workerData));
} catch (error) {
  parentPort?.postMessage({
    error: error instanceof Error ? error.message : "Invalid preview SVG. Check its XML syntax and retry.",
  });
}
