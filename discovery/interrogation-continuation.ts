export const continueDiscovery =
  "Continue the same Socrates interrogation. Do not yield between answered questions or suggest a new command; ask the next consequential question now.";

/** Host-level decision after a settled Socrates turn. */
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
  if (!hasGaps) return "complete";
  if (hasProgress || postFreeze) return "continue";
  return "stalled";
}
