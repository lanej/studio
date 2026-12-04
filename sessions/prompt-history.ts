import { Database } from "bun:sqlite";
import { closeSync, openSync, statSync } from "node:fs";
import { z } from "zod";

const retainedPrompts = 2000;
const maxPromptBytes = 64 * 1024;
const promptRow = z.object({ prompt: z.string() });

export function recentPrompts(path: string): string[] {
  if (statSync(path, { throwIfNoEntry: false }) === undefined) return [];
  const db = new Database(path, { readonly: true });
  try {
    db.run("PRAGMA busy_timeout = 250");
    if (db.query("SELECT 1 FROM sqlite_schema WHERE name = 'prompts'").get() === null) return [];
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
  if (prompt === "" || Buffer.byteLength(prompt) > maxPromptBytes || /(?![\n\t\r])\p{Cc}/u.test(prompt)) return;
  closeSync(openSync(path, "a", 0o600));
  const db = new Database(path, { readwrite: true });
  try {
    db.run("PRAGMA busy_timeout = 250");
    db.transaction(() => {
      db.run("CREATE TABLE IF NOT EXISTS prompts (id INTEGER PRIMARY KEY, prompt TEXT NOT NULL UNIQUE)");
      db.run("INSERT INTO prompts (prompt) VALUES (?) ON CONFLICT(prompt) DO UPDATE SET id = excluded.id", [prompt]);
      db.run("DELETE FROM prompts WHERE id <= (SELECT id FROM prompts ORDER BY id DESC LIMIT 1 OFFSET ?)", [
        retainedPrompts,
      ]);
    }).immediate();
  } finally {
    db.close();
  }
}

export const historyQueryLimit = 256;

export interface PromptMatch {
  readonly prompt: string;
  readonly label: string;
  readonly positions: readonly number[];
}

export function matchPrompts(candidates: readonly PromptMatch[], query: string): readonly PromptMatch[] {
  const trimmed = query.trim();
  if (trimmed === "") return candidates;
  if (trimmed.length > historyQueryLimit) return [];
  const matchCase = /\p{Lu}/u.test(trimmed);
  const terms = new Set((matchCase ? trimmed : trimmed.toLowerCase()).split(/\s+/u));
  const ranked: { match: PromptMatch; score: number }[] = [];
  for (const candidate of candidates) {
    const text = matchCase ? candidate.label : candidate.label.toLowerCase();
    const positions: number[] = [];
    let score = 0;
    for (const term of terms) {
      const exact = text.indexOf(term);
      if (exact >= 0) {
        for (let offset = 0; offset < term.length; offset++) positions.push(exact + offset);
        score += exact;
        continue;
      }
      const start = positions.length;
      let cursor = 0;
      for (const character of term) {
        const index = text.indexOf(character, cursor);
        if (index < 0) {
          positions.length = start;
          break;
        }
        cursor = index + character.length;
        for (let offset = index; offset < cursor; offset++) positions.push(offset);
      }
      if (positions.length === start) {
        score = Infinity;
        break;
      }
      score += cursor + 32 + (cursor - (positions[start] ?? 0) - term.length) * 3;
    }
    if (Number.isFinite(score)) {
      ranked.push({
        match: { ...candidate, positions: text.length === candidate.label.length ? positions : [] },
        score,
      });
    }
  }
  return ranked
    .sort((a, b) => (a.score === b.score ? a.match.label.length - b.match.label.length : a.score - b.score))
    .map(({ match }) => match);
}
