import { estimateTokens, type ContextWithSystemEvent } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import type { Omissions } from "./idle-trim.ts";

export const idleStatusSchema = z.object({
  trimAt: z.number().optional(),
  autoTrim: z.boolean().optional(),
  trimAttempt: z.enum(["requested", "no-benefit", "blocked"]).optional(),
  compactAt: z.number().optional(),
  trimmed: z.object({ count: z.number(), saved: z.number(), at: z.number() }).optional(),
  compacted: z.object({ before: z.number(), after: z.number(), at: z.number() }).optional(),
});
export type IdleStatus = z.infer<typeof idleStatusSchema>;

export function contextSize(messages: ContextWithSystemEvent["messages"]): number {
  return messages.reduce((size, message) => size + estimateTokens(message), 0);
}

export function trimEffect(omissions: Omissions, previous: ReadonlySet<string>) {
  let count = 0;
  let saved = 0;
  for (const { entryId, original, replacement } of omissions.values()) {
    if (previous.has(entryId)) continue;
    count++;
    saved += estimateTokens(original) - estimateTokens(replacement);
  }
  return count === 0 ? undefined : { count, saved, at: Date.now() };
}

const tokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const countdown = (ms: number) =>
  ms > 60000 ? String(Math.ceil(ms / 60000)) + "m" : String(Math.ceil(ms / 1000)) + "s";

// The lead owns a timer. A parked specialist only performs work on its next turn.
export function idleLabels(status: IdleStatus, parked: boolean, now = Date.now()): string[] {
  const { trimAt, autoTrim, trimAttempt, compactAt, trimmed, compacted } = status;
  const labels: string[] = [];
  if (compactAt !== undefined) {
    const left = compactAt - now;
    if (left > 0) labels.push((parked ? "Compact eligible in " : "Compact in ") + countdown(left));
    else if (parked) labels.push("Compact on resume");
  }
  if (trimAttempt === "requested") labels.push("Trim requested · next prompt");
  else if (trimAttempt === "no-benefit") labels.push("Trim: no eligible reads");
  else if (trimAttempt === "blocked") labels.push("Trim blocked · retry /trim");
  if (trimAt !== undefined && trimAttempt !== "requested") {
    const left = trimAt - now;
    labels.push(left > 0 ? "Trim eligible in " + countdown(left) : "Trim next turn");
  } else if (trimAttempt === undefined && trimmed === undefined && autoTrim !== undefined) {
    labels.push(autoTrim ? "Auto-trim idle" : "Auto-trim off");
  }
  if (trimmed && (!parked || now < trimmed.at + 60000)) {
    labels.push(
      "Trimmed " +
        String(trimmed.count) +
        (trimmed.count === 1 ? " read" : " reads") +
        " · ~" +
        tokens.format(trimmed.saved) +
        " tokens saved",
    );
  }
  if (compacted && now < compacted.at + 60000) {
    labels.push("Compacted ~" + tokens.format(compacted.before) + " → " + tokens.format(compacted.after) + " tokens");
  }
  return labels;
}

// Only deadlines and expiring compaction results need a periodic footer repaint.
export function idleFooter(status: IdleStatus, now = Date.now()) {
  return {
    labels: idleLabels(status, false, now),
    refresh:
      (status.trimAt !== undefined && status.trimAt > now) ||
      (status.compactAt !== undefined && status.compactAt > now) ||
      (status.compacted !== undefined && status.compacted.at + 60000 > now),
  };
}
