import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { saveVisualization, verifyVisualization } from "../diagram/svg-artifact.ts";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import { previewSvg } from "../diagram/svg-preview.ts";
import sage from "../resources/sage-terminal-ui.json" with { type: "json" };

async function samplePixels(source: string, columns: number[]) {
  const png = await previewSvg(source);
  const image = PhotonImage.new_from_byteslice(Buffer.from(png, "base64"));
  try {
    const pixels = Buffer.from(image.get_raw_pixels());

    return columns.map((x) => {
      const offset = (5 * image.get_width() + x) * 4;
      return `#${pixels.toString("hex", offset, offset + 3).toUpperCase()}`;
    });
  } finally {
    image.free();
  }
}

await test("SVG marks, lines, guides, default ink and background use the bundled theme", async () => {
  const samples = await samplePixels(
    `<svg width="50" height="10">
    <rect width="10" height="10" class="fill1"/>
    <path d="M10 5H20" stroke-width="4" class="line2"/>
    <path d="M20 5H30" stroke-width="4" class="grid"/>
    <rect x="30" width="10" height="10"/>
  </svg>`,
    [5, 15, 25, 35, 45],
  );
  const colors = sage.roles;
  assert.deepEqual(samples, [
    colors["status.success"],
    colors["syntax.keyword"],
    colors.border,
    colors.text,
    colors.surface,
  ]);
});

await test("SVG currentColor inherits theme ink unless the author sets a color", async () => {
  for (const [attribute, expected] of [
    ["", sage.roles.text],
    ['color="#FF0000"', "#FF0000"],
  ] as const) {
    const source = `<svg width="10" height="10" ${attribute}><g fill="currentColor"><rect width="10" height="10"/></g></svg>`;
    assert.deepEqual(await samplePixels(source, [5]), [expected]);
  }
});

await test("Explicit SVG root fills preserve hollow shapes and authored colors", async () => {
  for (const [fill, expected] of [
    ["none", sage.roles.surface],
    ["#FF0000", "#FF0000"],
  ] as const) {
    const source = `<svg width="10" height="10" fill="${fill}"><circle cx="5" cy="5" r="4" stroke="blue"/></svg>`;
    assert.deepEqual(await samplePixels(source, [5]), [expected]);
  }
});

const svg = '<svg width="140" height="80"><rect width="140" height="80" fill="#a6cd82"/></svg>';
await test("Each static SVG revision saves exactly the image displayed inline", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "indie-svg-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await saveVisualization(root, svg);
  const labeled = await saveVisualization(
    root,
    svg.replace("</svg>", '<text x="12" y="40">Week 3</text></svg>'),
  );
  assert.notEqual(labeled.png, first.png, "Axis labels must change the rendered pixels");
  assert.notEqual(first.revision, labeled.revision);
  assert.deepEqual(await saveVisualization(root, svg), first);
  const bytes = Buffer.from(first.png, "base64");
  assert.equal(bytes.readUInt32BE(16), 140);
  assert.equal(bytes.readUInt32BE(20), 80);
  const path = await verifyVisualization(root, first.revision);
  assert.deepEqual(await readFile(path), bytes);
  await writeFile(path, "replacement");
  await assert.rejects(verifyVisualization(root, first.revision), /missing or changed/u);
  await unlink(path);
  await assert.rejects(verifyVisualization(root, first.revision), /missing or changed/u);
  await symlink(await verifyVisualization(root, labeled.revision), path);
  await assert.rejects(verifyVisualization(root, first.revision), /missing or changed/u);
  await assert.rejects(verifyVisualization(root, "../file"), /Invalid visualization revision/u);
});

await test("An interrupted or failed replacement never publishes a draft or displaces the last good file", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "indie-svg-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const saved = await saveVisualization(root, svg);
  const cancel = new AbortController();
  const pending = saveVisualization(root, svg.replace("140", "120"), cancel.signal);
  cancel.abort();
  await assert.rejects(pending);
  await assert.rejects(saveVisualization(root, `<div>${svg}</div>`), /static SVG/u);
  await assert.rejects(
    saveVisualization(root, '<svg width="100" height="80"></svg>'),
    /no drawable content/u,
  );
  await assert.rejects(saveVisualization(root, "<svg><rect/>"), /Close the preview SVG/u);
  await assert.rejects(saveVisualization(root, svg.replace("140", "5000")), /Reduce the SVG/u);
  await assert.rejects(
    saveVisualization(root, '<svg><image href="file:///private/example"/></svg>'),
    /simple inline SVG/u,
  );
  assert.deepEqual(await readdir(root), [`${saved.revision}.png`]);
  assert.equal((await saveVisualization(root, svg)).revision, saved.revision);
});
