import { mkdir, readFile, writeFile } from "node:fs/promises";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

await initWasm(await readFile(new URL(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm"))));

async function writePng(renderer, destination) {
  const image = renderer.render();
  try {
    await writeFile(destination, image.asPng());
  } finally {
    image.free();
    renderer.free();
  }
}

const brand = new URL("../docs/brand/", import.meta.url);
const resources = new URL("../resources/", import.meta.url);
const studio = await readFile(new URL("studio-lockup.svg", brand));
await writePng(new Resvg(studio, { fitTo: { mode: "width", value: 1200 } }), new URL("studio-startup.png", resources));

const output = new URL("startup/", resources);
await mkdir(output, { recursive: true });
for (const name of ["producer", "publisher", "copydesk", "stagehand"]) {
  const source = new URL(`${name}-lockup-midnight.svg`, name === "producer" ? brand : new URL("startup/", brand));
  const svg = await readFile(source, "utf8");
  const transparent = svg.replace(/<rect\b[^>]*\bfill="#0D1513"\s*\/>/u, "");
  const renderer = new Resvg(transparent, { fitTo: { mode: "zoom", value: 0.875 } });
  const bounds = renderer.getBBox();
  if (!bounds) throw new Error(`Empty startup artwork: ${name}`);

  // All four lockups share a 160-unit canvas and baseline. Preserve vertical alignment
  // while trimming each name's horizontal padding to two units on each side.
  const left = Math.floor(bounds.x) - 2;
  const right = Math.ceil(bounds.x + bounds.width) + 2;
  bounds.x = left;
  bounds.width = right - left;
  bounds.y = 16;
  bounds.height = 128;
  renderer.cropByBBox(bounds);
  bounds.free();
  await writePng(renderer, new URL(`${name}.png`, output));
}
