import { readFile, writeFile } from "node:fs/promises";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

await initWasm(await readFile(new URL(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm"))));
const svg = await readFile(new URL("../docs/brand/studio-lockup.svg", import.meta.url));
const renderer = new Resvg(svg, { fitTo: { mode: "width", value: 1200 } });
const image = renderer.render();
await writeFile(new URL("../resources/studio-startup.png", import.meta.url), image.asPng());
image.free();
renderer.free();
