import { z } from "zod";

const researchReceipt = z.object({
  purpose: z.literal("research"),
  discovery: z.uuid(),
  state: z.literal("complete"),
  bindingChanged: z.literal(false),
});

/** Only a successful research receipt still bound to this discovery advances it. */
export function acceptedResearchReceipt(details: unknown, discovery: string): boolean {
  const receipt = researchReceipt.safeParse(details);
  return receipt.success && receipt.data.discovery === discovery;
}

export const continueDiscovery =
  "Continue the same Morris interrogation. Do not yield between answered questions or suggest a new command; ask the next consequential question now.";

/** Host-level decision after a settled Morris turn. */
export interface InterrogationContinuation {
  readonly hasGaps: boolean;
  readonly hasProgress: boolean;
  readonly postFreeze: boolean;
}

export function interrogationContinuation({
  hasGaps,
  hasProgress,
  postFreeze,
}: InterrogationContinuation): "continue" | "complete" | "stalled" {
  if (!hasGaps) {
    return "complete";
  }

  if (hasProgress || postFreeze) {
    return "continue";
  }

  return "stalled";
}
