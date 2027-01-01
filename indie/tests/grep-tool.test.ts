import { createGrepTool, type GrepToolInput } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

async function fixture(
  t: TestContext,
  files: Readonly<Record<string, string>> = {
    "one.ts": "before\nneedle needle\nbetween\nneedle\nend\n",
    "two.ts": "needle\n",
    "other.txt": "needle\n",
  },
) {
  const cwd = await mkdtemp(join(tmpdir(), "studio-grep-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    await writeFile(join(cwd, file), content);
  }
  const grep = createGrepTool(cwd);

  return async (params: GrepToolInput) => {
    const result = await grep.execute("search", params);
    const [block] = result.content;
    assert.ok(block?.type === "text");
    return block.text;
  };
}

await test("grep content pages count displayed lines, including context and individual matches", async (t) => {
  const search = await fixture(t);
  const query = { pattern: "needle", path: "one.ts", beforeContext: 1, afterContext: 0 };
  const first = await search({ ...query, headLimit: 2 });
  assert.ok(first.startsWith("one.ts-1- before\none.ts:2: needle needle\n"));
  assert.ok(!first.includes("between"));
  assert.equal(
    await search({ ...query, offset: 2, headLimit: 0 }),
    "one.ts-3- between\none.ts:4: needle",
  );
  assert.equal(
    await search({
      pattern: "needle",
      path: "one.ts",
      onlyMatching: true,
      lineNumbers: false,
      headLimit: 0,
    }),
    "one.ts: needle\none.ts: needle\none.ts: needle",
  );
  const multiline = await search({
    pattern: "needle\\nbetween",
    path: "one.ts",
    multiline: true,
    onlyMatching: true,
  });
  assert.equal(multiline, "one.ts:2: needle\none.ts:3: between");
  const bounded = await search({ pattern: "needle", path: "one.ts", context: 1, limit: 1 });
  assert.ok(bounded.startsWith("one.ts-1- before\none.ts:2: needle needle\none.ts-3- between"));
  assert.ok(!bounded.includes("one.ts:4:"));
});

await test("grep count totals include repeated matches and files outside the requested page", async (t) => {
  const search = await fixture(t);
  const query = { pattern: "needle", fileType: "ts", outputMode: "count", headLimit: 1 } as const;
  const pages = await Promise.all([0, 1].map((offset) => search({ ...query, offset })));
  for (const page of pages) {
    assert.match(page, /4 total occurrences across 2 files/u);
  }
  const fileLines = pages.flatMap((page) =>
    page.split("\n").filter((line) => line.includes(".ts:")),
  );
  assert.deepEqual(fileLines.sort(), ["one.ts:3", "two.ts:1"]);
  assert.match(await search({ ...query, offset: 2 }), /No entries at this offset/u);
  assert.equal(await search({ ...query, pattern: "absent" }), "No matches found");
});

await test("grep resumes byte-limited pages at the first unseen row", async (t) => {
  const search = await fixture(t, { "wide.log": `${"w".repeat(480)}\n`.repeat(310) });
  const query = { pattern: "^w", headLimit: 250 };
  let offset = 0;
  while (offset < 310) {
    const result = await search({ ...query, offset });
    const rows = result.split("\n").filter((line) => line.startsWith("wide.log:"));
    assert.ok(rows.length > 0);
    assert.equal(rows[0]?.startsWith(`wide.log:${String(offset + 1)}:`), true);
    offset += rows.length;
    const footer = result.slice(result.lastIndexOf("\n") + 1);
    if (offset < 310) {
      assert.match(footer, /50\.0KB limit reached/u);
      assert.match(footer, new RegExp(`Continue with offset=${String(offset)}\\b`, "u"));
    } else {
      assert.ok(!footer.includes("Continue with offset="));
    }
  }
  assert.equal(offset, 310);
});
