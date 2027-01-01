import { Database } from "bun:sqlite";
import { extendedMatch, Fzf, type FzfResultItem } from "fzf";
import { closeSync, openSync, statSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { z } from "zod";

const retainedPrompts = 2000;
const maxPromptBytes = 64 * 1024;
const promptRow = z.object({ prompt: z.string() });

export function recentPrompts(path: string): string[] {
  if (statSync(path, { throwIfNoEntry: false }) === undefined) {
    return [];
  }

  const db = new Database(path, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 250");
    if (db.query("SELECT 1 FROM sqlite_schema WHERE name = 'prompts'").get() === null) {
      return [];
    }

    return db
      .query("SELECT prompt FROM prompts ORDER BY id DESC LIMIT ?")
      .all(retainedPrompts)
      .map((row) => promptRow.parse(row).prompt);
  } finally {
    db.close();
  }
}

export function rememberPrompt(path: string, input: string): void {
  const prompt = input.trim();
  if (
    prompt === "" ||
    Buffer.byteLength(prompt) > maxPromptBytes ||
    /(?![\n\t\r])\p{Cc}/u.test(prompt)
  ) {
    return;
  }

  closeSync(openSync(path, "a", 0o600));
  const db = new Database(path, { readwrite: true });
  try {
    db.run("PRAGMA busy_timeout = 250");
    db.transaction(() => {
      db.run(
        "CREATE TABLE IF NOT EXISTS prompts (id INTEGER PRIMARY KEY, prompt TEXT NOT NULL UNIQUE)",
      );
      db.run(
        "INSERT INTO prompts (prompt) VALUES (?) ON CONFLICT(prompt) DO UPDATE SET id = excluded.id",
        [prompt],
      );
      db.run(
        "DELETE FROM prompts WHERE id <= (SELECT id FROM prompts ORDER BY id DESC LIMIT 1 OFFSET ?)",
        [retainedPrompts],
      );
    }).immediate();
  } finally {
    db.close();
  }
}

const searchBatchSize = 256 * 1024;
export const historyQueryLimit = 256;

export interface PromptMatch {
  readonly prompt: string;
  readonly label: string;
  readonly positions: readonly number[];
}

function createFinder(candidates: PromptMatch[]): Fzf<PromptMatch[]> {
  return new Fzf(candidates, {
    selector: (candidate) => candidate.label,
    match: extendedMatch,
    fuzzy: "v1",
  });
}

export function createPromptSearch(prompts: readonly string[]) {
  const recent: PromptMatch[] = prompts.map((prompt) => ({
    prompt,
    label: prompt.replace(/\s+/gu, " ").normalize(),
    positions: [],
  }));
  const batches: PromptMatch[][] = [];
  let batch: PromptMatch[] = [];
  let length = 0;
  for (const candidate of recent) {
    if (length + candidate.label.length > searchBatchSize && batch.length > 0) {
      batches.push(batch);
      batch = [];
      length = 0;
    }

    batch.push(candidate);
    length += candidate.label.length;
  }
  batches.push(batch);
  let finder: Fzf<PromptMatch[]> | undefined;

  return {
    recent,
    async find(query: string, signal: AbortSignal): Promise<readonly PromptMatch[]> {
      const trimmed = query.trim();
      if (trimmed === "") {
        return recent;
      }

      if (trimmed.length > historyQueryLimit) {
        return [];
      }

      const results: FzfResultItem<PromptMatch>[] = [];
      for (const items of batches) {
        await setImmediate();
        if (signal.aborted) {
          return [];
        }

        if (batches.length === 1) {
          finder ??= createFinder(items);
        }

        const batchFinder = finder ?? createFinder(items);
        for (const result of batchFinder.find(trimmed)) {
          results.push(result);
        }
      }
      results.sort((a, b) =>
        a.score === b.score ? a.item.label.length - b.item.label.length : b.score - a.score,
      );
      return results.map(({ item, positions }) => ({ ...item, positions: [...positions] }));
    },
  };
}
