import { readFileSync } from "node:fs";
import { join } from "node:path";
import { packageRoot } from "../package-root.js";

const topics = new Map([
  ["publication", "references/publication.md"],
  ["review", "references/review.md"],
  ["merge", "references/merge.md"],
]);
export const skillTopics = [...topics.keys()];

export function printSkill(topic?: string): void {
  const file = topic === undefined ? "SKILL.md" : topics.get(topic);
  if (file === undefined) throw new Error(`Unknown skill topic. Choose ${skillTopics.join(", ")}.`);

  let markdown: string;
  try {
    markdown = readFileSync(join(packageRoot(), "skills/publisher", file), "utf8");
  } catch (error) {
    throw new Error(`Publisher's bundled ${topic ?? "skill"} guide is unavailable. Reinstall Publisher.`, {
      cause: error,
    });
  }
  process.stdout.write(markdown);
}
