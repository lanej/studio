import assert from "node:assert/strict";
import { test } from "node:test";
import { getMarkdownTheme, initTheme } from "@earendil-works/pi-coding-agent";
import {
  getCapabilities,
  Markdown,
  setCapabilities,
  stripTerminalSequences,
  Text,
} from "@earendil-works/pi-tui";

await test("linked prose and images keep their source order and a single link destination", (t) => {
  initTheme("dark", false);
  const capabilities = getCapabilities();
  t.after(() => {
    setCapabilities(capabilities);
  });
  const href = "https://example.org/report";
  const render = (source: string) =>
    new Markdown(source, 0, 0, getMarkdownTheme(), undefined, {
      renderImage: (path) => new Text(`<${path}>`, 0, 0),
    }).render(100);
  for (const hyperlinks of [true, false]) {
    setCapabilities({ ...capabilities, hyperlinks });
    const destination = hyperlinks ? "" : ` (${href})`;
    const link = `\x1b]8;;${href}\x1b\\`;
    const rows = render(
      `Outside [before **![First](a.png)** between ![Second](b.png) after](${href}) end`,
    );
    assert.deepEqual(
      rows.map((row) => stripTerminalSequences(row).trim()),
      ["Outside before First", "<a.png>", "between Second", "<b.png>", `after${destination} end`],
    );
    assert.deepEqual(
      rows.map((row) => row.includes(link)),
      [hyperlinks, false, hyperlinks, false, hyperlinks],
    );

    for (const [alt, label] of [
      ["Poster", `Poster${destination}`],
      ["", href],
    ] as const) {
      const imageOnly = render(`[![${alt}](poster.png)](${href})`);
      assert.deepEqual(
        imageOnly.map((row) => stripTerminalSequences(row).trim()),
        [label, "<poster.png>"],
      );
      assert.deepEqual(
        imageOnly.map((row) => row.includes(link)),
        [hyperlinks, false],
      );
    }
  }
});
