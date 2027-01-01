import { expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { createPromptSearch } from "../sessions/prompt-history.ts";

test("match positions address normalized Unicode code points and recall preserves the original prompt", async () => {
  const original = "👋 Cafe\u0301\nnotes";
  const search = createPromptSearch([original, "Build notes"]);
  expect(await search.find("cafe", new AbortController().signal)).toEqual([
    { prompt: original, label: "👋 Café notes", positions: [2, 3, 4, 5] },
  ]);
});

test("fuzzy and anchored matches treat each astral character as a single code point", async () => {
  const search = createPromptSearch(["😀 𠀈", "🐈é", "🐈 food"]);
  const { signal } = new AbortController();
  expect((await search.find("🐈", signal)).map(({ prompt }) => prompt)).toEqual(["🐈é", "🐈 food"]);
  expect(await search.find("^🐈é$", signal)).toEqual([
    { prompt: "🐈é", label: "🐈é", positions: [0, 1] },
  ]);
});

test("large history searches yield, cancel stale work, and preserve global ranking and recency ties", async () => {
  const filler = Array.from({ length: 30 }, (_, index) => `${String(index)} ${"x".repeat(64_000)}`);
  const search = createPromptSearch(["fix vendor", "fix log", ...filler, "fix app"]);
  const stale = new AbortController();
  const canceled = search.find("^fix", stale.signal);
  await setImmediate();
  stale.abort();
  expect(await canceled).toEqual([]);
  const matches = await search.find("^fix", new AbortController().signal);
  expect(matches.map(({ prompt }) => prompt)).toEqual(["fix log", "fix app", "fix vendor"]);
});
