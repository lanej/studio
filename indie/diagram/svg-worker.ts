import { parentPort, workerData } from "node:worker_threads";
import { initWasm, Resvg } from "@resvg/resvg-wasm";
import sage from "../resources/sage-terminal-ui.json" with { type: "json" };

const colors = sage.roles;
const series = [
  colors["status.success"],
  "#95B5D3", // Headland blue for the second chart series.
  colors["status.warning"],
  colors.focus,
  colors["status.error"],
  colors["status.info"],
];
const styles = [
  `.grid { stroke: ${colors.border}; fill: none }`,
  ...series.map((color, index) => {
    const n = String(index + 1);
    return `.fill${n} { fill: ${color} } .line${n} { stroke: ${color}; fill: none }`;
  }),
].join("\n");

function staticSvg(input: string) {
  const source = input.trim();
  if (!/^<svg(?:\s|>)/u.test(source)) {
    throw new Error("Supply one static SVG without surrounding HTML.");
  }

  if (!source.endsWith("</svg>")) {
    throw new Error("Close the preview SVG with </svg> and retry.");
  }

  if (
    /<(?:[\w.-]+:)?(?:image|use|filter|pattern|foreignObject|script|fe\w+)\b|<!ENTITY/iu.test(
      source,
    )
  ) {
    throw new Error("Use simple inline SVG shapes and text without scripts or embedded resources.");
  }

  const svg = source.replace(/^<svg(?:[^"'<>]|"[^"]*"|'[^']*')*>/u, (root) => {
    const attributes = root.replace(/"[^"]*"|'[^']*'/gu, "");
    const namespace = /\sxmlns\s*=/u.test(attributes) ? "" : ' xmlns="http://www.w3.org/2000/svg"';
    const fill = /\sfill\s*=/u.test(attributes) ? "" : ` fill="${colors.text}"`;
    const color = /\scolor\s*=/u.test(attributes) ? "" : ` color="${colors.text}"`;
    return `<svg${namespace}${fill}${color}${root.slice(4)}`;
  });
  return svg.replace(/<\/svg>$/u, `<style>${styles}</style></svg>`);
}

async function previewFont(svg: string) {
  const candidates =
    process.platform === "darwin"
      ? ([
          ["/System/Library/Fonts/Helvetica.ttc", "Helvetica"],
          ["/System/Library/Fonts/Menlo.ttc", "Menlo"],
        ] as const)
      : ([
          ["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "DejaVu Sans"],
          ["/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", "DejaVu Sans Mono"],
          ["/usr/share/fonts/dejavu-sans-fonts/DejaVuSans.ttf", "DejaVu Sans"],
        ] as const);
  for (const [path, family] of candidates) {
    const file = Bun.file(path);
    if (await file.exists()) {
      return {
        fontBuffers: [await file.bytes()],
        defaultFontFamily: family,
        sansSerifFamily: family,
        serifFamily: family,
        monospaceFamily: family,
      };
    }
  }
  if (/<text\b/iu.test(svg)) {
    throw new Error(
      "No preview font available. Install DejaVu Sans or DejaVu Sans Mono and retry.",
    );
  }

  return { fontBuffers: [] };
}

async function render(source: string) {
  const svg = staticSvg(source);
  await initWasm(
    Bun.file(new URL(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm"))).arrayBuffer(),
  );
  const renderer = new Resvg(svg, { background: colors.surface, font: await previewFont(svg) });
  try {
    if (
      renderer.width > 2048 ||
      renderer.height > 1600 ||
      renderer.width * renderer.height > 2000000
    ) {
      throw new Error("Reduce the SVG to at most 2048 × 1600 and two million pixels.");
    }

    const bounds = renderer.getBBox();
    if (bounds === undefined) {
      throw new Error("The preview SVG has no drawable content. Include visible shapes or text.");
    }

    bounds.free();
    const image = renderer.render();
    try {
      const png = image.asPng();
      if (png.byteLength > 1024 * 1024) {
        throw new Error("Simplify the SVG to keep its PNG under 1 MiB.");
      }

      return { png: Buffer.from(png).toString("base64") };
    } finally {
      image.free();
    }
  } finally {
    renderer.free();
  }
}

try {
  if (typeof workerData !== "string") {
    throw new Error("Missing visualization source.");
  }

  parentPort?.postMessage(await render(workerData));
} catch (error) {
  parentPort?.postMessage({
    error:
      error instanceof Error
        ? error.message
        : "Invalid preview SVG. Check its XML syntax and retry.",
  });
}
