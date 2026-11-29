import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { Database } from "bun:sqlite";
import { z } from "zod";

const minuteMs = 60_000;
const historyMinutes = 60;
const rateMinutes = 5;
const retentionMinutes = 1_440;
const bucket = z.object({
  minute: z.number().int(),
  total: z.number().int().nonnegative(),
  output: z.number().int().nonnegative(),
});

export function initializeUsage(db: Database): void {
  db.run(
    "CREATE TABLE IF NOT EXISTS token_usage (minute INTEGER PRIMARY KEY, total INTEGER NOT NULL, output INTEGER NOT NULL)",
  );
}

export function recordUsage(db: Database, time: number, total: number, output: number): void {
  if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(output) || output < 0 || output > total)
    return;
  const minute = Math.floor(time / minuteMs);
  db.query(
    "INSERT INTO token_usage VALUES (?, ?, ?) ON CONFLICT(minute) DO UPDATE SET total=total+excluded.total, output=output+excluded.output",
  ).run(minute, total, output);
  db.query("DELETE FROM token_usage WHERE minute < ?").run(minute - retentionMinutes + 1);
}

export function readUsage(db: Database, time: number) {
  if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='token_usage'").get() === null) return null;
  const current = Math.floor(time / minuteMs);
  const first = current - historyMinutes + 1;
  const rows = z
    .array(bucket)
    .parse(db.query("SELECT minute, total, output FROM token_usage WHERE minute BETWEEN ? AND ?").all(first, current));
  if (rows.length === 0) return null;
  const bins = Array<number>(historyMinutes / rateMinutes).fill(0);
  let recent = 0;
  let total = 0;
  let output = 0;
  for (const row of rows) {
    const index = Math.floor((row.minute - first) / rateMinutes);
    bins[index] = (bins[index] ?? 0) + row.total;
    total += row.total;
    output += row.output;
    if (row.minute > current - rateMinutes) recent += row.total;
  }
  return { tokensPerMinute: Math.round(recent / rateMinutes), total, output, bins };
}

export function watchUsage(session: AgentSession, save: (now: number, total: number, output: number) => void) {
  return session.subscribe((event) => {
    if (event.type !== "message_end" || event.message.role !== "assistant") return;
    const { totalTokens, output } = event.message.usage;
    try {
      save(Date.now(), totalTokens, output);
    } catch {
      // Usage is observational. A failed write must not interfere with the assignment.
    }
  });
}
