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
