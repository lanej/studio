import { expect, test } from "bun:test";
import { createPromptSearch } from "../sessions/prompt-history.ts";

test("highlight positions address the displayed label and recall preserves the original prompt", () => {
  const original = "👋 Cafe\u0301\nnotes";
  const search = createPromptSearch([original, "Build notes"]);
  expect(search("cafe")).toEqual([{ prompt: original, label: "👋 Café notes", positions: [3, 4, 5, 6] }]);
});

test("large history batches preserve global ranking and recency ties", () => {
  const filler = Array.from({ length: 70 }, (_, index) => `${String(index)} ${"x".repeat(64_000)}`);
  const search = createPromptSearch(["fix vendor", "fix log", ...filler, "fix app"]);
  expect(search("^fix").map(({ prompt }) => prompt)).toEqual(["fix log", "fix app", "fix vendor"]);
});
