import assert from "node:assert/strict";
import { test } from "bun:test";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { preparePiUpdate, selectPiUpdate } from "../scripts/update-pi.ts";

test("Pi maintenance selects only a newer stable release", async () => {
  const root = await mkdtemp(join(tmpdir(), "studio-pi-update-selection-"));
  const latest = join(root, "latest.json");
  const output = join(root, "output");
  try {
    await writeFile(
      join(root, "package.json"),
      '{"devDependencies":{"@earendil-works/pi-coding-agent":"1.8.9"}}',
    );
    await writeFile(latest, '{"version":"1.8.8"}');
    await selectPiUpdate(root, latest, output);
    await assert.rejects(access(output));
    await writeFile(latest, '{"version":"1.9.0-rc.1"}');
    await assert.rejects(selectPiUpdate(root, latest, output), /Expected a stable Pi version/u);
    await assert.rejects(access(output));
    await writeFile(latest, '{"version":"1.8.10"}');
    await selectPiUpdate(root, latest, output);
    assert.equal(await readFile(output, "utf8"), "current=1.8.9\nlatest=1.8.10\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Pi maintenance updates all pins, preserves patch bytes and updates only exact version references", async () => {
  const root = await mkdtemp(join(tmpdir(), "studio-pi-update-pins-"));
  const oldManifest = {
    devDependencies: {
      "@earendil-works/pi-ai": "1.8.9",
      "@earendil-works/pi-coding-agent": "1.8.9",
      "@earendil-works/pi-tui": "1.8.9",
      "another-tool": "1.8.9",
    },
    patchedDependencies: {
      "@earendil-works/pi-coding-agent@1.8.9": "patches/pi-coding-agent-1.8.9.patch",
      "@earendil-works/pi-tui@1.8.9": "patches/pi-tui-right-column.patch",
      "another-tool@1.8.9": "patches/another-tool.patch",
    },
  };
  try {
    const manifest = join(root, "package.json");
    const references = [
      "EXTRACTION.md",
      "README.md",
      "acceptance/pi-resources.ts",
      "docs/guide.md",
      "source-files.json",
    ];
    for (const name of ["acceptance", "docs", "patches"]) {
      await mkdir(join(root, name));
    }
    await writeFile(manifest, JSON.stringify(oldManifest));
    for (const name of references) {
      await writeFile(
        join(root, name),
        "Pi 1.8.9, patch-1.8.9.patch, unrelated 11.8.9, 1.8.90 or 1.8.9.4",
      );
    }
    await writeFile(join(root, "patches/pi-coding-agent-1.8.9.patch"), "retained agent patch");
    await writeFile(join(root, "patches/pi-tui-right-column.patch"), "retained TUI patch");
    await preparePiUpdate(root, "1.8.9", "1.8.10");
    assert.deepEqual(JSON.parse(await readFile(manifest, "utf8")), {
      devDependencies: {
        "@earendil-works/pi-ai": "1.8.10",
        "@earendil-works/pi-coding-agent": "1.8.10",
        "@earendil-works/pi-tui": "1.8.10",
        "another-tool": "1.8.9",
      },
      patchedDependencies: {
        "@earendil-works/pi-coding-agent@1.8.10": "patches/pi-coding-agent-1.8.10.patch",
        "@earendil-works/pi-tui@1.8.10": "patches/pi-tui-right-column.patch",
        "another-tool@1.8.9": "patches/another-tool.patch",
      },
    });
    await assert.rejects(access(join(root, "patches/pi-coding-agent-1.8.9.patch")));
    assert.equal(
      await readFile(join(root, "patches/pi-coding-agent-1.8.10.patch"), "utf8"),
      "retained agent patch",
    );
    assert.equal(
      await readFile(join(root, "patches/pi-tui-right-column.patch"), "utf8"),
      "retained TUI patch",
    );
    for (const name of references) {
      assert.equal(
        await readFile(join(root, name), "utf8"),
        "Pi 1.8.10, patch-1.8.10.patch, unrelated 11.8.9, 1.8.90 or 1.8.9.4",
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
