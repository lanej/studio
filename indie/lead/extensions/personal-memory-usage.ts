import { Database } from "bun:sqlite";
import type { Usage } from "@earendil-works/pi-ai";
import { lstatSync } from "node:fs";
import { join } from "node:path";

const counts = "provider, model, attempts, reported, total, input, output, cache_read, cache_write";

type UsageRow = {
  provider: string;
  model: string;
  attempts: number;
  reported: number;
  total: number;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
};

export function hasReportedUsage(usage: Usage): boolean {
  const values = [usage.totalTokens, usage.input, usage.output, usage.cacheRead, usage.cacheWrite];

  return (
    usage.totalTokens > 0 && values.every((value) => Number.isSafeInteger(value) && value >= 0)
  );
}

function readLegacyUsage(directory: string): UsageRow[] {
  const path = join(directory, "sessions.db");
  try {
    if (!lstatSync(path).isFile()) {
      return [];
    }
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return [];
    }

    throw error;
  }
  const legacy = new Database(path, { readwrite: true });
  try {
    legacy.run("PRAGMA query_only = ON");
    if (
      legacy
        .query<
          unknown,
          []
        >("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'studio_memory_usage'")
        .get() === null
    ) {
      return [];
    }

    return legacy.query<UsageRow, []>(`SELECT ${counts} FROM studio_memory_usage`).all();
  } finally {
    legacy.close();
  }
}

export class PersonalMemoryUsage {
  private database: Database | undefined;
  private closed = false;

  initialize(directory: string): void {
    if (this.closed || this.database) {
      return;
    }

    const database = new Database(join(directory, "usage.db"), { create: true });
    try {
      database.run("PRAGMA busy_timeout = 5000");
      database.run(`
        CREATE TABLE IF NOT EXISTS studio_memory_usage (
          provider TEXT NOT NULL, model TEXT NOT NULL,
          attempts INTEGER NOT NULL, reported INTEGER NOT NULL,
          total INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL,
          cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL,
          PRIMARY KEY (provider, model)
        ) STRICT
      `);
      this.database = database;
    } catch (error) {
      database.close();
      throw error;
    }
    try {
      database
        .transaction(() => {
          const version = database.query<{ user_version: number }, []>("PRAGMA user_version").get();
          if (version?.user_version !== 0) {
            return;
          }

          const rows = readLegacyUsage(directory);
          const insert = database.query(`
          INSERT INTO studio_memory_usage (${counts}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(provider, model) DO UPDATE SET
            attempts = attempts + excluded.attempts, reported = reported + excluded.reported,
            total = total + excluded.total, input = input + excluded.input, output = output + excluded.output,
            cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write
        `);
          for (const {
            provider,
            model,
            attempts,
            reported,
            total,
            input,
            output,
            cache_read,
            cache_write,
          } of rows) {
            const values = [attempts, reported, total, input, output, cache_read, cache_write];
            if (
              typeof provider !== "string" ||
              typeof model !== "string" ||
              reported > attempts ||
              !values.every((value) => Number.isSafeInteger(value) && value >= 0)
            ) {
              continue;
            }

            insert.run(provider, model, ...values);
          }
          database.run("PRAGMA user_version = 1");
        })
        .immediate();
    } catch (error) {
      console.warn("Existing personal memory usage totals could not be imported.", error);
    }
  }

  recordAttempt(provider: string, model: string): boolean {
    if (!this.database) {
      return false;
    }

    this.database
      .query(
        `
      INSERT INTO studio_memory_usage (${counts}) VALUES (?, ?, 1, 0, 0, 0, 0, 0, 0)
      ON CONFLICT(provider, model) DO UPDATE SET attempts = attempts + 1
    `,
      )
      .run(provider, model);
    return true;
  }

  recordUsage(provider: string, model: string, usage: Usage): void {
    if (!hasReportedUsage(usage)) {
      return;
    }

    const values = [
      usage.totalTokens,
      usage.input,
      usage.output,
      usage.cacheRead,
      usage.cacheWrite,
    ];
    this.database
      ?.query(
        `
      UPDATE studio_memory_usage SET
        reported = reported + 1, total = total + ?, input = input + ?, output = output + ?,
        cache_read = cache_read + ?, cache_write = cache_write + ?
      WHERE provider = ? AND model = ? AND reported < attempts
    `,
      )
      .run(...values, provider, model);
  }

  describe(): string {
    if (!this.database) {
      return "Background memory usage: unavailable.";
    }

    const rows = this.database
      .query<UsageRow, []>(
        `
      SELECT ${counts} FROM studio_memory_usage ORDER BY total DESC, provider, model
    `,
      )
      .all();
    if (rows.length === 0) {
      return "Background memory usage: no requests recorded.";
    }

    const lines = rows.map((row) => {
      const tokens =
        row.reported === 0
          ? "token counts unavailable"
          : `${String(row.total)} tokens (${String(row.input)} input, ${String(row.output)} output, ${String(row.cache_read)} cache read, ${String(row.cache_write)} cache write)`;
      const unreported = row.attempts - row.reported;
      const missing = unreported > 0 ? `; ${String(unreported)} without token counts` : "";
      return `${row.provider}/${row.model}: ${tokens}; ${String(row.attempts)} request${row.attempts === 1 ? "" : "s"}${missing}`;
    });
    return ["Background memory usage", ...lines].join("\n");
  }

  close(): void {
    this.closed = true;
    this.database?.close();
    this.database = undefined;
  }
}
