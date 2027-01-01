import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { saveVisualization, verifyVisualization } from "../diagram/html-artifact.ts";

const svg = '<svg width="140" height="80"><rect width="140" height="80" fill="#a6cd82"/></svg>';
await test("An HTML revision previews only the real SVG and never evaluates page scripts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "indie-html-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await saveVisualization(root, svg);
  const labeled = await saveVisualization(root, svg.replace("</svg>", '<text x="12" y="40">Week 3</text></svg>'));
  assert.notEqual(labeled.png, first.png, "Axis labels must change the rendered pixels");
  const source = `<script>throw Error('<svg></svg>')</script>${svg}<p>"</iframe>&</p>`;
  const second = await saveVisualization(root, source);
  assert.notEqual(first.revision, second.revision);
  assert.equal(first.png, second.png);
  assert.deepEqual(await saveVisualization(root, source), second);
  const bytes = Buffer.from(first.png, "base64");
  assert.equal(bytes.readUInt32BE(16), 140);
  assert.equal(bytes.readUInt32BE(20), 80);
  const path = await verifyVisualization(root, second.revision);
  const document = await readFile(path, "utf8");
  assert.match(document, /sandbox="allow-scripts"/u);
  assert.match(document, /default-src 'none'/u);
  assert.ok(document.includes("&quot;&lt;/iframe&gt;&amp;"));
  assert.equal(document.split("</iframe>").length, 2);
  await writeFile(path, "replacement");
  await assert.rejects(verifyVisualization(root, second.revision), /missing or changed/u);
  await unlink(path);
  await assert.rejects(verifyVisualization(root, second.revision), /missing or changed/u);
  await symlink(await verifyVisualization(root, first.revision), path);
  await assert.rejects(verifyVisualization(root, second.revision), /missing or changed/u);
  await assert.rejects(verifyVisualization(root, "../file"), /Invalid visualization revision/u);
});

await test("An interrupted or failed replacement never publishes a draft or displaces the last good file", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "indie-html-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const saved = await saveVisualization(root, svg);
  const cancel = new AbortController();
  const pending = saveVisualization(root, `${svg}<p>Revised</p>`, cancel.signal);
  cancel.abort();
  await assert.rejects(pending);
  await assert.rejects(saveVisualization(root, "<div>No graphic</div>"), /static inline SVG/u);
  await assert.rejects(saveVisualization(root, '<svg width="100" height="80"></svg>'), /no drawable content/u);
  await assert.rejects(saveVisualization(root, "<svg><rect/>"), /Close the preview SVG/u);
  await assert.rejects(saveVisualization(root, svg.replace("140", "5000")), /Reduce the SVG/u);
  await assert.rejects(
    saveVisualization(root, '<svg><image href="file:///private/example"/></svg>'),
    /simple inline SVG/u,
  );
  assert.deepEqual(await readdir(root), [`${saved.revision}.html`]);
  assert.equal((await saveVisualization(root, svg)).revision, saved.revision);
});
